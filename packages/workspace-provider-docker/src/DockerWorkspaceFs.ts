import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import type {
  WorkspaceEntry,
  WorkspaceFs,
  WorkspaceReadResult,
  WorkspaceStat,
  WorkspaceWriteResult,
} from '@legion-collective/types';
import { withKeyedLock } from '@legion-collective/core';
import { WorkspaceCapabilityError, WorkspaceConflictError } from '@legion-collective/core';
import { extractFile, listArchive, packSingleFile } from './DockerArchive.js';
import type { DockerClient } from './DockerClient.js';
import { mapDockerError } from './DockerErrors.js';
import { resolveContainerEntryPath, resolveContainerPath, shellQuote } from './DockerPaths.js';
import type { DockerShellRunner } from './DockerShellRunner.js';

const fileLocks = new Map<string, Promise<void>>();
const fsErrorMarker: unique symbol = Symbol('workspaceFsError');

type WorkspaceFsError = Error & { code: string; [fsErrorMarker]: true };

function fsError(code: string, message: string): WorkspaceFsError {
  return Object.assign(new Error(message), { code, [fsErrorMarker]: true as const });
}

function isFsError(error: unknown): error is WorkspaceFsError {
  return typeof error === 'object' && error !== null && fsErrorMarker in error;
}

function errorStatus(error: unknown): number | undefined {
  const value =
    (error as { statusCode?: unknown; status?: unknown } | null)?.statusCode ??
    (error as { status?: unknown } | null)?.status;
  return typeof value === 'number' ? value : undefined;
}

function errorText(error: unknown): string {
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  const json = (error as { json?: unknown } | null)?.json;
  if (json !== undefined) {
    try {
      parts.push(typeof json === 'string' ? json : JSON.stringify(json));
    } catch {
      parts.push(String(json));
    }
  }
  if (parts.length === 0) parts.push(String(error));
  return parts.join(' ');
}

