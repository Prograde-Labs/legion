import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import type {
  ProviderInstanceRef,
  WorkspaceDefinition,
  WorkspaceEntry,
  WorkspaceExec,
  WorkspaceExecOpts,
  WorkspaceExecResult,
  WorkspaceFs,
  WorkspaceInstance,
  WorkspaceProvider,
  WorkspaceProviderCapabilities,
  WorkspaceReadResult,
  WorkspaceSession,
  WorkspaceSessionCapabilities,
  WorkspaceSpec,
  WorkspaceStat,
  WorkspaceWriteResult,
} from '@legion-collective/types';
import type { ProcessManager } from '../../process/ProcessManager.js';
import { WorkspaceCapabilityError, WorkspaceConflictError } from '../errors.js';

const providerCapabilities: WorkspaceProviderCapabilities = {
  static: true,
  create: false,
  destroy: false,
  start: false,
  stop: false,
  fs: true,
  exec: true,
  processes: true,
  interactive: true,
  tty: true,
};

const sessionCapabilities: WorkspaceSessionCapabilities = {
  fs: true,
  exec: true,
  interactive: true,
  tty: true,
};

function compareEntries(a: WorkspaceEntry, b: WorkspaceEntry): number {
  if (a.type !== b.type) {
    if (a.type === 'directory') return -1;
    if (b.type === 'directory') return 1;
  }
  return a.name.localeCompare(b.name);
}

/**
 * Resolve `path` against `root` and reject anything that escapes it.
 * `rel === '..'` covers the parent directory; `rel` starting with `..` plus a
 * separator covers deeper ancestors. A top-level entry literally named
 * `..cache` yields `rel === '..cache'` and must be allowed.
 */
function resolveWithin(root: string, path: string): string {
  const resolved = isAbsolute(path) ? normalize(path) : normalize(join(root, path));
  const rel = relative(root, resolved);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new WorkspaceCapabilityError(`Invalid path (outside workspace): ${path}`);
  }
  return resolved;
}

class LocalWorkspaceFs implements WorkspaceFs {
  constructor(private readonly root: string) {}

  private resolve(path: string): string {
    return resolveWithin(this.root, path);
  }

  async list(path: string): Promise<WorkspaceEntry[]> {
    const dirents = await readdir(this.resolve(path), { withFileTypes: true });
    return dirents
      .map((dirent): WorkspaceEntry => ({
        name: dirent.name,
        type: dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : 'other',
      }))
      .sort(compareEntries);
  }

  async read(path: string): Promise<WorkspaceReadResult> {
    const data = await readFile(this.resolve(path));
    return { data, totalBytes: data.length, from: 0 };
  }

