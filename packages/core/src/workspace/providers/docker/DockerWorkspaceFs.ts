import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import type {
  WorkspaceEntry,
  WorkspaceFs,
  WorkspaceReadResult,
  WorkspaceStat,
  WorkspaceWriteResult,
} from '@legion-collective/types';
import { withKeyedLock } from '../../../storage/keyed-lock.js';
import { WorkspaceCapabilityError, WorkspaceConflictError } from '../../errors.js';
import { extractFile, listArchive, packSingleFile } from './DockerArchive.js';
import type { DockerClient } from './DockerClient.js';
import { resolveContainerPath, shellQuote } from './DockerPaths.js';
import type { DockerShellRunner } from './DockerShellRunner.js';

const fileLocks = new Map<string, Promise<void>>();

function fsError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function contentRevision(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export class DockerWorkspaceFs implements WorkspaceFs {
  constructor(
    private readonly client: DockerClient,
    private readonly containerId: string,
    readonly rootPath: string,
    private readonly runner: DockerShellRunner,
  ) {}

  private resolve(path: string): Promise<string> {
    return resolveContainerPath(this.runner, this.rootPath, path);
  }

  private lockKey(target: string): string {
    return `${this.containerId}:${target}`;
  }

  private async runChecked(script: string, fallback: string): Promise<void> {
    const result = await this.runner.run(script, { cwd: this.rootPath, timeoutMs: 30000 });
    if (result.exitCode !== 0) {
      const stderr = result.stderr.toString('utf8').trim();
      const code = /exist/i.test(stderr)
        ? 'EEXIST'
        : /no such|not found/i.test(stderr)
          ? 'ENOENT'
          : 'EIO';
      throw fsError(code, stderr || fallback);
    }
  }

  async list(path: string): Promise<WorkspaceEntry[]> {
    const target = await this.resolve(path);
    const info = await this.client.headArchive(this.containerId, target);
    if (!info) throw fsError('ENOENT', `No such file or directory: ${path}`);
    if (info.type !== 'directory') {
      throw fsError('ENOTDIR', `Not a directory: ${path}`);
    }
    const tar = await this.client.getArchive(this.containerId, target);
    return listArchive(tar, target);
  }

  async read(
    path: string,
    options?: { maxBytes?: number; revision?: boolean },
  ): Promise<WorkspaceReadResult> {
    const target = await this.resolve(path);
    const info = await this.client.headArchive(this.containerId, target);
    if (!info) throw fsError('ENOENT', `No such file or directory: ${path}`);
    if (info.type !== 'file') {
      throw new WorkspaceCapabilityError('Path is not a regular file');
    }
    if (options?.maxBytes !== undefined && info.size > options.maxBytes) {
      return { data: Buffer.alloc(0), totalBytes: info.size, from: 0 };
    }
    const tar = await this.client.getArchive(this.containerId, target);
    const { data } = await extractFile(tar);
    return {
      data,
      totalBytes: data.length,
      from: 0,
      ...(options?.revision ? { revision: contentRevision(data) } : {}),
    };
  }

  async stat(path: string): Promise<WorkspaceStat> {
    const target = await this.resolve(path);
    const info = await this.client.headArchive(this.containerId, target);
    if (!info) throw fsError('ENOENT', `No such file or directory: ${path}`);
    return { type: info.type, size: info.size, mtimeMs: info.mtimeMs };
  }

  async write(path: string, data: Buffer | string): Promise<WorkspaceWriteResult> {
    const target = await this.resolve(path);
    return withKeyedLock(fileLocks, this.lockKey(target), () => this.writeAt(target, data));
  }

  private async writeAt(target: string, data: Buffer | string): Promise<WorkspaceWriteResult> {
    const existing = await this.client.headArchive(this.containerId, target);
    if (existing && existing.type !== 'file') {
      throw new WorkspaceCapabilityError('Path is not a regular file');
    }
    const created = existing === null;
    const dir = posix.dirname(target);
    await this.runChecked(`mkdir -p -- ${shellQuote(dir)}`, `Failed to create ${dir}`);
    const tar = await packSingleFile(
      posix.basename(target),
      Buffer.isBuffer(data) ? data : Buffer.from(data),
    );
    await this.client.putArchive(this.containerId, dir, tar);
    return { created };
  }

  async mkdir(path: string): Promise<void> {
    const target = await this.resolve(path);
    await this.runChecked(`mkdir -- ${shellQuote(target)}`, `Failed to create ${path}`);
  }

  async rename(from: string, to: string): Promise<void> {
    const source = await this.resolve(from);
    const dest = await this.resolve(to);
    await this.runChecked(
      `mv -- ${shellQuote(source)} ${shellQuote(dest)}`,
      `Failed to rename ${from} to ${to}`,
    );
  }

  async delete(path: string): Promise<void> {
    const target = await this.resolve(path);
    const info = await this.client.headArchive(this.containerId, target);
    if (!info) throw fsError('ENOENT', `No such file or directory: ${path}`);
    const script =
      info.type === 'directory' ? `rmdir -- ${shellQuote(target)}` : `rm -- ${shellQuote(target)}`;
    await this.runChecked(script, `Failed to delete ${path}`);
  }

  async revision(path: string): Promise<string> {
    return (await this.read(path, { revision: true })).revision!;
  }

  async conditionalWrite(
    path: string,
    data: Buffer | string,
    revision: string,
  ): Promise<WorkspaceWriteResult> {
    const target = await this.resolve(path);
    return withKeyedLock(fileLocks, this.lockKey(target), async () => {
      const current = await this.read(path, { revision: true });
      if (current.revision !== revision) {
        throw new WorkspaceConflictError('The file changed since it was read.');
      }
      const existing = await this.client.headArchive(this.containerId, target);
      if (existing && existing.type !== 'file') {
        throw new WorkspaceCapabilityError('Path is not a regular file');
      }
      const created = existing === null;
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const dir = posix.dirname(target);
      const name = posix.basename(target);
      const temp = posix.join(dir, `.${name}.legion-${randomBytes(6).toString('hex')}.tmp`);
      try {
        await this.runChecked(`mkdir -p -- ${shellQuote(dir)}`, `Failed to create ${dir}`);
        const tar = await packSingleFile(posix.basename(temp), buffer);
        await this.client.putArchive(this.containerId, dir, tar);
        await this.runChecked(
          `mv -f -- ${shellQuote(temp)} ${shellQuote(target)}`,
          `Failed to replace ${path}`,
        );
      } catch (error) {
        try {
          await this.runner.run(`rm -f -- ${shellQuote(temp)}`, {
            cwd: this.rootPath,
            timeoutMs: 30000,
          });
        } catch {
          // Best-effort cleanup of the temporary file.
        }
        throw error;
      }
      return { created, revision: contentRevision(buffer) };
    });
  }
}