function isReadOnlyArchiveError(error: unknown): boolean {
  return errorStatus(error) === 400 && /read[\s-]?only/i.test(errorText(error));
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
    private readonly socketPath: string = 'Docker socket',
  ) {}

  private resolve(path: string): Promise<string> {
    return resolveContainerPath(this.runner, this.rootPath, path);
  }

  private resolveEntry(path: string): Promise<string> {
    return resolveContainerEntryPath(this.runner, this.rootPath, path);
  }

  private lockKey(target: string): string {
    return `${this.containerId}:${target}`;
  }

  private mapClientError(error: unknown, action: string): Error {
    if (isFsError(error)) return error;
    const status = errorStatus(error);
    if (status === 404) {
      return fsError('ENOENT', `Docker ${action} failed: ${errorText(error)}`);
    }
    if (status === 400) {
      return new WorkspaceCapabilityError(`Docker ${action} failed: ${errorText(error)}`);
    }
    return mapDockerError(error, this.socketPath);
  }

  private async headArchiveAt(
    target: string,
    action: string,
  ): ReturnType<DockerClient['headArchive']> {
    try {
      return await this.client.headArchive(this.containerId, target);
    } catch (error) {
      throw this.mapClientError(error, action);
    }
  }

  private async getArchiveAt(target: string, action: string): Promise<Buffer> {
    try {
      return await this.client.getArchive(this.containerId, target);
    } catch (error) {
      throw this.mapClientError(error, action);
    }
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
    const info = await this.headArchiveAt(target, `list ${path}`);
    if (!info) throw fsError('ENOENT', `No such file or directory: ${path}`);
    if (info.type !== 'directory') {
      throw fsError('ENOTDIR', `Not a directory: ${path}`);
    }
    try {
      return await listArchive(await this.client.streamArchive(this.containerId, target), target);
    } catch (error) {
      throw this.mapClientError(error, `list ${path}`);
    }
  }

  async read(
    path: string,
    options?: { maxBytes?: number; revision?: boolean },
  ): Promise<WorkspaceReadResult> {
    const target = await this.resolve(path);
    const info = await this.headArchiveAt(target, `read ${path}`);
    if (!info) throw fsError('ENOENT', `No such file or directory: ${path}`);
    if (info.type !== 'file') {
      throw new WorkspaceCapabilityError('Path is not a regular file');
    }
    if (options?.maxBytes !== undefined && info.size > options.maxBytes) {
      return { data: Buffer.alloc(0), totalBytes: info.size, from: 0 };
    }
    const tar = await this.getArchiveAt(target, `read ${path}`);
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
    const info = await this.headArchiveAt(target, `stat ${path}`);
    if (!info) throw fsError('ENOENT', `No such file or directory: ${path}`);
    return { type: info.type, size: info.size, mtimeMs: info.mtimeMs };
  }

  async write(path: string, data: Buffer | string): Promise<WorkspaceWriteResult> {
    const target = await this.resolve(path);
    return withKeyedLock(fileLocks, this.lockKey(target), () => this.writeAt(target, data));
  }

  private async writeAt(target: string, data: Buffer | string): Promise<WorkspaceWriteResult> {
    const existing = await this.headArchiveAt(target, `write ${target}`);
    if (existing && existing.type !== 'file') {
      throw new WorkspaceCapabilityError('Path is not a regular file');
    }
    const created = existing === null;
    const dir = posix.dirname(target);
    await this.runChecked(`mkdir -p -- ${shellQuote(dir)}`, `Failed to create ${dir}`);
    await this.putArchiveOrFallback(target, Buffer.isBuffer(data) ? data : Buffer.from(data));
    return { created };
  }

  private async putArchiveOrFallback(target: string, buffer: Buffer): Promise<void> {
    const dir = posix.dirname(target);
    const tar = await packSingleFile(posix.basename(target), buffer);
    try {
      await this.client.putArchive(this.containerId, dir, tar);
      return;
    } catch (error) {
      if (!isReadOnlyArchiveError(error)) {
        throw this.mapClientError(error, `write ${target}`);
      }
    }
    await this.writeViaExec(target, buffer);
  }

  private async writeViaExec(target: string, buffer: Buffer): Promise<void> {
    const dir = posix.dirname(target);
    const temp = posix.join(
      dir,
      `.${posix.basename(target)}.legion-${randomBytes(6).toString('hex')}.tmp`,
    );
    const script = [
      `tmp=${shellQuote(temp)}`,
      `target=${shellQuote(target)}`,
      `trap 'rm -f -- "$tmp"' EXIT`,
      `mkdir -p -- ${shellQuote(dir)}`,
      'cat > "$tmp" && mv -f -- "$tmp" "$target"',
    ].join('\n');
    let result;
    try {
      result = await this.runner.run(script, {
        cwd: this.rootPath,
        timeoutMs: 30000,
        stdin: buffer,
      });
    } catch (error) {
      await this.cleanupTemp(temp);
      throw this.mapClientError(error, `write ${target}`);
    }
    if (result.exitCode === 0) return;
    const stderr = result.stderr.toString('utf8').trim();
    await this.cleanupTemp(temp);
    if (result.exitCode === 127) {
      throw new WorkspaceCapabilityError(
        `Docker workspace shell missing required utility while writing ${target}${stderr ? `: ${stderr}` : ''}`,
      );
    }
    throw this.shellWriteError(stderr, `Failed to write ${target}`);
  }

  private shellWriteError(stderr: string, fallback: string): WorkspaceFsError {
    const message = stderr || fallback;
    if (/read[\s-]?only/i.test(stderr)) return fsError('EROFS', message);
    if (/permission denied|operation not permitted/i.test(stderr))
      return fsError('EACCES', message);
    if (/no such|not found/i.test(stderr)) return fsError('ENOENT', message);
    if (/exist/i.test(stderr)) return fsError('EEXIST', message);
    return fsError('EIO', message);
  }

  private async cleanupTemp(target: string): Promise<void> {
    try {
      await this.runner.run(`rm -f -- ${shellQuote(target)}`, {
        cwd: this.rootPath,
        timeoutMs: 30000,
      });
    } catch {
      // Best-effort cleanup of the temporary file.
    }
  }

  async mkdir(path: string): Promise<void> {
    const target = await this.resolve(path);
    await this.runChecked(`mkdir -- ${shellQuote(target)}`, `Failed to create ${path}`);
  }

  async rename(from: string, to: string): Promise<void> {
    const source = await this.resolveEntry(from);
    const dest = await this.resolveEntry(to);
    await this.runChecked(
      `mv -- ${shellQuote(source)} ${shellQuote(dest)}`,
      `Failed to rename ${from} to ${to}`,
    );
  }

  async delete(path: string): Promise<void> {
    const target = await this.resolveEntry(path);
    const script = [
      `target=${shellQuote(target)}`,
      'if [ -L "$target" ]; then',
      '  rm -- "$target"',
      'elif [ -d "$target" ]; then',
      '  rmdir -- "$target"',
      'elif [ -e "$target" ]; then',
      '  rm -- "$target"',
      'else',
      "  printf 'No such file or directory\\n' >&2",
      '  exit 1',
      'fi',
    ].join('\n');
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
      const existing = await this.headArchiveAt(target, `write ${path}`);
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
        await this.putArchiveOrFallback(temp, buffer);
        await this.runChecked(
          `mv -f -- ${shellQuote(temp)} ${shellQuote(target)}`,
          `Failed to replace ${path}`,
        );
      } catch (error) {
        await this.cleanupTemp(temp);
        throw error;
      }
      return { created, revision: contentRevision(buffer) };
    });
  }
}