  async stat(path: string): Promise<WorkspaceStat> {
    const info = await stat(this.resolve(path));
    return {
      type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
  }

  async write(path: string, data: Buffer | string): Promise<WorkspaceWriteResult> {
    const target = this.resolve(path);
    let created = false;
    try {
      await stat(target);
    } catch {
      created = true;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    return { created };
  }

  async mkdir(path: string): Promise<void> {
    await mkdir(this.resolve(path));
  }

  async rename(from: string, to: string): Promise<void> {
    await rename(this.resolve(from), this.resolve(to));
  }

  async delete(path: string): Promise<void> {
    const target = this.resolve(path);
    const info = await lstat(target);
    if (info.isDirectory()) await rmdir(target);
    else await unlink(target);
  }

  async revision(path: string): Promise<string> {
    const info = await stat(this.resolve(path));
    return createHash('sha256')
      .update(`${info.mtimeMs}:${info.size}:${this.resolve(path)}`)
      .digest('hex');
  }

  async conditionalWrite(
    path: string,
    data: Buffer | string,
    revision: string,
  ): Promise<WorkspaceWriteResult> {
    if ((await this.revision(path)) !== revision) {
      throw new WorkspaceConflictError('The file changed since it was read.');
    }
    return this.write(path, data);
  }
}

class LocalWorkspaceExec implements WorkspaceExec {
  constructor(
    private readonly workspaceId: string,
    private readonly root: string,
    private readonly processManager: ProcessManager,
    private readonly execRoot?: string,
    private readonly confineCwd = true,
  ) {}

  private cwd(cwd?: string): string {
    // No explicit cwd: use the definition's exec root (relative to the
    // workspace root) or the workspace root itself.
    const requested = cwd ?? this.execRoot ?? '.';
    if (!this.confineCwd) return resolve(this.root, requested);
    return resolveWithin(this.root, requested);
  }

  async exec(command: string, opts?: WorkspaceExecOpts): Promise<WorkspaceExecResult> {
    return this.processManager.execute(
      {
        command,
        args: opts?.args,
        cwd: this.cwd(opts?.cwd),
        env: opts?.env,
        tty: opts?.tty,
        shell: opts?.shell,
        name: opts?.name,
        cols: opts?.cols,
        rows: opts?.rows,
        workspaceId: this.workspaceId,
      },
      opts?.participantId ?? 'system',
      { timeoutMs: opts?.timeoutMs },
    );
  }

  async start(command: string, opts?: WorkspaceExecOpts) {
    return this.processManager.start(
      {
        command,
        args: opts?.args,
        cwd: this.cwd(opts?.cwd),
        env: opts?.env,
        tty: opts?.tty,
        shell: opts?.shell,
        name: opts?.name,
        cols: opts?.cols,
        rows: opts?.rows,
        workspaceId: this.workspaceId,
      },
      opts?.participantId ?? 'system',
    );
  }

  async readOutput(processId: string, opts?: { bytes?: number; from?: number }) {
    return this.processManager.readOutput(processId, opts);
  }

  async writeInput(processId: string, data: string, eof?: boolean): Promise<void> {
    await this.processManager.writeInput(processId, data, eof);
  }

  async stop(
    processId: string,
    opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number },
  ): Promise<void> {
    await this.processManager.stop(processId, opts);
  }

  async list() {
    return (await this.processManager.list()).filter(
      (handle) => handle.workspaceId === this.workspaceId,
    );
  }

  async delete(processId: string): Promise<void> {
    await this.processManager.delete(processId);
  }
}

export class LocalWorkspaceSession implements WorkspaceSession {
  readonly capabilities: WorkspaceSessionCapabilities;
  readonly fs: WorkspaceFs;
  readonly exec?: WorkspaceExec;

  constructor(
    readonly instanceId: string,
    readonly rootPath: string,
    processManager?: ProcessManager,
    execRoot?: string,
    confineCwd = true,
  ) {
    const hasExec = !!processManager;
    this.capabilities = {
      ...sessionCapabilities,
      exec: hasExec,
      interactive: hasExec,
      tty: hasExec,
    };
    this.fs = new LocalWorkspaceFs(rootPath);
    this.exec = processManager
      ? new LocalWorkspaceExec(instanceId, rootPath, processManager, execRoot, confineCwd)
      : undefined;
  }
}

export class LocalWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'local';
  readonly capabilities = providerCapabilities;

  constructor(
    readonly name: string,
    private readonly deps: { collectiveRoot: string; processManager?: ProcessManager },
  ) {}

  private specFor(definition: WorkspaceDefinition): WorkspaceSpec {
    return { ...definition.spec, ...(definition.providers[this.name]?.spec ?? {}) };
  }

  private resolvePath(spec: WorkspaceSpec): string {
    const configured = spec.path;
    if (!configured) return resolve(this.deps.collectiveRoot);
    return isAbsolute(configured)
      ? resolve(configured)
      : resolve(this.deps.collectiveRoot, configured);
  }

  async list(definition: WorkspaceDefinition): Promise<ProviderInstanceRef[]> {
    const spec = this.specFor(definition);
    const providerState: Record<string, unknown> = { path: this.resolvePath(spec) };
    if (spec.root) providerState.root = spec.root;
    return [{ state: 'running', providerState }];
  }

  async open(instance: WorkspaceInstance): Promise<WorkspaceSession> {
    const state = instance.providerState;
    const path = typeof state?.path === 'string' ? state.path : resolve(this.deps.collectiveRoot);
    const root = typeof state?.root === 'string' ? state.root : undefined;
    const confineCwd = state?.confineCwd !== false;
    return new LocalWorkspaceSession(instance.id, path, this.deps.processManager, root, confineCwd);
  }
}
