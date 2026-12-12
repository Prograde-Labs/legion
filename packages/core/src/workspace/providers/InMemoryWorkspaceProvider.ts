import { randomUUID } from 'node:crypto';
import type {
  CreateOpts,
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
  WorkspaceStat,
  WorkspaceWriteResult,
} from '@legion-collective/types';

const capabilities: WorkspaceProviderCapabilities = {
  static: false,
  create: true,
  destroy: true,
  start: true,
  stop: true,
  fs: true,
  exec: true,
  interactive: false,
  tty: false,
};

const sessionCapabilities: WorkspaceSessionCapabilities = {
  fs: true,
  exec: true,
  interactive: false,
  tty: false,
};

interface MemoryInstance {
  state: 'running' | 'stopped';
  files: Map<string, Buffer>;
}

class MemoryFs implements WorkspaceFs {
  constructor(private readonly files: Map<string, Buffer>) {}

  async list(path: string): Promise<WorkspaceEntry[]> {
    const prefix = path === '.' || path === '' ? '' : `${path.replace(/\/$/, '')}/`;
    const names = new Map<string, WorkspaceEntry>();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const first = rest.split('/')[0];
      if (!first) continue;
      names.set(first, {
        name: first,
        type: rest.includes('/') ? 'directory' : 'file',
      });
    }
    return [...names.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async read(path: string): Promise<WorkspaceReadResult> {
    const data = this.files.get(path);
    if (!data) throw new Error(`File not found: ${path}`);
    return { data, totalBytes: data.length, from: 0 };
  }

  async stat(path: string): Promise<WorkspaceStat> {
    const data = this.files.get(path);
    if (!data) throw new Error(`File not found: ${path}`);
    return { type: 'file', size: data.length, mtimeMs: 0 };
  }

  async write(path: string, data: Buffer | string): Promise<WorkspaceWriteResult> {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const created = !this.files.has(path);
    this.files.set(path, buffer);
    return { created };
  }

  async mkdir(path: string): Promise<void> {
    if (this.files.has(path)) throw new Error(`Already exists: ${path}`);
  }

  async rename(from: string, to: string): Promise<void> {
    const data = this.files.get(from);
    if (!data) throw new Error(`File not found: ${from}`);
    if (this.files.has(to)) throw new Error(`Already exists: ${to}`);
    this.files.delete(from);
    this.files.set(to, data);
  }

  async delete(path: string): Promise<void> {
    if (!this.files.delete(path)) throw new Error(`File not found: ${path}`);
  }
}

class MemoryExec implements WorkspaceExec {
  constructor(private readonly workspaceId: string) {}

  async exec(command: string, opts?: WorkspaceExecOpts): Promise<WorkspaceExecResult> {
    return {
      processId: `${this.workspaceId}:${command}`,
      exitCode: 0,
      stdout: [command, ...(opts?.args ?? [])].join(' '),
      stderr: '',
      durationMs: 0,
      timedOut: false,
    };
  }
}

export class InMemoryWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'memory';
  readonly capabilities = capabilities;
  private readonly instances = new Map<string, MemoryInstance>();

  constructor(readonly name: string) {}

  async create(_definition: WorkspaceDefinition, _opts: CreateOpts): Promise<ProviderInstanceRef> {
    const memoryId = randomUUID();
    this.instances.set(memoryId, { state: 'stopped', files: new Map() });
    return { state: 'stopped', providerState: { memoryId } };
  }

  async destroy(instance: WorkspaceInstance): Promise<void> {
    const memoryId = instance.providerState?.memoryId;
    if (typeof memoryId === 'string') this.instances.delete(memoryId);
  }

  async start(instance: WorkspaceInstance): Promise<void> {
    const record = this.record(instance);
    record.state = 'running';
  }

  async stop(instance: WorkspaceInstance): Promise<void> {
    const record = this.record(instance);
    record.state = 'stopped';
  }

  async open(instance: WorkspaceInstance): Promise<WorkspaceSession> {
    const record = this.record(instance);
    return {
      instanceId: instance.id,
      rootPath: `/memory/${instance.id}`,
      capabilities: sessionCapabilities,
      fs: new MemoryFs(record.files),
      exec: new MemoryExec(instance.id),
    };
  }

  private record(instance: WorkspaceInstance): MemoryInstance {
    const memoryId = instance.providerState?.memoryId;
    if (typeof memoryId !== 'string' || !this.instances.has(memoryId)) {
      throw new Error(`Unknown in-memory instance: ${instance.id}`);
    }
    return this.instances.get(memoryId)!;
  }
}
