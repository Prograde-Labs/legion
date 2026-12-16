# Docker Workspace Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a configurable Linux Docker workspace provider with container lifecycle, mounts, networking, filesystem/exec sessions, live process backends, and basic Web UI fields.

**Architecture:** Add Docker definition/provider contracts and validation in `types`/`core`, a testable `DockerClient` abstraction backed by `dockerode`, filesystem and exec adapters that share shell/path helpers, and provider-owned process backends registered in `ProcessManager`. The provider persists Docker identity plus runtime config in `providerState`, reconciles container state on restart, and integrates through `createWorkspaceRegistry`.

**Tech Stack:** TypeScript strict ESM (`.js` relative imports), Vitest, Vue 3, `dockerode`, `tar-stream`, Docker Engine API over a local Unix socket.

**Spec:** `docs/superpowers/specs/2026-12-16-docker-workspace-provider-design.md`

## Global Constraints

- Linux containers v1 only; local Unix socket only; no Dockerfile builds, private-registry auth, network creation, or process reattach after Legion restart.
- Strict TypeScript; use `import type` for type-only imports and `.js` extensions for relative ESM imports.
- Keep package boundaries: `types` contains shared contracts, `core` implements providers/processes, `runtime` wires them, `web` is a client.
- Defaults stay safe: network `none`, `privileged: false`, no host mounts. Definitions may opt into Docker-supported settings without hard-coded bans.
- Provider-owned fields cannot be overridden: auto-remove false, provider labels, mounts, network mode/port bindings, DNS/extra-host keys, `VolumesFrom`, and `Links`.
- Workspace paths are container paths rooted at `workspacePath` (default `/workspace`); real symlink resolution must stay within that root.
- Provider validation runs at definition save when registered and again at instance create/start. Bind allowlist checks run again at create.
- Docker process backends are live-session best effort. After restart, records become `abandoned`; containers are never silently recreated/adopted.
- Definition changes require server validation; the Web UI mirrors only basic checks and shows server errors.
- Verification gate after code changes: `npm run format:check`, `npm run typecheck`, `npm test`, plus `npm run test --workspace=packages/web` for web changes. Opt-in Docker integration runs with `LEGION_DOCKER_INTEGRATION=1`.

## File Structure

- `packages/types/src/workspace.ts` — Docker config types, `WorkspaceProvider.validateDefinition`, start result provider state.
- `packages/core/src/workspace/errors.ts` — provider-unavailable and provider-reconcile error classes.
- `packages/core/src/workspace/WorkspaceRegistry.ts` — validation hook, start-from-error, provider-state persistence on start, create rollback, reconcile-state handling.
- `packages/core/src/process/ProcessBackend.ts` — provider-supplied live process backend contract.
- `packages/core/src/process/ProcessManager.ts` — backend-backed start/execute/stop/input/resize/shutdown plus record/log ownership.
- `packages/core/src/workspace/providers/docker/DockerDefinitionConfig.ts` — parse/validate/merge Docker definition config, bind allowlist checks.
- `packages/core/src/workspace/providers/docker/DockerProviderOptions.ts` — provider option parsing and socket resolution.
- `packages/core/src/workspace/providers/docker/DockerClient.ts` — Docker Engine API boundary.
- `packages/core/src/workspace/providers/docker/DockerodeDockerClient.ts` — `dockerode` implementation.
- `packages/core/src/workspace/providers/docker/DockerErrors.ts` — Docker/daemon error mapping.
- `packages/core/src/workspace/providers/docker/DockerProviderState.ts` — persisted provider state parsing.
- `packages/core/src/workspace/providers/docker/DockerCreatePlan.ts` — container/config/volume plan builder.
- `packages/core/src/workspace/providers/docker/DockerShellRunner.ts` — non-streaming shell helper exec with timeout/signal.
- `packages/core/src/workspace/providers/docker/DockerPaths.ts` — lexical and symlink-aware container path resolution.
- `packages/core/src/workspace/providers/docker/DockerArchive.ts` — tar archive pack/extract/list helpers.
- `packages/core/src/workspace/providers/docker/DockerWorkspaceFs.ts` — archive/shell-backed `WorkspaceFs`.
- `packages/core/src/workspace/providers/docker/DockerProcessBackend.ts` — Docker exec live process backend.
- `packages/core/src/workspace/providers/docker/DockerWorkspaceExec.ts` — exec/process adapter and session.
- `packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.ts` — lifecycle, setup, reconcile, ownership, rollback.
- `packages/core/src/workspace/createWorkspaceRegistry.ts` — register `kind: "docker"` providers.
- `packages/web/src/views/WorkspaceDefinitionForm.vue` — Docker basic fields/mount editor/provider wording.
- `docs/testing.md` — opt-in Docker integration variables and commands.
- `README.md` — Docker provider configuration and bind-mount deployment note.

---

### Task 1: Shared contracts, provider hooks, and registry recovery

**Files:**

- Modify: `packages/types/src/workspace.ts`
- Modify: `packages/core/src/workspace/errors.ts`
- Modify: `packages/core/src/workspace/WorkspaceRegistry.ts`
- Test: `packages/core/src/workspace/WorkspaceRegistry.provider-hooks.test.ts`

**Interfaces:**

- Produces: Docker config interfaces (`DockerWorkspaceConfig`, `DockerMount`, `DockerShellConfig`, `DockerNetworkConfig`, `DockerNetworkAttachment`, `DockerPortBinding`, `DockerDevice`).
- Produces: `WorkspaceProvider.validateDefinition?(definition, providerName): void`, `WorkspaceProvider.start?(instance): Promise<ProviderInstanceRef | void>`.
- Produces: `WorkspaceProviderUnavailableError` (`code = "workspace_provider_unavailable"`), `WorkspaceProviderReconcileError` (`code = "workspace_provider_state"`, `state: "stopped" | "error"`).
- Consumes: existing workspace types/errors/stores.

- [ ] **Step 1: Add shared Docker types and provider hook signatures**

Append these public types to `packages/types/src/workspace.ts` (after `WorkspaceSpec`):

```ts
export interface DockerMountBind {
  type: 'bind';
  source: string;
  target: string;
  readOnly?: boolean;
}

export interface DockerMountVolume {
  type: 'volume';
  name?: string;
  target: string;
  readOnly?: boolean;
}

export type DockerMount = DockerMountBind | DockerMountVolume;

export interface DockerShellConfig {
  program?: string;
  args?: string[];
}

export interface DockerNetworkAttachment {
  name: string;
  aliases?: string[];
  ipv4Address?: string;
  ipv6Address?: string;
  linkLocalIps?: string[];
  macAddress?: string;
  links?: string[];
  driverOpts?: Record<string, string>;
}

export interface DockerPortBinding {
  containerPort: number;
  protocol?: 'tcp' | 'udp' | 'sctp';
  hostIp?: string;
  hostPort?: number;
}

export type DockerNetworkMode = 'none' | 'bridge' | 'host' | `container:${string}` | 'custom';

export interface DockerNetworkConfig {
  mode?: DockerNetworkMode;
  networks?: DockerNetworkAttachment[];
  hostname?: string;
  domainname?: string;
  dns?: string[];
  dnsSearch?: string[];
  dnsOptions?: string[];
  extraHosts?: string[];
  macAddress?: string;
  ports?: DockerPortBinding[];
  publishAllPorts?: boolean;
}

export interface DockerDevice {
  source: string;
  target?: string;
  permissions?: string;
}

export interface DockerWorkspaceConfig {
  workspacePath?: string;
  pullPolicy?: 'never' | 'missing' | 'always';
  mounts?: DockerMount[];
  shell?: DockerShellConfig;
  network?: DockerNetworkConfig;
  user?: string;
  entrypoint?: string[];
  command?: string[];
  labels?: Record<string, string>;
  privileged?: boolean;
  capAdd?: string[];
  capDrop?: string[];
  securityOpt?: string[];
  devices?: DockerDevice[];
  readOnlyRootfs?: boolean;
  pidMode?: string;
  ipcMode?: string;
  utsMode?: string;
  usernsMode?: string;
  shmSize?: number;
  runtime?: string;
  init?: boolean;
  stopTimeout?: number;
  stopSignal?: string;
  setupTimeoutMs?: number;
  hostConfig?: Record<string, unknown>;
}
```

Change the provider methods in the same file:

```ts
export interface WorkspaceProvider {
  readonly name: string;
  readonly kind: string;
  readonly capabilities: WorkspaceProviderCapabilities;
  validateDefinition?(definition: WorkspaceDefinition, providerName: string): void;
  list?(definition: WorkspaceDefinition): Promise<ProviderInstanceRef[]>;
  create?(definition: WorkspaceDefinition, opts: CreateOpts): Promise<ProviderInstanceRef>;
  destroy?(instance: WorkspaceInstance): Promise<void>;
  start?(instance: WorkspaceInstance): Promise<ProviderInstanceRef | void>;
  stop?(instance: WorkspaceInstance): Promise<void>;
  open(instance: WorkspaceInstance): Promise<WorkspaceSession>;
}
```

- [ ] **Step 2: Add structured provider error classes**

Add to `packages/core/src/workspace/errors.ts`:

```ts
export class WorkspaceProviderUnavailableError extends Error {
  readonly code = 'workspace_provider_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceProviderUnavailableError';
  }
}

export class WorkspaceProviderReconcileError extends Error {
  readonly code = 'workspace_provider_state';
  constructor(
    readonly state: 'stopped' | 'error',
    message = '',
  ) {
    super(message);
    this.name = 'WorkspaceProviderReconcileError';
  }
}
```

- [ ] **Step 3: Write failing registry hook tests**

Create `packages/core/src/workspace/WorkspaceRegistry.provider-hooks.test.ts`:

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type {
  ParticipantConfig,
  ProviderInstanceRef,
  WorkspaceDefinition,
  WorkspaceProvider,
  WorkspaceSession,
} from '@legion-collective/types';
import { ProcessManager } from '../process/ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { WorkspaceProviderUnavailableError } from './errors.js';
import { WorkspaceRegistry } from './WorkspaceRegistry.js';

const alice = { id: 'alice', name: 'Alice', type: 'user', tools: {} } as ParticipantConfig;

function provider(overrides: Partial<WorkspaceProvider> = {}): WorkspaceProvider {
  return {
    name: 'hooks',
    kind: 'test',
    capabilities: {
      static: false,
      create: true,
      destroy: true,
      start: true,
      stop: true,
      fs: true,
      exec: true,
      processes: true,
      interactive: true,
      tty: true,
    },
    async create() {
      return { state: 'stopped', providerState: { containerId: 'c1' } };
    },
    async destroy() {},
    async start() {
      return { providerState: { setupComplete: true } };
    },
    async stop() {},
    async open(): Promise<WorkspaceSession> {
      return {
        instanceId: 'ws',
        rootPath: '/workspace',
        capabilities: { fs: true, exec: true, interactive: true, tty: true },
        fs: {} as WorkspaceSession['fs'],
      };
    },
    ...overrides,
  };
}

const ephemeral = (name: string): WorkspaceDefinition => ({
  id: 'sandbox',
  name: 'Sandbox',
  lifecycle: 'ephemeral',
  spec: {},
  providers: { [name]: {} },
  defaultProvider: name,
});

async function setup(providerImpl: WorkspaceProvider) {
  const root = await mkdtemp(join(tmpdir(), 'legion-hooks-'));
  const instances = new WorkspaceInstanceStore(new MemoryStorage());
  const processManager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  const registry = new WorkspaceRegistry({
    collectiveRoot: root,
    definitions: new WorkspaceDefinitionStore(root),
    instances,
    providers: new Map([[providerImpl.name, providerImpl]]),
    processManager,
  });
  await registry.load();
  return { root, registry, instances, processManager };
}

it('calls validateDefinition for registered provider override keys', async () => {
  const validateDefinition = vi.fn(() => {
    throw new Error('invalid docker config');
  });
  const impl = provider({ name: 'docker', validateDefinition });
  const { root, registry, processManager } = await setup(impl);
  try {
    await expect(registry.createDefinition(ephemeral('docker'), alice)).rejects.toThrow(
      'invalid docker config',
    );
    expect(validateDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sandbox' }),
      'docker',
    );
  } finally {
    await registry.close();
    await processManager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('rolls back provider resources when instance persistence fails', async () => {
  const destroy = vi.fn(async () => undefined);
  const impl = provider({ destroy });
  const { root, registry, instances, processManager } = await setup(impl);
  try {
    await registry.createDefinition(ephemeral('hooks'), alice);
    vi.spyOn(instances, 'save').mockRejectedValueOnce(new Error('disk full'));
    await expect(registry.createInstance('sandbox', alice)).rejects.toThrow('disk full');
    expect(destroy).toHaveBeenCalledWith(
      expect.objectContaining({ providerState: { containerId: 'c1' } }),
    );
  } finally {
    await registry.close();
    await processManager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('allows explicit start from error and persists returned providerState', async () => {
  const start = vi
    .fn<WorkspaceProvider['start']>()
    .mockRejectedValueOnce(new Error('daemon down'))
    .mockResolvedValueOnce({ providerState: { setupComplete: true } });
  const impl = provider({ start });
  const { root, registry, processManager } = await setup(impl);
  try {
    await registry.createDefinition(ephemeral('hooks'), alice);
    const created = await registry.createInstance('sandbox', alice);
    await expect(registry.startInstance(created.id, alice)).rejects.toThrow('daemon down');
    const failed = (await registry.listInstances('sandbox', alice))[0]!;
    expect(failed.state).toBe('error');
    const started = await registry.startInstance(created.id, alice);
    expect(started.state).toBe('running');
    expect(started.providerState).toEqual({ setupComplete: true });
  } finally {
    await registry.close();
    await processManager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('maps provider-unavailable open failures to error during reconciliation', async () => {
  const unavailable = provider({
    create: undefined,
    destroy: undefined,
    start: undefined,
    stop: undefined,
    capabilities: {
      static: true,
      create: false,
      destroy: false,
      start: false,
      stop: false,
      fs: true,
      exec: true,
      interactive: true,
      tty: true,
    },
    async open() {
      throw new WorkspaceProviderUnavailableError('daemon offline');
    },
  });
  const root = await mkdtemp(join(tmpdir(), 'legion-hooks-'));
  const storage = new MemoryStorage();
  try {
    const defs = new WorkspaceDefinitionStore(root);
    await defs.save({
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: {},
      providers: { hooks: {} },
      defaultProvider: 'hooks',
    });
    const instances = new WorkspaceInstanceStore(storage);
    await instances.save({
      id: 'ws-1',
      definitionId: 'team',
      provider: 'hooks',
      state: 'running',
      creatorId: 'alice',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const registry = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions: defs,
      instances,
      providers: new Map([['hooks', unavailable]]),
    });
    await registry.load();
    expect((await instances.get('ws-1'))?.state).toBe('error');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 4: Run the new tests to verify they fail**

Run: `npx vitest run packages/core/src/workspace/WorkspaceRegistry.provider-hooks.test.ts`
Expected: FAIL because `validateDefinition` is not called, start-from-error is rejected, and rollback/provider state are absent.

- [ ] **Step 5: Implement registry changes**

In `WorkspaceRegistry.ts` import `ProviderInstanceRef`, `WorkspaceProviderUnavailableError`, and `WorkspaceProviderReconcileError`. Add a validation helper and use it in create/modify before saving:

```ts
private validateDefinition(definition: WorkspaceDefinition): void {
  validateWorkspaceDefinition(definition);
  for (const providerName of Object.keys(definition.providers)) {
    this.providers.get(providerName)?.validateDefinition?.(definition, providerName);
  }
}
```

Replace `validateWorkspaceDefinition(...)` calls in `createDefinition` and `modifyDefinitionLocked` with `this.validateDefinition(...)`.

In `reconcile()`, replace the catch block with state-aware mapping:

```ts
} catch (err) {
  instance.state =
    err instanceof WorkspaceProviderReconcileError
      ? err.state
      : err instanceof WorkspaceProviderUnavailableError
        ? 'error'
        : provider.capabilities.start
          ? 'stopped'
          : 'error';
  instance.error =
    err instanceof WorkspaceProviderReconcileError && !err.message
      ? undefined
      : err instanceof Error
        ? err.message
        : String(err);
  instance.updatedAt = nowIso();
  await this.deps.instances.save(instance);
}
```

In `createInstanceInternal`, replace the single `instances.save(instance)` with rollback-safe persistence:

```ts
try {
  await this.deps.instances.save(instance);
} catch (error) {
  if (provider.capabilities.destroy) {
    try {
      await provider.destroy?.(instance);
    } catch (cleanupError) {
      console.error('workspace_instance_create_rollback_failed', {
        instanceId: instance.id,
        error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
  }
  throw error;
}
```

In `transition`, allow start from `stopped` or `error`, persist provider-returned state, and clear errors on success:

```ts
const allowedFrom = verb === 'start' ? ['stopped', 'error'] : ['running'];
if (!allowedFrom.includes(instance.state)) {
  throw new WorkspaceConflictError(`Workspace instance '${instanceId}' is ${instance.state}`);
}
if (verb === 'start') await this.persistState(instance, 'starting');
try {
  const result = await provider[verb]?.(instance);
  if (verb === 'start' && result && 'providerState' in result && result.providerState) {
    instance.providerState = result.providerState;
  }
} catch (err) {
  await this.persistState(instance, 'error', err);
  this.emitInstanceError(definition, instance, err);
  throw err;
}
await this.persistState(instance, verb === 'start' ? 'running' : 'stopped');
```

Keep `ensureRunning` auto-starting only `stopped`; explicit `startInstance` is what retries `error`.

- [ ] **Step 6: Run focused tests and typecheck**

Run: `npx vitest run packages/core/src/workspace/WorkspaceRegistry.provider-hooks.test.ts packages/core/src/workspace/WorkspaceRegistry.lifecycle.test.ts packages/core/src/workspace/WorkspaceRegistry.test.ts`
Expected: PASS.
Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/types/src/workspace.ts packages/core/src/workspace/errors.ts packages/core/src/workspace/WorkspaceRegistry.ts packages/core/src/workspace/WorkspaceRegistry.provider-hooks.test.ts
git commit -m "feat(workspace): add provider validation and recovery hooks"
```

### Task 2: ProcessManager provider live backends

**Files:**

- Create: `packages/core/src/process/ProcessBackend.ts`
- Modify: `packages/core/src/process/ProcessEntry.ts`
- Modify: `packages/core/src/process/ProcessManager.ts`
- Modify: `packages/core/src/process/process-tools.ts`
- Test: `packages/core/src/process/ProcessManager.backend.test.ts`

**Interfaces:**

- Produces: `ProcessBackend`, `ProcessBackendContext`, `ProcessBackendStarter`, `ProcessExitInfo`.
- Produces on `ProcessManager`: `startBackend(config, startedByParticipantId, starter, onOutput?): Promise<ProcessHandle>`, `executeBackend(config, startedByParticipantId, starter, opts?): Promise<ExecuteResult>`.
- Existing `start`, `execute`, `writeInput`, `resize`, `stop`, `readOutput`, `delete`, `shutdown`, `list` continue to work; backend entries route input/resize/stop/shutdown through their backend while `ProcessManager` owns records/logs/events.

- [ ] **Step 1: Write the failing ProcessManager backend tests**

Create `packages/core/src/process/ProcessManager.backend.test.ts`:

```ts
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { ProcessBackend, ProcessBackendContext } from './ProcessBackend.js';
import { ProcessManager } from './ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';

function backend(
  ctx: ProcessBackendContext,
  options: { pid?: number; exitOnStop?: boolean } = {},
): ProcessBackend & { stdin: string[]; resized: number[][]; stopped: string[] } {
  const instance = {
    pid: options.pid ?? 4242,
    stdin: [] as string[],
    resized: [] as number[][],
    stopped: [] as string[],
    async writeInput(data: string, eof?: boolean) {
      instance.stdin.push(`${data}:${eof === true}`);
    },
    resize(cols: number, rows: number) {
      instance.resized.push([cols, rows]);
    },
    async stop(opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number }) {
      instance.stopped.push(opts?.signal ?? 'SIGTERM');
      if (options.exitOnStop !== false) {
        ctx.exited({ exitCode: null, signal: opts?.signal ?? 'SIGTERM' });
      }
    },
  };
  return instance;
}

it('records backend output in the process log and routes input, resize, and stop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-backend-'));
  const manager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  let context!: ProcessBackendContext;
  try {
    const handle = await manager.startBackend(
      { command: 'cat', workspaceId: 'ws-1', tty: true, cols: 80, rows: 24 },
      'alice',
      async (ctx) => {
        context = ctx;
        return backend(ctx);
      },
    );
    expect(handle.workspaceId).toBe('ws-1');
    expect(handle.pid).toBe(4242);
    context.output('combined', Buffer.from('hello'));
    expect((await manager.inspect(handle.id))?.status).toBe('running');
    expect((await manager.readOutput(handle.id)).data.toString()).toBe('hello');
    await manager.writeInput(handle.id, 'abc', false);
    await manager.writeInput(handle.id, '', true);
    const resizeResult = manager.resize(handle.id, 120, 40);
    if (resizeResult instanceof Promise) await resizeResult;
    await manager.stop(handle.id);
    expect((await manager.inspect(handle.id))?.status).toBe('killed');
    expect(
      (await readFile(join(root, '.legion', 'processes', handle.id, 'output.log'))).toString(),
    ).toBe('hello');
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('collects backend output for one-shot execute and stops on timeout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-backend-'));
  const manager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  try {
    const result = await manager.executeBackend(
      { command: 'quick', workspaceId: 'ws-1' },
      'alice',
      async (ctx) => {
        const b = backend(ctx, { exitOnStop: false });
        setImmediate(() => {
          ctx.output('stdout', Buffer.from('out'));
          ctx.output('stderr', Buffer.from('err'));
          ctx.exited({ exitCode: 7 });
        });
        return b;
      },
      { timeoutMs: 1000 },
    );
    expect(result).toMatchObject({ exitCode: 7, stdout: 'out', stderr: 'err', timedOut: false });

    let stopCalled = false;
    const timedOut = await manager.executeBackend(
      { command: 'slow', workspaceId: 'ws-1' },
      'alice',
      async (ctx) => {
        const b = backend(ctx, { exitOnStop: false });
        const original = b.stop;
        b.stop = async (opts) => {
          stopCalled = true;
          await original(opts);
          ctx.exited({ exitCode: null, signal: 'SIGTERM' });
        };
        return b;
      },
      { timeoutMs: 20 },
    );
    expect(timedOut.timedOut).toBe(true);
    expect(stopCalled).toBe(true);
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/core/src/process/ProcessManager.backend.test.ts`
Expected: FAIL with `manager.startBackend is not a function`.

- [ ] **Step 3: Add backend contract and entry field**

Create `packages/core/src/process/ProcessBackend.ts`:

```ts
export type ProcessOutputStream = 'stdout' | 'stderr' | 'combined';

export interface ProcessExitInfo {
  exitCode: number | null;
  signal?: string | null;
}

export interface ProcessBackendContext {
  /** Report output; ProcessManager writes the log, ring buffer, and events. */
  output(stream: ProcessOutputStream, chunk: Buffer): void;
  /** Report process exit exactly once; ProcessManager finalizes metadata. */
  exited(info: ProcessExitInfo): void;
  /** Report a backend failure; ProcessManager records it and emits an error event. */
  error(error: unknown): void;
}

export interface ProcessBackend {
  readonly pid: number;
  writeInput(data: string, eof?: boolean): Promise<void>;
  resize?(cols: number, rows: number): Promise<void> | void;
  stop(opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number }): Promise<void>;
}

export type ProcessBackendStarter = (context: ProcessBackendContext) => Promise<ProcessBackend>;
```

In `ProcessEntry.ts`, add `backend?: ProcessBackend | null;` and import its type. `child` remains for local processes.

- [ ] **Step 4: Implement backend recording, execute, and routing in ProcessManager**

Add imports for `ProcessBackend`, `ProcessBackendContext`, `ProcessBackendStarter`, `ProcessExitInfo`. Extract the chunk-writing body from `attachOutputHandlers` into:

```ts
private writeChunk(
  entry: ProcessEntry,
  stream: 'stdout' | 'stderr' | 'combined',
  chunk: Buffer,
  onOutput?: (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer) => void,
): void {
  if (!entry.logStream) return;
  const offset = entry.logByteCount;
  entry.ringBuffer.push(chunk);
  entry.logStream.write(chunk, (err) => {
    if (err) entry.emitter.emit('error', { id: entry.meta.id, error: String(err) });
  });
  entry.logByteCount += chunk.length;
  entry.emitter.emit('output', {
    id: entry.meta.id,
    stream,
    data: chunk,
    offset,
    timestamp: nowIso(),
  });
  onOutput?.(stream, chunk);
}
```

Add a shared finalizer:

```ts
private async finishEntry(
  entry: ProcessEntry,
  status: 'exited' | 'killed' | 'abandoned',
  exitCode: number | null,
  signal: string | null,
): Promise<void> {
  const meta = entry.meta;
  if (meta.exitedAt) return;
  const durationMs = Date.now() - new Date(meta.startedAt).getTime();
  meta.status = status;
  meta.exitCode = exitCode;
  meta.exitedAt = nowIso();
  entry.logStream?.end();
  entry.logStream = null;
  entry.child = null;
  entry.backend = null;
  await writeMeta(this.storage, meta).catch(() => undefined);
  entry.emitter.emit('exited', { id: meta.id, exitCode, signal, durationMs });
}
```

Use `finishEntry` in the local exit handler instead of duplicating metadata/log cleanup (`status = signal !== null ? 'killed' : 'exited'`). Keep the existing 100 ms `drainStdio` before finalizing local children.

Add `startBackend` and `startBackendProcess`:

```ts
async startBackend(
  config: SpawnConfig,
  startedByParticipantId: string,
  starter: ProcessBackendStarter,
  onOutput?: (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer) => void,
): Promise<ProcessHandle> {
  const workspaceId = config.workspaceId;
  if (!workspaceId) return this.startBackendProcess(config, startedByParticipantId, starter, onOutput);
  return withKeyedLock(this.workspaceLocks, workspaceId, () => {
    if (this.removedWorkspaces.has(workspaceId))
      throw new WorkspaceConflictError('Workspace was removed');
    return this.startBackendProcess(config, startedByParticipantId, starter, onOutput);
  });
}

private async startBackendProcess(
  config: SpawnConfig,
  startedByParticipantId: string,
  starter: ProcessBackendStarter,
  onOutput?: (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer) => void,
): Promise<ProcessHandle> {
  const id = createId('proc');
  const cwd = config.cwd ?? this.workspaceRoot;
  const args = config.args ?? [];
  const tty = config.tty ?? false;
  await mkdir(join(this.workspaceRoot, '.legion', 'processes', id), { recursive: true });
  const meta: ProcessMeta = {
    id,
    name: config.name,
    command: config.command,
    args,
    cwd,
    tty,
    shell: config.shell ?? false,
    startedAt: nowIso(),
    startedByParticipantId,
    pid: 0,
    status: 'starting',
    exitCode: null,
    exitedAt: null,
    workspaceId: config.workspaceId,
  };
  await writeMeta(this.storage, meta);
  const emitter = new EventEmitter();
  emitter.on('error', () => undefined);
  const ringBuffer = new RingBuffer();
  const logStream = createWriteStream(
    join(this.workspaceRoot, '.legion', 'processes', id, 'output.log'),
    { flags: 'a' },
  );
  const entry: ProcessEntry = {
    meta,
    child: null,
    backend: null,
    emitter,
    ringBuffer,
    logStream,
    logByteCount: 0,
  };
  let started = false;
  let finalized = false;
  let pendingExit: ProcessExitInfo | null = null;
  let pendingError: unknown = null;
  const finalize = async (status: 'exited' | 'killed' | 'abandoned', info: ProcessExitInfo) => {
    if (finalized) return;
    finalized = true;
    await this.finishEntry(entry, status, info.exitCode, info.signal ?? null);
  };
  const context: ProcessBackendContext = {
    output: (stream, chunk) =>
      this.writeChunk(entry, tty ? 'combined' : stream, chunk, onOutput),
    exited: (info) => {
      if (!started) {
        pendingExit = info;
        return;
      }
      void finalize(info.signal ? 'killed' : 'exited', info);
    },
    error: (error) => {
      if (!started) {
        pendingError = error;
        return;
      }
      emitter.emit('error', { id, error: String(error) });
      void finalize('abandoned', { exitCode: null });
    },
  };
  let backend: ProcessBackend;
  try {
    backend = await starter(context);
  } catch (error) {
    finalized = true;
    await this.finishEntry(entry, 'abandoned', null, null).catch(() => undefined);
    emitter.emit('error', { id, error: String(error) });
    throw error;
  }
  entry.backend = backend;
  meta.pid = backend.pid;
  meta.status = 'running';
  await writeMeta(this.storage, meta);
  this.live.set(id, entry);
  started = true;
  emitter.emit('started', { id, pid: meta.pid, startedAt: meta.startedAt });
  if (pendingError !== null) {
    emitter.emit('error', { id, error: String(pendingError) });
    await finalize('abandoned', { exitCode: null });
  } else if (pendingExit) {
    await finalize(pendingExit.signal ? 'killed' : 'exited', pendingExit);
  }
  return this.toHandle(meta);
}
```

Add `executeBackend` using the same output collection/exit race pattern as `execute`, but starting with `startBackend` and checking `entry.meta.exitedAt` before waiting on `entry.emitter.once('exited', ...)`. On timeout call `this.stop(handle.id, { signal: 'SIGTERM', graceMs: 5000 })`; if stop throws because the backend already exited, use the entry's real exit metadata.

Route backend operations before local-child logic:

```ts
// stop(), before using entry.child
if (entry.backend) {
  const exitPromise = new Promise<void>((resolve) => entry.emitter.once('exited', () => resolve()));
  const signal = opts?.signal ?? 'SIGTERM';
  const graceMs = opts?.graceMs ?? 5000;
  try {
    await entry.backend.stop({ signal, graceMs });
  } catch (error) {
    if (entry.meta.exitedAt == null) throw error;
  }
  const result = await Promise.race([
    exitPromise.then(() => 'exited' as const),
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000)),
  ]);
  if (result === 'timeout' && entry.meta.exitedAt == null) {
    await this.finishEntry(entry, 'killed', null, signal);
  }
  return;
}
```

In `writeInput`, change the live-entry guard to accept either a local child or a backend, then route before the local-child branch:

```ts
const entry = this.live.get(id);
if (!entry || entry.meta.status !== 'running' || (!entry.child && !entry.backend)) {
  throw new Error(`Process ${id} is not running`);
}
if (entry.backend) {
  await entry.backend.writeInput(data, eof);
  return;
}
```

Keep `resize` synchronous for local PTYs and return a promise only for backends:

```ts
resize(id: string, cols: number, rows: number): void | Promise<void> {
  const entry = this.live.get(id);
  if (!entry || entry.meta.status !== 'running' || (!entry.child && !entry.backend)) {
    throw new Error(`Process ${id} is not running`);
  }
  if (!entry.meta.tty) throw new Error(`Process ${id} has no interactive terminal`);
  if (![cols, rows].every((size) => Number.isInteger(size) && size >= 1 && size <= 1000)) {
    throw new Error('Terminal dimensions must be integers from 1 through 1000');
  }
  if (entry.backend) {
    if (!entry.backend.resize) throw new Error(`Process ${id} has no interactive terminal`);
    return Promise.resolve(entry.backend.resize(cols, rows)).then(() => undefined);
  }
  (entry.child as IPty).resize(cols, rows);
}
```

Update `process-tools.ts` resize branch to `await pm(ctx).resize(a.id, a.resize.cols, a.resize.rows);`.

In `shutdown`, for each running backend call `backend.stop({ signal: 'SIGTERM', graceMs })` best-effort, wait the shared grace, then for still-running entries call `backend.stop({ signal: 'SIGKILL', graceMs: 0 })` and finalize them as `killed` (do not touch `entry.child` when it is null). Keep local child shutdown behavior unchanged.

- [ ] **Step 5: Run focused tests**

Run: `npx vitest run packages/core/src/process/ProcessManager.backend.test.ts packages/core/src/process/ProcessManager.test.ts packages/core/src/process/process-tools.test.ts packages/core/src/process/process-tools.workspace.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/process/ProcessBackend.ts packages/core/src/process/ProcessEntry.ts packages/core/src/process/ProcessManager.ts packages/core/src/process/process-tools.ts packages/core/src/process/ProcessManager.backend.test.ts
git commit -m "feat(process): support provider-backed live processes"
```

### Task 3: Docker definition config parsing and validation

**Files:**

- Create: `packages/core/src/workspace/providers/docker/DockerDefinitionConfig.ts`
- Test: `packages/core/src/workspace/providers/docker/DockerDefinitionConfig.test.ts`

**Interfaces:**

- Consumes: Docker config interfaces from Task 1, `WorkspaceValidationError`.
- Produces: `ResolvedDockerDefinition`, `ResolvedDockerMount`, `ResolvedDockerNetwork`, `ResolvedPortBinding`, `resolveDockerDefinition(definition, providerName)`, `validateDockerDefinition(definition, providerName)`, `assertBindAllowed(source, allowedMountRoots)`.
- Resolved shell defaults to `{ program: '/bin/sh', args: ['-c'] }`; omitted mounts resolve to one managed volume at `workspacePath`; `mounts: []` stays empty. `ResolvedDockerDefinition` stores normalized mode-specific network fields and `publishAllPorts` default `false`.

- [ ] **Step 1: Write failing validation tests**

Create `DockerDefinitionConfig.test.ts`:

```ts
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceDefinition } from '@legion-collective/types';
import { assertBindAllowed, resolveDockerDefinition } from './DockerDefinitionConfig.js';

const def = (
  config: Record<string, unknown>,
  spec: Record<string, unknown> = {},
): WorkspaceDefinition =>
  ({
    id: 'dev',
    name: 'Dev',
    lifecycle: 'ephemeral',
    spec,
    providers: { docker: { config } },
    defaultProvider: 'docker',
  }) as WorkspaceDefinition;

it('applies defaults and injects one managed workspace volume', () => {
  const resolved = resolveDockerDefinition(def({}, { image: 'node:22-slim' }), 'docker');
  expect(resolved).toMatchObject({
    image: 'node:22-slim',
    workspacePath: '/workspace',
    root: '',
    pullPolicy: 'missing',
    shell: { program: '/bin/sh', args: ['-c'] },
    setupTimeoutMs: 600000,
    mounts: [{ type: 'volume', managed: true, target: '/workspace', readOnly: false }],
    network: { mode: 'none', networks: [], ports: [], publishAllPorts: false },
    labels: {},
    hostConfig: {},
  });
});

it('keeps mounts: [] as rootfs-only and validates volume names/targets', () => {
  expect(resolveDockerDefinition(def({ mounts: [] }, { image: 'x' }), 'docker').mounts).toEqual([]);
  expect(() =>
    resolveDockerDefinition(
      def({ mounts: [{ type: 'volume', name: 'legion-ws-x', target: '/a' }] }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('must not use the legion-ws- prefix');
  expect(() =>
    resolveDockerDefinition(
      def({ mounts: [{ type: 'volume', target: '/' }] }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('target');
  expect(() =>
    resolveDockerDefinition(
      def(
        {
          mounts: [
            { type: 'volume', target: '/a' },
            { type: 'bind', source: '/srv/a', target: '/a/' },
          ],
        },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('duplicate mount target');
});

it('validates image, workspacePath, root, resources, shell, devices, and hostConfig reservations', () => {
  expect(() => resolveDockerDefinition(def({}, {}), 'docker')).toThrow('spec.image is required');
  expect(() =>
    resolveDockerDefinition(def({ workspacePath: '/' }, { image: 'x' }), 'docker'),
  ).toThrow('workspacePath');
  expect(() =>
    resolveDockerDefinition(def({ workspacePath: 'rel' }, { image: 'x' }), 'docker'),
  ).toThrow('workspacePath');
  expect(() =>
    resolveDockerDefinition(def({}, { image: 'x', root: '../escape' }), 'docker'),
  ).toThrow('spec.root');
  expect(() =>
    resolveDockerDefinition(def({}, { image: 'x', resources: { cpu: 0 } }), 'docker'),
  ).toThrow('cpu');
  expect(() =>
    resolveDockerDefinition(def({}, { image: 'x', resources: { memoryMb: 1.5 } }), 'docker'),
  ).toThrow('memoryMb');
  expect(() =>
    resolveDockerDefinition(def({ shell: { program: '' } }, { image: 'x' }), 'docker'),
  ).toThrow('shell.program');
  expect(() =>
    resolveDockerDefinition(
      def({ devices: [{ source: '/dev/a', permissions: 'rr' }] }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('permissions');
  expect(() =>
    resolveDockerDefinition(def({ hostConfig: { NetworkMode: 'host' } }, { image: 'x' }), 'docker'),
  ).toThrow('NetworkMode');
  expect(() =>
    resolveDockerDefinition(
      def({ labels: { 'legion.workspace.managed': 'false' } }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('reserved');
});

it('enforces the network mode companion matrix and port validation', () => {
  expect(resolveDockerDefinition(def({}, { image: 'x' }), 'docker').network.mode).toBe('none');
  for (const forbidden of [
    { hostname: 'x' },
    { dns: ['1.1.1.1'] },
    { ports: [{ containerPort: 80 }] },
    { publishAllPorts: true },
    { networks: [{ name: 'n' }] },
  ]) {
    expect(() =>
      resolveDockerDefinition(
        def({ network: { mode: 'none', ...forbidden } }, { image: 'x' }),
        'docker',
      ),
    ).toThrow();
  }
  expect(() =>
    resolveDockerDefinition(
      def({ network: { mode: 'host', ports: [{ containerPort: 80 }] } }, { image: 'x' }),
      'docker',
    ),
  ).toThrow();
  expect(() =>
    resolveDockerDefinition(
      def({ network: { mode: 'container:c1', hostname: 'x' } }, { image: 'x' }),
      'docker',
    ),
  ).toThrow();
  expect(() =>
    resolveDockerDefinition(
      def({ network: { mode: 'custom', networks: [] } }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('custom');
  expect(() =>
    resolveDockerDefinition(
      def(
        { network: { mode: 'custom', networks: [{ name: 'n', aliases: ['a'] }, { name: 'n' }] } },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('duplicate network');
  expect(() =>
    resolveDockerDefinition(
      def(
        { network: { mode: 'custom', networks: [{ name: 'n' }], macAddress: '02:42:00:00:00:01' } },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('macAddress');
  expect(() =>
    resolveDockerDefinition(
      def(
        { network: { mode: 'bridge', ports: [{ containerPort: 80, protocol: 'icmp' }] } },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('protocol');
  expect(() =>
    resolveDockerDefinition(
      def(
        {
          network: {
            mode: 'bridge',
            ports: [
              { containerPort: 80 },
              { containerPort: 81, hostPort: 8080 },
              { containerPort: 82, hostPort: 8080 },
            ],
          },
        },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('host port');
});

it('resolves custom networks and bridge ports into normalized resolved values', () => {
  const custom = resolveDockerDefinition(
    def(
      {
        workspacePath: '/work',
        pullPolicy: 'always',
        shell: { program: '/bin/bash' },
        network: {
          mode: 'custom',
          hostname: 'dev',
          networks: [{ name: 'backend', aliases: ['api'], ipv4Address: '172.20.0.10' }],
          ports: [{ containerPort: 80, hostPort: 8080, hostIp: '127.0.0.1' }],
        },
      },
      { image: 'img:1', root: 'app', env: { A: '1' }, resources: { cpu: 2, memoryMb: 256 } },
    ),
    'docker',
  );
  expect(custom.network).toMatchObject({
    mode: 'custom',
    hostname: 'dev',
    networks: [{ name: 'backend', aliases: ['api'], ipv4Address: '172.20.0.10' }],
    ports: [{ containerPort: 80, protocol: 'tcp', hostPort: 8080, hostIp: '127.0.0.1' }],
  });
  expect(custom.resources).toEqual({ nanoCpus: 2_000_000_000, memoryBytes: 256 * 1024 * 1024 });
  expect(custom.shell).toEqual({ program: '/bin/bash', args: ['-c'] });
  expect(custom.root).toBe('app');
});

it('enforces the bind allowlist lexically and through existing symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-bind-'));
  try {
    const allowed = join(root, 'allowed');
    const outside = join(root, 'outside');
    await mkdir(allowed);
    await mkdir(outside);
    await symlink(outside, join(allowed, 'escape'));
    await assertBindAllowed(join(allowed, 'new', 'dir'), [allowed]);
    await assertBindAllowed(allowed, [allowed]);
    await expect(assertBindAllowed(join(outside, 'x'), [allowed])).rejects.toThrow('not allowed');
    await expect(assertBindAllowed(join(allowed, 'escape', 'x'), [allowed])).rejects.toThrow(
      'not allowed',
    );
    await expect(assertBindAllowed('/etc/passwd', [])).rejects.toThrow('no bind mount roots');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerDefinitionConfig.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement resolved types, validation, and allowlist canonicalization**

Create `DockerDefinitionConfig.ts`. Define these resolved interfaces:

```ts
export interface ResolvedDockerMount {
  type: 'bind' | 'volume';
  source?: string;
  name?: string;
  managed: boolean;
  target: string;
  readOnly: boolean;
}

export interface ResolvedDockerNetwork {
  mode: DockerNetworkMode;
  networks: DockerNetworkAttachment[];
  hostname?: string;
  domainname?: string;
  dns?: string[];
  dnsSearch?: string[];
  dnsOptions?: string[];
  extraHosts?: string[];
  macAddress?: string;
  ports: ResolvedPortBinding[];
  publishAllPorts: boolean;
}

export interface ResolvedPortBinding {
  containerPort: number;
  protocol: 'tcp' | 'udp' | 'sctp';
  hostIp?: string;
  hostPort?: number;
}

export interface ResolvedDockerDevice {
  source: string;
  target: string;
  permissions: string;
}

export interface ResolvedDockerDefinition {
  providerName: string;
  image: string;
  workspacePath: string;
  root: string;
  setup: string[];
  env: Record<string, string>;
  resources: { nanoCpus?: number; memoryBytes?: number };
  pullPolicy: 'never' | 'missing' | 'always';
  mounts: ResolvedDockerMount[];
  shell: { program: string; args: string[] };
  network: ResolvedDockerNetwork;
  user?: string;
  entrypoint?: string[];
  command?: string[];
  labels: Record<string, string>;
  privileged?: boolean;
  capAdd?: string[];
  capDrop?: string[];
  securityOpt?: string[];
  devices?: ResolvedDockerDevice[];
  readOnlyRootfs?: boolean;
  pidMode?: string;
  ipcMode?: string;
  utsMode?: string;
  usernsMode?: string;
  shmSize?: number;
  runtime?: string;
  init?: boolean;
  stopTimeout?: number;
  stopSignal?: string;
  setupTimeoutMs: number;
  hostConfig: Record<string, unknown>;
}
```

Implement pure helpers with these exact behaviors:

```ts
function fail(message: string): never {
  throw new WorkspaceValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) fail(`${field} must be a non-empty string`);
  return value;
}

function stringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    fail(`${field} must be an array of non-empty strings`);
  }
  return [...value] as string[];
}

function stringMap(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.values(value).some((v) => typeof v !== 'string')) {
    fail(`${field} must be an object of string values`);
  }
  return value as Record<string, string>;
}

function containerPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || !posix.isAbsolute(value)) {
    fail(`${field} must be an absolute container path`);
  }
  const normalized = posix.normalize(value);
  if (normalized === '/') fail(`${field} must not be /`);
  return normalized;
}
```

`resolveDockerDefinition` must merge `definition.spec` then `definition.providers[providerName].spec`, read config with `definition.providers[providerName]?.config ?? {}` (must be an object), and validate:

- `image`: required non-empty string after trim.
- `workspacePath`: default `/workspace`, `containerPath`.
- `root`: `spec.root ?? ''`; must be relative, normalize via `posix.normalize`, reject absolute or `..`/leading `../`; `''`/`.` becomes `''`.
- `setup`: `stringArray(spec.setup, 'spec.setup') ?? []`.
- `env`: `stringMap(spec.env, 'spec.env') ?? {}`.
- `resources.cpu`: positive finite number if present; map to rounded `cpu * 1e9`; `memoryMb`: positive integer if present; map to `memoryMb * 1024 * 1024`; ignore `diskMb`.
- `pullPolicy`: default `missing`; must be `never|missing|always`.
- `mounts`: if `config.mounts === undefined`, resolve to `[{ type: 'volume', managed: true, target: workspacePath, readOnly: false }]`; if array, validate each object:
  - common: `target = containerPath`, unique normalized targets, `readOnly` boolean default false.
  - bind: `source` absolute string (normalize with `posix.normalize`); `managed: false`.
  - volume: omitted/undefined `name` means `managed: true`; explicit `name` must match `/^[A-Za-z0-9][A-Za-z0-9_.-]*$/`, must not start `legion-ws-`, `managed: false`.
- `shell`: object if present; `program` non-empty string default `/bin/sh`; `args` string array default `['-c']`.
- `network` + mode matrix:
  - default `{ mode: 'none' }`; validate mode string one of four or `container:` with non-empty target.
  - `validateForbidden(fields)` rejects if any listed key is `!== undefined`, except `ports`/`publishAllPorts`/arrays still reject when present even if empty.
  - `none`: reject `networks`, `hostname`, `domainname`, `dns`, `dnsSearch`, `dnsOptions`, `extraHosts`, `macAddress`, `ports`, `publishAllPorts`.
  - `bridge`: reject `networks`; allow hostname/domainname/dns*/extraHosts/macAddress/ports/publishAllPorts.
  - `host`: reject `networks`, `dns`, `dnsSearch`, `dnsOptions`, `extraHosts`, `macAddress`, `ports`, `publishAllPorts`; reject `hostname`/`domainname` when `config.utsMode === 'host'`.
  - `container:<target>`: reject `networks`, hostname/domainname, DNS*, extraHosts, macAddress, ports, publishAllPorts.
  - `custom`: reject container-level `macAddress`; require non-empty `networks` array; validate each attachment: non-empty unique name, optional string arrays (`aliases`, `linkLocalIps`, `links`), optional non-empty strings (`ipv4Address`, `ipv6Address`), MAC format, `driverOpts` string map; reject duplicate IPv4/IPv6/MAC values across attachments.
  - Validate `hostname`/`domainname` non-empty strings; `dns`/`dnsSearch`/`dnsOptions`/`extraHosts` non-empty string arrays; MAC format `/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/`; `publishAllPorts` boolean default false.
  - Ports: valid only bridge/custom; `containerPort` integer 1..65535; `protocol` default `tcp` and one of `tcp|udp|sctp`; optional integer `hostPort` 1..65535; optional non-empty `hostIp`. Reject duplicate exact tuple and colliding host bindings (same protocol/hostPort where omitted or `0.0.0.0`/`::` overlaps explicit IPs). Resolve into `{containerPort, protocol, hostIp?, hostPort?}`.
- `user`: non-empty string if present.
- `entrypoint`/`command`: string arrays if present (empty array allowed and counts as supplied).
- `labels`: string map; reject any key starting `legion.workspace.` with `reserved label`.
- `privileged`, `readOnlyRootfs`, `init`: booleans if present.
- `capAdd`, `capDrop`, `securityOpt`: string arrays if present.
- `devices`: array of objects; non-empty `source`; `target` default `source`; `permissions` default `rwm`; permissions non-empty, only `r`, `w`, `m`, no duplicates.
- `pidMode`, `ipcMode`, `utsMode`, `usernsMode`, `runtime`, `stopSignal`: non-empty strings if present.
- `shmSize`: positive integer if present.
- `stopTimeout`: non-negative integer if present (Docker seconds).
- `setupTimeoutMs`: positive integer default `600000`.
- `hostConfig`: object if present; reject provider-owned keys:
  `AutoRemove`, `Mounts`, `Binds`, `VolumesFrom`, `NetworkMode`, `PortBindings`, `PublishAllPorts`, `Dns`, `DnsOptions`, `DnsSearch`, `ExtraHosts`, `Links`. `NetworkMode` check must use exact keys.
- Unknown config keys are ignored for forward compatibility; every known field above is validated.

Implement bind allowlist canonicalization with the nearest-existing-ancestor rule:

```ts
async function canonicalWithNearestAncestor(input: string): Promise<string> {
  let current = resolve(input);
  const tail: string[] = [];
  while (true) {
    try {
      const canonical = await realpath(current);
      return tail.length ? resolve(canonical, ...tail.reverse()) : canonical;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return resolve(input);
      const parent = dirname(current);
      if (parent === current) return resolve(input);
      tail.push(basename(current));
      current = parent;
    }
  }
}

export async function assertBindAllowed(
  source: string,
  allowedMountRoots: string[],
): Promise<void> {
  if (!posix.isAbsolute(source)) fail(`bind mount source must be absolute: ${source}`);
  if (allowedMountRoots.length === 0) {
    fail(`bind mount '${source}' is not allowed: no bind mount roots are configured`);
  }
  const canonicalSource = await canonicalWithNearestAncestor(source);
  for (const root of allowedMountRoots) {
    const canonicalRoot = await canonicalWithNearestAncestor(root);
    const rel = relative(canonicalRoot, canonicalSource);
    if (rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))) return;
  }
  fail(`bind mount '${source}' is not allowed by allowedMountRoots`);
}
```

`validateDockerDefinition` simply calls `resolveDockerDefinition(definition, providerName)` and discards the result.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerDefinitionConfig.test.ts`
Expected: PASS.
Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/types/src/workspace.ts packages/core/src/workspace/providers/docker/DockerDefinitionConfig.ts packages/core/src/workspace/providers/docker/DockerDefinitionConfig.test.ts
git commit -m "feat(docker): validate workspace definition config"
```

### Task 4: DockerClient boundary and dockerode implementation

**Files:**

- Modify: `packages/core/package.json` (via npm install), `package-lock.json`
- Create: `packages/core/src/workspace/providers/docker/DockerClient.ts`
- Create: `packages/core/src/workspace/providers/docker/DockerodeDockerClient.ts`
- Test: `packages/core/src/workspace/providers/docker/DockerodeDockerClient.test.ts`

**Interfaces:**

- Produces `DockerClient` with lifecycle, image, volume, exec, and archive methods.
- Produces `DockerodeDockerClient(socketPath, dockerFactory?)` implementing `DockerClient`; 404 inspect/get returns `null`; remove/volume-remove treat 404 as success; start treats Docker status 304 as success.
- `DockerExecSession` exposes `stdin`, `stdout`, optional `stderr` (separate streams for non-TTY; TTY `stdout` is combined output), and `close()`.

- [ ] **Step 1: Install runtime dependencies**

Run:

```bash
npm install dockerode tar-stream --workspace=packages/core
npm install -D @types/dockerode @types/tar-stream --workspace=packages/core
```

Expected: `packages/core/package.json` lists `dockerode` and `tar-stream` under dependencies and their types under devDependencies; lockfile updated.

- [ ] **Step 2: Write failing client mapping test**

Create `DockerodeDockerClient.test.ts`:

```ts
import { vi } from 'vitest';
import type Docker from 'dockerode';
import { DockerodeDockerClient } from './DockerodeDockerClient.js';

it('maps container create options and returns null for missing containers', async () => {
  const createContainer = vi.fn(async () => ({ id: 'container-1' }));
  const inspect = vi.fn(async () => {
    throw Object.assign(new Error('no such container'), { statusCode: 404 });
  });
  const fakeDocker = {
    createContainer,
    getContainer: vi.fn(() => ({ inspect })),
  } as unknown as Docker;
  const client = new DockerodeDockerClient('/tmp/docker.sock', () => fakeDocker);

  await expect(
    client.createContainer({
      name: 'legion-ws-key',
      image: 'img:1',
      workingDir: '/workspace',
      env: ['A=1'],
      labels: { 'legion.workspace.managed': 'true' },
      entrypoint: [],
      command: ['/bin/sh', '-c', 'keepalive'],
      exposedPorts: ['80/tcp'],
      hostConfig: { AutoRemove: false, NetworkMode: 'none' },
    }),
  ).resolves.toEqual({ id: 'container-1' });
  expect(createContainer).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'legion-ws-key',
      Image: 'img:1',
      WorkingDir: '/workspace',
      Env: ['A=1'],
      Labels: { 'legion.workspace.managed': 'true' },
      Entrypoint: [],
      Cmd: ['/bin/sh', '-c', 'keepalive'],
      ExposedPorts: { '80/tcp': {} },
      HostConfig: { AutoRemove: false, NetworkMode: 'none' },
    }),
  );
  await expect(client.inspectContainer('missing')).resolves.toBeNull();
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerodeDockerClient.test.ts`
Expected: FAIL because `DockerodeDockerClient` does not exist.

- [ ] **Step 4: Implement DockerClient interface**

Create `DockerClient.ts`:

```ts
import type { Readable, Writable } from 'node:stream';
import type { DockerNetworkAttachment } from '@legion-collective/types';

export interface DockerContainerSpec {
  name: string;
  image: string;
  user?: string;
  workingDir: string;
  env: string[];
  labels: Record<string, string>;
  entrypoint?: string[];
  command?: string[];
  hostname?: string;
  domainname?: string;
  macAddress?: string;
  stopSignal?: string;
  stopTimeout?: number;
  exposedPorts?: string[];
  hostConfig: Record<string, unknown>;
  networkingConfig?: { EndpointsConfig: Record<string, DockerEndpointConfig> };
}

export interface DockerEndpointConfig {
  Aliases?: string[];
  IPAMConfig?: { IPv4Address?: string; IPv6Address?: string; LinkLocalIPs?: string[] };
  MacAddress?: string;
  Links?: string[];
  DriverOpts?: Record<string, string>;
}

export interface DockerContainerInfo {
  id: string;
  name: string;
  running: boolean;
  status: string;
  labels: Record<string, string>;
  stopSignal?: string;
  stopTimeout?: number;
}

export interface DockerExecSpec {
  containerId: string;
  cmd: string[];
  workingDir?: string;
  env?: string[];
  user?: string;
  tty: boolean;
  attachStdin: boolean;
  consoleSize?: { cols: number; rows: number };
}

export interface DockerExecInfo {
  id: string;
  running: boolean;
  exitCode: number | null;
  pid: number;
}

export interface DockerExecSession {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  close(): void;
}

export interface DockerArchiveStat {
  type: 'file' | 'directory' | 'other';
  size: number;
  mtimeMs: number;
}

export interface DockerClient {
  ping(): Promise<void>;
  inspectImage(image: string): Promise<{ id: string } | null>;
  pullImage(image: string, onProgress?: (event: unknown) => void): Promise<void>;
  createContainer(spec: DockerContainerSpec): Promise<{ id: string }>;
  inspectContainer(id: string): Promise<DockerContainerInfo | null>;
  startContainer(id: string): Promise<void>;
  stopContainer(id: string, opts?: { timeoutSeconds?: number; signal?: string }): Promise<void>;
  removeContainer(id: string, opts?: { force?: boolean }): Promise<void>;
  createVolume(name: string, labels?: Record<string, string>): Promise<void>;
  inspectVolume(name: string): Promise<{ name: string } | null>;
  removeVolume(name: string): Promise<void>;
  createExec(spec: DockerExecSpec): Promise<{ id: string }>;
  startExec(execId: string, opts: { tty: boolean; stdin: boolean }): Promise<DockerExecSession>;
  inspectExec(execId: string): Promise<DockerExecInfo>;
  resizeExec(execId: string, cols: number, rows: number): Promise<void>;
  getArchive(containerId: string, path: string): Promise<Buffer>;
  putArchive(containerId: string, path: string, tar: Buffer): Promise<void>;
  headArchive(containerId: string, path: string): Promise<DockerArchiveStat | null>;
}

export interface DockerClientNetworkAttachment extends DockerNetworkAttachment {}
```

Remove the unused alias declaration if `DockerNetworkAttachment` is only needed by consumers; the file should compile with strict unused checks.

- [ ] **Step 5: Implement DockerodeDockerClient**

Create `DockerodeDockerClient.ts` using `import Docker from 'dockerode'`, `PassThrough` from `node:stream`, and the interfaces above. Use a helper:

```ts
function statusCode(error: unknown): number | undefined {
  const value =
    (error as { statusCode?: unknown; status?: unknown } | null)?.statusCode ??
    (error as { status?: unknown } | null)?.status;
  return typeof value === 'number' ? value : undefined;
}

async function nullable<T>(operation: () => Promise<T>): Promise<T | null> {
  try {
    return await operation();
  } catch (error) {
    if (statusCode(error) === 404) return null;
    throw error;
  }
}
```

Constructor accepts `socketPath` and optional `dockerFactory`:

```ts
export class DockerodeDockerClient implements DockerClient {
  private readonly docker: Docker;
  constructor(
    socketPath: string,
    dockerFactory: (options: { socketPath: string }) => Docker = (options) => new Docker(options),
  ) {
    this.docker = dockerFactory({ socketPath });
  }
  // methods below
}
```

Implement methods as follows:

- `ping`: `await this.docker.ping()`.
- `inspectImage`: `nullable(() => this.docker.getImage(image).inspect())`; return `{ id: String(info.Id) }` (empty `Id` is acceptable for fakes).
- `pullImage`: `docker.pull(image, callback)` then `docker.modem.followProgress(stream, done, onProgress)`; reject on either error.
- `createContainer`: map semantic fields to Dockerode create payload:
  `name`, `Image`, `User`, `WorkingDir`, `Env`, `Labels`, `Entrypoint`, `Cmd`, `Hostname`, `Domainname`, `MacAddress`, `StopSignal`, `StopTimeout`, `ExposedPorts` built as `Object.fromEntries(spec.exposedPorts.map((p) => [p, {}]))`, `HostConfig`, `NetworkingConfig`, and attach flags all false (`AttachStdin:false`, `AttachStdout:false`, `AttachStderr:false`, `Tty:false`, `OpenStdin:false`, `StdinOnce:false`). Omit optional keys when undefined, including `Entrypoint` and `Cmd` so Docker standard override semantics apply; preserve empty arrays.
- `inspectContainer`: `nullable(() => container.inspect())`; map `{ id: info.Id, name: info.Name, running: info.State.Running, status: info.State.Status, labels: info.Config.Labels ?? {}, stopSignal: info.Config.StopSignal, stopTimeout: info.Config.StopTimeout }`.
- `startContainer`: `container.start()`, treating status 304 as success.
- `stopContainer`: `container.stop({ ...(opts?.timeoutSeconds !== undefined ? { t: opts.timeoutSeconds } : {}), ...(opts?.signal ? { signal: opts.signal } : {}) })`.
- `removeContainer`: `container.remove({ force: opts?.force ?? false, v: false })`, ignore 404.
- Volumes: `docker.createVolume({ Name: name, Labels: labels })`; `inspectVolume` via `nullable(() => docker.getVolume(name).inspect()).then(v => v ? { name: String(v.Name ?? name) } : null)`; `removeVolume` calls `docker.getVolume(name).remove()` and ignores 404.
- `createExec`: `container.exec({ Cmd, WorkingDir, Env, User, AttachStdin, AttachStdout: true, AttachStderr: true, Tty, ...(consoleSize ? { ConsoleSize: [rows, cols] } : {}) })`; return `{ id: exec.id }`.
- `startExec`: obtain `const exec = this.docker.getExec(execId); const stream = await exec.start({ hijack: true, stdin: opts.stdin });` as a duplex stream. Create a `PassThrough` for stdin (`stream` itself is writable and readable; wrap it as `stdin: stream`). If `opts.tty`, return `stdout: stream`, no `stderr`. For non-TTY, demux Docker multiplexed frames: allocate `stdout = new PassThrough()`, `stderr = new PassThrough()`; parse the 8-byte header (`streamType = chunk[0]`, payload size = `chunk.readUInt32BE(4)`), route payload bytes to the selected PassThrough, handle partial frames across chunks, end both on stream end/error. `close()` destroys the underlying stream and any pass-throughs.
- `inspectExec`: `const info = await this.docker.getExec(execId).inspect(); return { id: execId, running: info.Running, exitCode: info.ExitCode ?? null, pid: info.Pid ?? 0 }`.
- `resizeExec`: `await this.docker.getExec(execId).resize({ h: rows, w: cols })`.
- `getArchive`: `const stream = await container.getArchive({ path }); collect chunks into a Buffer` (reject stream error).
- `putArchive`: `await container.putArchive(tar, { path })`.
- `headArchive`: call `getArchive` through a `container.getArchive({ path })` stream, read only the first 512-byte tar header, then destroy the stream. Return `null` for 404. Parse tar octal `size` (offset 124..136), `mtime` (136..148), typeflag at 156 (`0`/`\0` → file, `5` → directory, otherwise other), and return `{ type, size, mtimeMs: seconds * 1000 }`.

Use helper `getContainer(id)` and `getExec(id)` wrappers around `this.docker.getContainer(id)` / `this.docker.getExec(id)`.

- [ ] **Step 6: Run focused test and typecheck**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerodeDockerClient.test.ts`
Expected: PASS.
Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/core/package.json package-lock.json packages/core/src/workspace/providers/docker/DockerClient.ts packages/core/src/workspace/providers/docker/DockerodeDockerClient.ts packages/core/src/workspace/providers/docker/DockerodeDockerClient.test.ts
git commit -m "feat(docker): add Docker Engine client boundary"
```

### Task 5: Shell runner, path containment, and archive helpers

**Files:**

- Create: `packages/core/src/workspace/providers/docker/DockerShellRunner.ts`
- Create: `packages/core/src/workspace/providers/docker/DockerPaths.ts`
- Create: `packages/core/src/workspace/providers/docker/DockerArchive.ts`
- Test: `packages/core/src/workspace/providers/docker/DockerPaths.test.ts`
- Test: `packages/core/src/workspace/providers/docker/DockerArchive.test.ts`

**Interfaces:**

- Produces `DockerCommandResult`, `DockerShellRunner(client, containerId, shell, baseEnv)`, `run(script, opts)`, `signal(pid, signal)`.
- Produces `shellQuote(value)`, `lexicalContainerPath(workspacePath, input)`, `resolveWorkspaceRoot(runner, workspacePath)`, `resolveContainerPath(runner, workspacePath, input)`.
- Produces archive helpers `packSingleFile(name, data)`, `packDirectory` (test helper not needed), `extractFile(tar)`, `listArchive(tar, directoryPath)`.

- [ ] **Step 1: Write failing path and archive tests**

Create `DockerPaths.test.ts`:

```ts
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { lexicalContainerPath, resolveContainerPath, resolveWorkspaceRoot } from './DockerPaths.js';
import type { DockerCommandResult, DockerCommandRunner } from './DockerShellRunner.js';

function localRunner(): DockerCommandRunner {
  return {
    async run(script, opts): Promise<DockerCommandResult> {
      return new Promise((resolve) => {
        const child = spawn('/bin/sh', ['-c', script], {
          cwd: opts?.cwd,
          env: { ...process.env, ...opts?.env },
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on('data', (c: Buffer) => stdout.push(c));
        child.stderr.on('data', (c: Buffer) => stderr.push(c));
        child.on('close', (code) =>
          resolve({
            exitCode: code,
            stdout: Buffer.concat(stdout),
            stderr: Buffer.concat(stderr),
            timedOut: false,
            pid: child.pid ?? 0,
          }),
        );
      });
    },
    async signal() {},
  };
}

it('normalizes lexical paths and rejects escapes', () => {
  expect(lexicalContainerPath('/workspace', 'a/../b')).toBe('/workspace/b');
  expect(lexicalContainerPath('/workspace', '/workspace/x')).toBe('/workspace/x');
  expect(() => lexicalContainerPath('/workspace', '../etc')).toThrow('outside workspace');
  expect(() => lexicalContainerPath('/workspace', '/etc/passwd')).toThrow('outside workspace');
});

it('resolves workspace roots and rejects symlink escapes while allowing internal symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-paths-'));
  try {
    const workspace = join(root, 'ws');
    const outside = join(root, 'outside');
    await mkdir(join(workspace, 'inside'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret'), 'x');
    await writeFile(join(workspace, 'inside', 'ok'), 'ok');
    await symlink(outside, join(workspace, 'escape'));
    await symlink(join(workspace, 'inside'), join(workspace, 'internal'));
    const runner = localRunner();
    const canonicalRoot = await resolveWorkspaceRoot(runner, workspace);
    expect(canonicalRoot).toBe(workspace);
    await expect(resolveContainerPath(runner, canonicalRoot, 'internal/ok')).resolves.toBe(
      join(workspace, 'inside', 'ok'),
    );
    await expect(resolveContainerPath(runner, canonicalRoot, 'escape/secret')).rejects.toThrow(
      'outside workspace',
    );
    await expect(resolveContainerPath(runner, canonicalRoot, 'escape/new/deep')).rejects.toThrow(
      'outside workspace',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
```

Create `DockerArchive.test.ts`:

```ts
import * as tar from 'tar-stream';
import { extractFile, listArchive, packSingleFile } from './DockerArchive.js';

async function packEntries(
  entries: Array<{ name: string; type: 'file' | 'directory'; data: Buffer }>,
): Promise<Buffer> {
  const pack = tar.pack();
  for (const entry of entries) {
    if (entry.type === 'directory') {
      pack.entry({ name: entry.name, type: 'directory', mode: 0o755 });
    } else {
      pack.entry(
        { name: entry.name, type: 'file', mode: 0o644, size: entry.data.length },
        entry.data,
      );
    }
  }
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

it('packs and extracts a single file', async () => {
  const tarBuffer = await packSingleFile('note.txt', Buffer.from('hello'));
  await expect(extractFile(tarBuffer)).resolves.toEqual({
    name: 'note.txt',
    data: Buffer.from('hello'),
  });
});

it('lists top-level archive entries sorted with directories first', async () => {
  const tarBuffer = await packEntries([
    { name: 'dir/', type: 'directory', data: Buffer.alloc(0) },
    { name: 'dir/file.txt', type: 'file', data: Buffer.from('x') },
    { name: 'a.txt', type: 'file', data: Buffer.from('a') },
  ]);
  const entries = await listArchive(tarBuffer, '/workspace');
  expect(entries).toEqual([
    { name: 'dir', type: 'directory' },
    { name: 'a.txt', type: 'file' },
  ]);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerPaths.test.ts packages/core/src/workspace/providers/docker/DockerArchive.test.ts`
Expected: FAIL because the modules do not exist.

- [ ] **Step 3: Implement shell runner**

Create `DockerShellRunner.ts`:

```ts
export interface DockerCommandResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  pid: number;
}

export interface DockerCommandRunner {
  run(
    script: string,
    opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<DockerCommandResult>;
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void>;
}

export function formatDockerEnv(env: Record<string, string>): string[] {
  return Object.entries(env).map(([key, value]) => `${key}=${value}`);
}

export class DockerShellRunner implements DockerCommandRunner {
  constructor(
    private readonly client: DockerClient,
    private readonly containerId: string,
    private readonly shell: { program: string; args: string[] },
    private readonly baseEnv: Record<string, string> = {},
  ) {}

  private cmd(script: string): string[] {
    return [this.shell.program, ...this.shell.args, script];
  }

  async run(
    script: string,
    opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<DockerCommandResult> {
    const { id } = await this.client.createExec({
      containerId: this.containerId,
      cmd: this.cmd(script),
      workingDir: opts?.cwd,
      env: formatDockerEnv({ ...this.baseEnv, ...opts?.env }),
      tty: false,
      attachStdin: false,
    });
    const session = await this.client.startExec(id, { tty: false, stdin: false });
    const collect = (stream: NodeJS.ReadableStream | undefined): Promise<Buffer> =>
      new Promise((resolve, reject) => {
        if (!stream) return resolve(Buffer.alloc(0));
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer | string) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
      });
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void this.client
          .inspectExec(id)
          .then((info) => (info.pid > 0 ? this.signal(info.pid, 'SIGTERM') : undefined))
          .catch(() => undefined);
        escalation = setTimeout(() => {
          void this.client
            .inspectExec(id)
            .then((info) => (info.pid > 0 ? this.signal(info.pid, 'SIGKILL') : undefined))
            .catch(() => undefined);
        }, 1000);
      }, opts.timeoutMs);
    }
    try {
      const [stdout, stderr, info] = await Promise.all([
        collect(session.stdout),
        collect(session.stderr),
        this.waitForExit(id),
      ]);
      return { exitCode: info.exitCode, stdout, stderr, timedOut, pid: info.pid };
    } finally {
      if (timer) clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      session.close();
    }
  }

  async signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid container process id');
    await this.run(`kill -${signal} ${pid} >/dev/null 2>&1 || true`, { cwd: '/', timeoutMs: 5000 });
  }

  private async waitForExit(execId: string) {
    for (;;) {
      const info = await this.client.inspectExec(execId);
      if (!info.running) return info;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}
```

- [ ] **Step 4: Implement path helpers**

Create `DockerPaths.ts` with `posix` path utilities and shell-safe quoting:

```ts
import { posix } from 'node:path';
import { WorkspaceCapabilityError } from '../../errors.js';
import type { DockerCommandRunner } from './DockerShellRunner.js';

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function lexicalContainerPath(workspacePath: string, input: string): string {
  const root = posix.normalize(workspacePath);
  const candidate = posix.isAbsolute(input)
    ? posix.normalize(input)
    : posix.normalize(posix.join(root, input));
  const rel = posix.relative(root, candidate);
  if (rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel)) {
    throw new WorkspaceCapabilityError(`Invalid path (outside workspace): ${input}`);
  }
  return candidate;
}

export async function resolveWorkspaceRoot(
  runner: DockerCommandRunner,
  workspacePath: string,
): Promise<string> {
  const result = await runner.run(`cd -P -- ${shellQuote(workspacePath)} && pwd -P`, {
    cwd: '/',
    timeoutMs: 10000,
  });
  if (result.exitCode !== 0) {
    throw new WorkspaceCapabilityError(
      `Workspace root '${workspacePath}' does not exist in the container`,
    );
  }
  return result.stdout.toString('utf8').trim();
}

export async function resolveContainerPath(
  runner: DockerCommandRunner,
  workspacePath: string,
  input: string,
): Promise<string> {
  const lexical = lexicalContainerPath(workspacePath, input);
  const script = [
    'resolve_path() {',
    '  target=$1; rest=',
    '  while [ ! -e "$target" ] && [ ! -L "$target" ]; do',
    '    base=${target##*/}; rest="/$base$rest"; target=${target%/*}',
    '    [ -n "$target" ] || target=/',
    '    [ "$target" = / ] && break',
    '  done',
    '  resolved=$(readlink -f -- "$target") || exit 1',
    '  printf \'%s%s\\n\' "$resolved" "$rest"',
    '}',
    `resolve_path ${shellQuote(lexical)}`,
  ].join('\n');
  const result = await runner.run(script, { cwd: workspacePath, timeoutMs: 10000 });
  if (result.exitCode !== 0) {
    throw new WorkspaceCapabilityError(`Invalid path (outside workspace): ${input}`);
  }
  const resolved = result.stdout.toString('utf8').trim();
  const rel = posix.relative(workspacePath, resolved);
  if (rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel)) {
    throw new WorkspaceCapabilityError(`Invalid path (outside workspace): ${input}`);
  }
  return resolved;
}
```

- [ ] **Step 5: Implement archive helpers**

Create `DockerArchive.ts` using `tar-stream`:

- `packSingleFile(name, data): Promise<Buffer>`: create pack, `pack.entry({ name, type: 'file', mode: 0o644, size: data.length }, data)`, finalize, collect chunks into Buffer.
- `extractFile(tar): Promise<{ name: string; data: Buffer }>`: create extract, on `'entry'` inspect header name/type, collect entry data, resolve `{name, data}` for the first regular file; ignore directories/other. Reject on stream error.
- `archiveEntries(tar): Promise<Array<{ name; type: 'file'|'directory'|'other'; data: Buffer }>>` using tar-stream extract; consume every entry stream (`entry.resume()` for entries whose data is not needed); map typeflag `file`/`directory`/other (symlink => other).
- `listArchive(tar, directoryPath)`: compute `rootName = posix.basename(posix.normalize(directoryPath))`; for each archive entry strip `rootName + '/'` when present and skip the root directory entry itself (`name === rootName || name === rootName + '/'`). For remaining entries, take the first path segment. Map a segment to `directory` when its own entry is directory or any descendant exists; otherwise use the entry type (`file` or `other`). Sort directories before files, then `localeCompare`.
- `archivePathStat(info, tar)` helper not needed: `DockerClient.headArchive` provides stat.

- [ ] **Step 6: Run focused tests**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerPaths.test.ts packages/core/src/workspace/providers/docker/DockerArchive.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/workspace/providers/docker/DockerShellRunner.ts packages/core/src/workspace/providers/docker/DockerPaths.ts packages/core/src/workspace/providers/docker/DockerArchive.ts packages/core/src/workspace/providers/docker/DockerPaths.test.ts packages/core/src/workspace/providers/docker/DockerArchive.test.ts
git commit -m "feat(docker): add shell, path, and archive helpers"
```

### Task 6: Docker workspace filesystem adapter

**Files:**

- Create: `packages/core/src/workspace/providers/docker/test-support/FakeLocalDockerClient.ts`
- Create: `packages/core/src/workspace/providers/docker/DockerWorkspaceFs.ts`
- Test: `packages/core/src/workspace/providers/docker/DockerWorkspaceFs.test.ts`

**Interfaces:**

- Consumes: `DockerClient`, `DockerShellRunner`, `DockerPaths`, `DockerArchive`, `withKeyedLock`.
- Produces `DockerWorkspaceFs` implementing `WorkspaceFs` for a canonical in-container root.
- Errors: missing paths reject with an Error carrying `code: 'ENOENT'`; invalid/escaping paths use `WorkspaceCapabilityError`; conditional revision mismatch uses `WorkspaceConflictError`.

- [ ] **Step 1: Add local test double for container exec/archive**

Create `test-support/FakeLocalDockerClient.ts` that exposes `createLocalDockerClient(root: string)`. It implements `createExec`, `startExec`, `inspectExec`, `resizeExec`, `getArchive`, `putArchive`, and `headArchive` against host temp paths (so container paths in tests are real absolute temp paths):

```ts
import { spawn } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import * as tar from 'tar-stream';
import type { DockerClient, DockerExecSpec, DockerExecSession } from '../DockerClient.js';

interface FakeExec {
  spec: DockerExecSpec;
  running: boolean;
  exitCode: number | null;
  pid: number;
}

async function packTree(path: string): Promise<Buffer> {
  const pack = tar.pack();
  const info = await lstat(path);
  const root = basename(path);
  const add = async (abs: string, name: string) => {
    const current = await lstat(abs);
    if (current.isDirectory()) {
      pack.entry({ name: `${name}/`, type: 'directory', mode: 0o755 });
      for (const child of await readdir(abs)) await add(join(abs, child), `${name}/${child}`);
    } else if (current.isSymbolicLink()) {
      pack.entry({ name, type: 'symlink', linkname: await readFile(abs, 'utf8').catch(() => '') });
    } else {
      pack.entry({ name, type: 'file', mode: 0o644, size: current.size }, await readFile(abs));
    }
  };
  if (info.isDirectory()) {
    pack.entry({ name: `${root}/`, type: 'directory', mode: 0o755 });
    for (const child of await readdir(path)) await add(join(path, child), `${root}/${child}`);
  } else {
    await add(path, root);
  }
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function unpackTo(directory: string, tarBuffer: Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const extract = tar.extract();
    extract.on('entry', (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        void (async () => {
          const target = join(directory, header.name.replace(/^\/+/, ''));
          if (header.type === 'directory') {
            await mkdir(target, { recursive: true });
          } else if (header.type === 'file') {
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, Buffer.concat(chunks));
          }
          next();
        })().catch(reject);
      });
      stream.resume();
    });
    extract.on('finish', resolve);
    extract.on('error', reject);
    Readable.from(tarBuffer).pipe(extract);
  });
}

export function createLocalDockerClient(root: string): DockerClient {
  const execs = new Map<string, FakeExec>();
  let sequence = 0;
  const unsupported = async (): Promise<never> => {
    throw new Error(`unsupported fake DockerClient operation for ${root}`);
  };
  return {
    ping: unsupported,
    inspectImage: unsupported,
    pullImage: unsupported,
    createContainer: unsupported,
    inspectContainer: unsupported,
    startContainer: unsupported,
    stopContainer: unsupported,
    removeContainer: unsupported,
    createVolume: unsupported,
    inspectVolume: unsupported,
    removeVolume: unsupported,
    resizeExec: async () => undefined,
    async createExec(spec) {
      const id = `exec-${++sequence}`;
      execs.set(id, { spec, running: false, exitCode: null, pid: 0 });
      return { id };
    },
    async startExec(id, opts): Promise<DockerExecSession> {
      const record = execs.get(id)!;
      const env = { ...process.env };
      for (const pair of record.spec.env ?? []) {
        const index = pair.indexOf('=');
        if (index > 0) env[pair.slice(0, index)] = pair.slice(index + 1);
      }
      const child = spawn(record.spec.cmd[0]!, record.spec.cmd.slice(1), {
        cwd: record.spec.workingDir ?? root,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      record.pid = child.pid ?? 0;
      record.running = true;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      if (opts.tty) {
        child.stdout.on('data', (chunk: Buffer) => stdout.write(chunk));
        child.stderr.on('data', (chunk: Buffer) => stdout.write(chunk));
      } else {
        child.stdout.pipe(stdout);
        child.stderr.pipe(stderr);
      }
      child.on('error', (error) => {
        record.running = false;
        stdout.destroy(error);
        stderr.destroy(error);
      });
      child.on('close', (code) => {
        record.running = false;
        record.exitCode = code;
        stdout.end();
        stderr.end();
      });
      return {
        stdin: child.stdin,
        stdout,
        ...(opts.tty ? {} : { stderr }),
        close() {
          stdout.destroy();
          stderr.destroy();
          if (record.running) child.kill('SIGKILL');
        },
      };
    },
    async inspectExec(id) {
      const record = execs.get(id)!;
      return { id, running: record.running, exitCode: record.exitCode, pid: record.pid };
    },
    async getArchive(_containerId, path) {
      return packTree(path);
    },
    async putArchive(_containerId, path, tarBuffer) {
      await unpackTo(path, tarBuffer);
    },
    async headArchive(_containerId, path) {
      try {
        const info = await lstat(path);
        return {
          type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
          size: info.size,
          mtimeMs: info.mtimeMs,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
  };
}
```

- [ ] **Step 2: Write failing filesystem tests**

Create `DockerWorkspaceFs.test.ts`:

```ts
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DockerClient } from './DockerClient.js';
import { DockerShellRunner } from './DockerShellRunner.js';
import { DockerWorkspaceFs } from './DockerWorkspaceFs.js';
import { createLocalDockerClient } from './test-support/FakeLocalDockerClient.js';

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'legion-docker-fs-'));
  const client = createLocalDockerClient(root);
  const runner = new DockerShellRunner(client, 'container-1', { program: '/bin/sh', args: ['-c'] });
  return { root, client, runner, fs: new DockerWorkspaceFs(client, 'container-1', root, runner) };
}

it('supports write/read/list/stat/rename/delete/mkdir with workspace-relative paths', async () => {
  const { root, fs } = await setup();
  try {
    await expect(fs.write('a/b.txt', 'hello')).resolves.toEqual({ created: true });
    expect((await fs.read('a/b.txt')).data.toString()).toBe('hello');
    expect((await fs.list('.')).map((e) => [e.name, e.type])).toEqual([['a', 'directory']]);
    expect((await fs.stat('a/b.txt')).type).toBe('file');
    await fs.mkdir('empty');
    await fs.rename('a/b.txt', 'a/c.txt');
    await expect(fs.read('a/b.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.delete('a/c.txt');
    await expect(fs.delete('a')).rejects.toThrow();
    await fs.delete('empty');
    expect(await readFile(join(root, 'a', 'b.txt')).catch(() => null)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('supports revision-safe and concurrent conditional writes', async () => {
  const { root, fs } = await setup();
  try {
    await fs.write('note.txt', 'one');
    const revision = await fs.revision!('note.txt');
    await fs.conditionalWrite!('note.txt', 'two', revision);
    expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('two');
    await expect(fs.conditionalWrite!('note.txt', 'three', revision)).rejects.toMatchObject({
      code: 'conflict',
    });
    const current = await fs.revision!('note.txt');
    const results = await Promise.allSettled([
      fs.conditionalWrite!('note.txt', 'a', current),
      fs.conditionalWrite!('note.txt', 'b', current),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'conflict' }),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects symlink and lexical escapes', async () => {
  const { root, client, runner } = await setup();
  const outside = await mkdtemp(join(tmpdir(), 'legion-outside-'));
  try {
    await writeFile(join(outside, 'secret'), 'x');
    await mkdir(join(root, 'ws'), { recursive: true });
    const nested = new DockerWorkspaceFs(client, 'container-1', join(root, 'ws'), runner);
    await symlink(outside, join(root, 'ws', 'escape'));
    await expect(nested.read('escape/secret')).rejects.toThrow('outside workspace');
    await expect(nested.read('../escape')).rejects.toThrow('outside workspace');
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
```

The test setup returns `{ root, client, runner, fs }` so each test constructs nested filesystems from the same client/runner.

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceFs.test.ts`
Expected: FAIL because `DockerWorkspaceFs` does not exist.

- [ ] **Step 4: Implement DockerWorkspaceFs**

Create `DockerWorkspaceFs.ts` with a module-level lock map keyed by `${containerId}:${target}` and helpers:

```ts
function fsError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function contentRevision(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
```

Constructor and core private methods:

```ts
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
  // methods below
}
```

Implement methods mirroring local semantics:

- `list(path)`:
  - resolve target; `info = await client.headArchive(containerId,target)`; null => ENOENT; if not directory => `fsError('ENOTDIR', ...)`.
  - `tar = await client.getArchive(containerId,target)`; return `listArchive(tar,target)`.
- `read(path, options)`:
  - resolve; `info = await headArchive`; null => ENOENT; if type !== file throw `WorkspaceCapabilityError('Path is not a regular file')`.
  - if `options?.maxBytes !== undefined && info.size > options.maxBytes`, return `{ data: Buffer.alloc(0), totalBytes: info.size, from: 0 }` (no revision, matching local).
  - `tar = await client.getArchive(...)`; `{ data } = await extractFile(tar)`.
  - return `{ data, totalBytes: data.length, from: 0, ...(options?.revision ? { revision: contentRevision(data) } : {}) }`.
- `stat(path)`: resolve; `info = await headArchive`; null => ENOENT; return `{type: info.type, size: info.size, mtimeMs: info.mtimeMs}`.
- `write(path, data)`:
  - resolve target; use `withKeyedLock(fileLocks, lockKey, () => this.writeAt(path, target, data))`.
  - `writeAt`: `existing = await headArchive`; if existing and type !== file throw capability; `created = existing === null`; ensure parent with `mkdir -p -- '<dirname>'`; `tar = await packSingleFile(posix.basename(target), Buffer.isBuffer(data) ? data : Buffer.from(data))`; `await client.putArchive(containerId, posix.dirname(target), tar)`; return `{created}`.
- `mkdir(path)`: resolve; run `mkdir -- '<target>'`; non-zero throws mapped code.
- `rename(from,to)`: resolve both first; run `mv -- '<from>' '<to>'`; non-zero throws mapped error.
- `delete(path)`: resolve; `info = await headArchive`; null => ENOENT; run `rmdir -- '<target>'` when directory, else `rm -- '<target>'`; non-zero throws mapped error with stderr.
- `revision(path)`: return `(await this.read(path,{revision:true})).revision!`.
- `conditionalWrite(path, data, revision)`:
  - resolve target; acquire lock.
  - `current = await this.read(path, { revision: true })`; if `current.revision !== revision` throw `new WorkspaceConflictError('The file changed since it was read.')`.
  - `existing = await headArchive(containerId,target)`; if existing && type !== file throw capability; `created = existing === null`.
  - `dir = posix.dirname(target)`, `name = posix.basename(target)`, `temp = posix.join(dir, `.${name}.legion-${randomBytes(6).toString('hex')}.tmp`)`.
  - ensure `dir` exists (`mkdir -p --`); pack one file named `posix.basename(temp)`; `putArchive(containerId,dir,tar)`; run `mv -f -- '<temp>' '<target>'`; on any failure best-effort `rm -f -- '<temp>'` and rethrow.
  - return `{created, revision: contentRevision(buffer)}`.

Use `packSingleFile`, `extractFile`, `listArchive`, `resolveContainerPath`, `shellQuote`, and `randomBytes` imports. Do not access host paths directly.

- [ ] **Step 5: Run focused tests**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceFs.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/workspace/providers/docker/test-support/FakeLocalDockerClient.ts packages/core/src/workspace/providers/docker/DockerWorkspaceFs.ts packages/core/src/workspace/providers/docker/DockerWorkspaceFs.test.ts
git commit -m "feat(docker): add archive-backed workspace filesystem"
```

### Task 7: Docker exec and live process backend

**Files:**

- Create: `packages/core/src/workspace/providers/docker/DockerProcessBackend.ts`
- Create: `packages/core/src/workspace/providers/docker/DockerWorkspaceExec.ts`
- Test: `packages/core/src/workspace/providers/docker/DockerWorkspaceExec.test.ts`

**Interfaces:**

- Produces `startDockerProcess(client, containerId, spec, context, runner): Promise<DockerProcessBackend>`.
- Produces `DockerWorkspaceExec` implementing `WorkspaceExec` with `exec`, `start`, `readOutput`, `writeInput`, `stop`, `list`, `delete`.
- Produces `DockerWorkspaceSession` implementing `WorkspaceSession` (`rootPath` is canonical workspace root; all four capabilities true).

- [ ] **Step 1: Write failing exec/process tests**

Create `DockerWorkspaceExec.test.ts`:

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProcessManager } from '../../../process/ProcessManager.js';
import { MemoryStorage } from '../../../storage/MemoryStorage.js';
import { DockerShellRunner } from './DockerShellRunner.js';
import { DockerWorkspaceExec } from './DockerWorkspaceExec.js';
import { createLocalDockerClient } from './test-support/FakeLocalDockerClient.js';

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'legion-docker-exec-'));
  const client = createLocalDockerClient(root);
  const pm = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  const shell = { program: '/bin/sh', args: ['-c'] };
  const runner = new DockerShellRunner(client, 'container-1', shell, { BASE: 'base' });
  const exec = new DockerWorkspaceExec(
    client,
    'container-1',
    root,
    '.',
    shell,
    { BASE: 'base' },
    pm,
    'ws-1',
    runner,
  );
  return { root, pm, exec };
}

it('runs direct and shell exec with merged env and string results', async () => {
  const { root, pm, exec } = await setup();
  try {
    const direct = await exec.exec('printf', { args: ['hello'], participantId: 'alice' });
    expect(direct).toMatchObject({ exitCode: 0, stdout: 'hello', stderr: '', timedOut: false });
    const shell = await exec.exec('printf', {
      args: ['$BASE-$ADDED'],
      shell: true,
      env: { ADDED: 'extra' },
      participantId: 'alice',
    });
    expect(shell.stdout).toBe('base-extra');
  } finally {
    await pm.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('starts a long-running process, accepts stdin/EOF, and scopes handles to the workspace', async () => {
  const { root, pm, exec } = await setup();
  try {
    const handle = await exec.start('sh', {
      args: ['-c', 'read line; printf "got:%s" "$line"'],
      participantId: 'alice',
    });
    expect(handle.workspaceId).toBe('ws-1');
    expect((await exec.list!()).map((h) => h.id)).toContain(handle.id);
    await exec.writeInput!(handle.id, 'hello\n', true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await exec.readOutput!(handle.id)).data.toString()).toContain('got:hello');
    expect((await exec.list!()).every((h) => h.workspaceId === 'ws-1')).toBe(true);
  } finally {
    await pm.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('routes TTY combined output, resize, and stop signal escalation', async () => {
  const { root, pm, exec } = await setup();
  try {
    const tty = await exec.start('sh', {
      args: ['-c', 'printf out; printf err >&2; sleep 5'],
      tty: true,
      cols: 80,
      rows: 24,
      participantId: 'alice',
    });
    await pm.resize(tty.id, 100, 40);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const output = (await exec.readOutput!(tty.id)).data.toString();
    expect(output).toContain('out');
    expect(output).toContain('err');
    await exec.stop!(tty.id, { signal: 'SIGTERM', graceMs: 200 });
    expect((await pm.inspect(tty.id))?.status).toBe('killed');
  } finally {
    await pm.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceExec.test.ts`
Expected: FAIL because the modules do not exist.

- [ ] **Step 3: Implement DockerProcessBackend**

Create `DockerProcessBackend.ts` with a helper polling exec inspection and a backend class:

```ts
async function waitForExecStopped(client: DockerClient, execId: string): Promise<DockerExecInfo> {
  for (;;) {
    const info = await client.inspectExec(execId);
    if (!info.running) return info;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function startDockerProcess(
  client: DockerClient,
  containerId: string,
  spec: DockerExecSpec,
  context: ProcessBackendContext,
  runner: DockerShellRunner,
): Promise<ProcessBackend> {
  const { id } = await client.createExec({ ...spec, containerId });
  const session = await client.startExec(id, { tty: spec.tty, stdin: spec.attachStdin });
  const backend = new DockerProcessBackend(client, id, session, spec.tty, context, runner);
  backend.attach();
  await backend.initialisePid();
  return backend;
}
```

Class behavior:

- `pid` is a mutable public number, starts `0`; `initialisePid()` polls `inspectExec` up to 20 times at 50 ms while `info.running && info.pid === 0`, sets `this.pid = info.pid`, and returns. A fast-exiting command may have `pid === 0`.
- `attach()` attaches output listeners immediately: TTY routes `session.stdout` data to `context.output('combined', chunk)`; non-TTY routes `stdout` to `'stdout'` and `stderr` to `'stderr'`. Buffer string chunks to `Buffer`. Attach `error` on each stream to `fail(error)`.
- Track stream `end`; when all streams end, call `finishFromInspect()`: `const info = await waitForExecStopped(client, execId);` then resolve the internal exit promise, and call `context.exited({ exitCode: info.exitCode, signal: this.exitSignal })` exactly once. `fail(error)` marks finished, resolves the exit promise, and calls `context.error(error)`.
- `writeInput(data, eof)`: if `eof` call `session.stdin.end()`; otherwise write `Buffer.from(data)` and resolve on the write callback or reject on callback error.
- `resize(cols, rows)`: `await client.resizeExec(execId, cols, rows)`.
- `stop(opts)`: if already finished return. Set `exitSignal` to requested signal; if `pid > 0`, call `await runner.signal(pid, signal)` best-effort. For `SIGTERM`, wait `Promise.race([exitPromise, delay(graceMs)])`; if still finished is false, set `exitSignal = 'SIGKILL'`, call `runner.signal(pid, 'SIGKILL')` best-effort, and wait up to 2 s for the exit promise. For `SIGKILL`, signal and wait up to 2 s. Ignore helper-exec failures when the process/container is already gone; the exit watcher reports the real result.

`DockerExecSession.close()` is called on finish/error to release streams.

- [ ] **Step 4: Implement DockerWorkspaceExec and session**

Create `DockerWorkspaceExec.ts` with constructor:

```ts
export class DockerWorkspaceExec implements WorkspaceExec {
  constructor(
    private readonly client: DockerClient,
    private readonly containerId: string,
    private readonly workspacePath: string,
    private readonly execRoot: string,
    private readonly shell: { program: string; args: string[] },
    private readonly baseEnv: Record<string, string>,
    private readonly processManager: ProcessManager,
    private readonly workspaceId: string,
    private readonly runner: DockerShellRunner,
  ) {}

  private async cwd(requested?: string): Promise<string> {
    return resolveContainerPath(this.runner, this.workspacePath, requested ?? this.execRoot ?? '.');
  }

  private mergedEnv(opts?: Record<string, string>): Record<string, string> {
    return { ...this.baseEnv, ...opts };
  }
}
```

Resolve `cwd` asynchronously before building the Docker exec spec; build `config.cwd` as the resolved absolute container path. For shell mode build `cmd` as `[this.shell.program, ...this.shell.args, commandLine]`; for direct mode use `[command, ...args]`.

`exec(command, opts)`:

```ts
const cwd = await this.cwd(opts?.cwd);
const args = opts?.args ?? [];
const cmd = opts?.shell
  ? [this.shell.program, ...this.shell.args, [command, ...args].join(' ')]
  : [command, ...args];
const config: SpawnConfig = {
  command,
  args,
  cwd,
  env: opts?.env,
  tty: opts?.tty,
  shell: opts?.shell,
  name: opts?.name,
  cols: opts?.cols,
  rows: opts?.rows,
  workspaceId: this.workspaceId,
};
return this.processManager.executeBackend(
  config,
  opts?.participantId ?? 'system',
  (context) =>
    startDockerProcess(
      this.client,
      this.containerId,
      {
        containerId: this.containerId,
        cmd,
        workingDir: cwd,
        env: formatDockerEnv(this.mergedEnv(opts?.env)),
        tty: opts?.tty ?? false,
        attachStdin: false,
        ...(opts?.tty ? { consoleSize: { cols: opts.cols ?? 80, rows: opts.rows ?? 24 } } : {}),
      },
      context,
      this.runner,
    ),
  { timeoutMs: opts?.timeoutMs },
);
```

`start(command, opts)` uses the same resolved `cwd`/`cmd`/`config`, sets `attachStdin: true`, and calls `this.processManager.startBackend(config, opts?.participantId ?? 'system', starter)`. `readOutput`, `writeInput`, `stop`, and `delete` delegate to `ProcessManager`. `list(filter)` returns `this.processManager.list({ ...filter, workspaceId: this.workspaceId })`.

Add `DockerWorkspaceSession`:

```ts
export class DockerWorkspaceSession implements WorkspaceSession {
  readonly capabilities = { fs: true, exec: true, interactive: true, tty: true };
  readonly fs: DockerWorkspaceFs;
  readonly exec: DockerWorkspaceExec;
  constructor(
    readonly instanceId: string,
    readonly rootPath: string,
    client: DockerClient,
    containerId: string,
    execRoot: string,
    shell: { program: string; args: string[] },
    env: Record<string, string>,
    processManager: ProcessManager,
    runner: DockerShellRunner,
  ) {
    this.fs = new DockerWorkspaceFs(client, containerId, rootPath, runner);
    this.exec = new DockerWorkspaceExec(
      client,
      containerId,
      rootPath,
      execRoot,
      shell,
      env,
      processManager,
      instanceId,
      runner,
    );
  }
}
```

- [ ] **Step 5: Run focused tests**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceExec.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/workspace/providers/docker/DockerProcessBackend.ts packages/core/src/workspace/providers/docker/DockerWorkspaceExec.ts packages/core/src/workspace/providers/docker/DockerWorkspaceExec.test.ts
git commit -m "feat(docker): add exec and live process backend"
```

### Task 8: Docker provider state, error mapping, and create plan

**Files:**

- Create: `packages/core/src/workspace/providers/docker/DockerErrors.ts`
- Create: `packages/core/src/workspace/providers/docker/DockerProviderState.ts`
- Create: `packages/core/src/workspace/providers/docker/DockerCreatePlan.ts`
- Test: `packages/core/src/workspace/providers/docker/DockerCreatePlan.test.ts`
- Test: `packages/core/src/workspace/providers/docker/DockerErrors.test.ts`

**Interfaces:**

- Produces `mapDockerError(error, socketPath)` preserving workspace errors, mapping connection failures to `WorkspaceProviderUnavailableError`, and wrapping other daemon errors in `WorkspaceCapabilityError`.
- Produces `DockerProviderState` and `parseDockerProviderState(raw)`. In addition to the design fields, state carries runtime config needed after restart: `root`, `shell`, `env`, `setup`, `setupTimeoutMs`.
- Produces `buildDockerCreatePlan(resolved, { providerName, definitionId, providerKey })` returning `{ containerName, container, volumes, managedVolumes }`.

- [ ] **Step 1: Write failing create-plan and error-mapping tests**

Create `DockerCreatePlan.test.ts`:

```ts
import type { WorkspaceDefinition } from '@legion-collective/types';
import { resolveDockerDefinition } from './DockerDefinitionConfig.js';
import { buildDockerCreatePlan } from './DockerCreatePlan.js';

const def = (
  config: Record<string, unknown>,
  spec: Record<string, unknown> = {},
): WorkspaceDefinition =>
  ({
    id: 'dev',
    name: 'Dev',
    lifecycle: 'ephemeral',
    spec,
    providers: { docker: { config } },
    defaultProvider: 'docker',
  }) as WorkspaceDefinition;

function plan(config: Record<string, unknown>, spec: Record<string, unknown> = { image: 'img:1' }) {
  const resolved = resolveDockerDefinition(def(config, spec), 'docker');
  return buildDockerCreatePlan(resolved, {
    providerName: 'docker',
    definitionId: 'dev',
    providerKey: 'key1',
  });
}

it('builds safe defaults, managed workspace volume, labels, and keep-alive command', () => {
  const result = plan({});
  expect(result.containerName).toBe('legion-ws-key1');
  expect(result.container).toMatchObject({
    name: 'legion-ws-key1',
    image: 'img:1',
    workingDir: '/workspace',
    entrypoint: [],
    labels: {
      'legion.workspace.managed': 'true',
      'legion.workspace.provider': 'docker',
      'legion.workspace.definition': 'dev',
      'legion.workspace.instance-key': 'key1',
    },
    hostConfig: {
      AutoRemove: false,
      RestartPolicy: { Name: 'no' },
      Privileged: false,
      NetworkMode: 'none',
      PublishAllPorts: false,
      Mounts: [
        { Type: 'volume', Source: 'legion-ws-key1-0', Target: '/workspace', ReadOnly: false },
      ],
    },
  });
  expect(result.container.command).toEqual([
    '/bin/sh',
    '-c',
    "trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done",
  ]);
  expect(result.managedVolumes).toEqual(['legion-ws-key1-0']);
  expect(result.volumes).toEqual([{ kind: 'managed', name: 'legion-ws-key1-0', mountIndex: 0 }]);
});

it('keeps explicit volumes and bind mounts, and only managed volumes are deletable', () => {
  const result = plan({
    mounts: [
      { type: 'bind', source: '/srv/data', target: '/data', readOnly: true },
      { type: 'volume', name: 'shared-cache', target: '/cache' },
      { type: 'volume', target: '/tmp/work' },
    ],
  });
  expect(result.container.hostConfig.Mounts).toEqual([
    { Type: 'bind', Source: '/srv/data', Target: '/data', ReadOnly: true },
    { Type: 'volume', Source: 'shared-cache', Target: '/cache', ReadOnly: false },
    { Type: 'volume', Source: 'legion-ws-key1-2', Target: '/tmp/work', ReadOnly: false },
  ]);
  expect(result.managedVolumes).toEqual(['legion-ws-key1-2']);
  expect(result.volumes).toEqual([
    { kind: 'explicit', name: 'shared-cache', mountIndex: 1 },
    { kind: 'managed', name: 'legion-ws-key1-2', mountIndex: 2 },
  ]);
});

it('applies hostConfig first, then explicit structured fields, and always owns mounts/network keys', () => {
  const result = plan({
    privileged: false,
    hostConfig: { Privileged: true, NanoCpus: 9, Tmpfs: { '/tmp': 'size=1m' } },
  });
  expect(result.container.hostConfig).toMatchObject({
    Privileged: false,
    NanoCpus: 9,
    Tmpfs: { '/tmp': 'size=1m' },
  });
  const resource = plan(
    { hostConfig: { NanoCpus: 9 } },
    { image: 'img:1', resources: { cpu: 2, memoryMb: 64 } },
  );
  expect(resource.container.hostConfig).toMatchObject({
    NanoCpus: 2_000_000_000,
    Memory: 64 * 1024 * 1024,
  });
});

it('applies standard entrypoint/command override semantics when either is supplied', () => {
  const commandOnly = plan({ command: ['sleep', '60'] });
  expect(commandOnly.container.command).toEqual(['sleep', '60']);
  expect('entrypoint' in commandOnly.container).toBe(false);
  const entrypointOnly = plan({ entrypoint: ['/init'] });
  expect(entrypointOnly.container.entrypoint).toEqual(['/init']);
  expect('command' in entrypointOnly.container).toBe(false);
});

it('wires bridge/custom networking, exposed ports, and endpoint settings', () => {
  const bridge = plan({
    network: {
      mode: 'bridge',
      hostname: 'dev',
      macAddress: '02:42:00:00:00:01',
      ports: [
        { containerPort: 80, hostIp: '127.0.0.1', hostPort: 8080 },
        { containerPort: 53, protocol: 'udp' },
      ],
    },
  });
  expect(bridge.container).toMatchObject({
    hostname: 'dev',
    macAddress: '02:42:00:00:00:01',
    exposedPorts: ['80/tcp', '53/udp'],
  });
  expect(bridge.container.hostConfig).toMatchObject({
    NetworkMode: 'bridge',
    PortBindings: {
      '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }],
      '53/udp': [{ HostPort: '' }],
    },
  });

  const custom = plan({
    network: {
      mode: 'custom',
      networks: [
        { name: 'front', aliases: ['api'], ipv4Address: '172.20.0.5' },
        { name: 'back', macAddress: '02:42:00:00:00:02' },
      ],
    },
  });
  expect(custom.container.hostConfig.NetworkMode).toBe('front');
  expect(custom.container.networkingConfig).toEqual({
    EndpointsConfig: {
      front: {
        Aliases: ['api'],
        IPAMConfig: { IPv4Address: '172.20.0.5' },
      },
      back: { MacAddress: '02:42:00:00:00:02' },
    },
  });
});
```

Create `DockerErrors.test.ts`:

```ts
import {
  WorkspaceCapabilityError,
  WorkspaceProviderUnavailableError,
  WorkspaceValidationError,
} from '../../errors.js';
import { mapDockerError } from './DockerErrors.js';

it('preserves workspace errors and maps daemon connection/runtime failures', () => {
  const validation = new WorkspaceValidationError('bad');
  expect(mapDockerError(validation, '/sock')).toBe(validation);
  const connection = Object.assign(new Error('connect ENOENT /sock'), { code: 'ENOENT' });
  expect(mapDockerError(connection, '/sock')).toBeInstanceOf(WorkspaceProviderUnavailableError);
  expect(mapDockerError(new Error('pull failed'), '/sock')).toBeInstanceOf(
    WorkspaceCapabilityError,
  );
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerCreatePlan.test.ts packages/core/src/workspace/providers/docker/DockerErrors.test.ts`
Expected: FAIL because the modules do not exist.

- [ ] **Step 3: Implement error mapping and provider state**

Create `DockerErrors.ts`:

```ts
import {
  WorkspaceCapabilityError,
  WorkspaceConflictError,
  WorkspaceProviderReconcileError,
  WorkspaceProviderUnavailableError,
  WorkspaceValidationError,
} from '../../errors.js';

const UNAVAILABLE_CODES = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'EACCES',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTSOCK',
]);

export function mapDockerError(error: unknown, socketPath: string): Error {
  if (
    error instanceof WorkspaceValidationError ||
    error instanceof WorkspaceCapabilityError ||
    error instanceof WorkspaceConflictError ||
    error instanceof WorkspaceProviderUnavailableError ||
    error instanceof WorkspaceProviderReconcileError
  ) {
    return error;
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && UNAVAILABLE_CODES.has(code)) {
    return new WorkspaceProviderUnavailableError(
      `Docker daemon unavailable at ${socketPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return new WorkspaceCapabilityError(`Docker error: ${message}`);
}
```

Create `DockerProviderState.ts`:

```ts
import { WorkspaceCapabilityError } from '../../errors.js';

export interface DockerProviderState {
  providerKey: string;
  containerId: string;
  containerName: string;
  workspacePath: string;
  managedVolumes: string[];
  setupComplete: boolean;
  root: string;
  shell: { program: string; args: string[] };
  env: Record<string, string>;
  setup: string[];
  setupTimeoutMs: number;
}

function invalid(field: string): never {
  throw new WorkspaceCapabilityError(`Invalid Docker provider state: ${field}`);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value) invalid(field);
  return value;
}

function requiredStrings(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) invalid(field);
  return [...value] as string[];
}

export function parseDockerProviderState(
  raw: Record<string, unknown> | undefined,
): DockerProviderState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('object');
  const source = raw as Record<string, unknown>;
  const shell = source.shell;
  if (!shell || typeof shell !== 'object' || Array.isArray(shell)) invalid('shell');
  const env = source.env;
  if (
    !env ||
    typeof env !== 'object' ||
    Array.isArray(env) ||
    Object.values(env).some((value) => typeof value !== 'string')
  ) {
    invalid('env');
  }
  if (
    typeof source.setupTimeoutMs !== 'number' ||
    !Number.isInteger(source.setupTimeoutMs) ||
    source.setupTimeoutMs <= 0
  ) {
    invalid('setupTimeoutMs');
  }
  const shellRecord = shell as Record<string, unknown>;
  if (typeof shellRecord.program !== 'string' || !shellRecord.program) invalid('shell.program');
  const args = requiredStrings(shellRecord.args, 'shell.args');
  return {
    providerKey: requiredString(source.providerKey, 'providerKey'),
    containerId: requiredString(source.containerId, 'containerId'),
    containerName: requiredString(source.containerName, 'containerName'),
    workspacePath: requiredString(source.workspacePath, 'workspacePath'),
    managedVolumes: requiredStrings(source.managedVolumes, 'managedVolumes'),
    setupComplete:
      typeof source.setupComplete === 'boolean' ? source.setupComplete : invalid('setupComplete'),
    root: typeof source.root === 'string' ? source.root : invalid('root'),
    shell: { program: shellRecord.program, args },
    env: env as Record<string, string>,
    setup: requiredStrings(source.setup, 'setup'),
    setupTimeoutMs: source.setupTimeoutMs,
  };
}
```

`parseDockerProviderState` rejects non-object state, missing/empty required strings, non-string arrays, non-string env values, invalid shell program/args, non-boolean `setupComplete`, non-string `root`, and non-positive/non-integer `setupTimeoutMs` with `new WorkspaceCapabilityError("Invalid Docker provider state: <field> ...")`.

- [ ] **Step 4: Implement DockerCreatePlan**

Create `DockerCreatePlan.ts`:

```ts
const KEEP_ALIVE = "trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done";

export interface DockerVolumeRequest {
  kind: 'managed' | 'explicit';
  name: string;
  mountIndex: number;
}

export interface DockerCreatePlan {
  containerName: string;
  container: DockerContainerSpec;
  volumes: DockerVolumeRequest[];
  managedVolumes: string[];
}

export function buildDockerCreatePlan(
  resolved: ResolvedDockerDefinition,
  context: { providerName: string; definitionId: string; providerKey: string },
): DockerCreatePlan {
  const containerName = `legion-ws-${context.providerKey}`;
  const volumes: DockerVolumeRequest[] = [];
  const managedVolumes: string[] = [];
  const mounts = resolved.mounts.map((mount, index) => {
    if (mount.type === 'bind') {
      return {
        Type: 'bind',
        Source: mount.source!,
        Target: mount.target,
        ReadOnly: mount.readOnly,
      };
    }
    const name = mount.name ?? `legion-ws-${context.providerKey}-${index}`;
    const managed = mount.name === undefined;
    volumes.push({ kind: managed ? 'managed' : 'explicit', name, mountIndex: index });
    if (managed) managedVolumes.push(name);
    return { Type: 'volume', Source: name, Target: mount.target, ReadOnly: mount.readOnly };
  });

  const hostConfig: Record<string, unknown> = {
    AutoRemove: false,
    RestartPolicy: { Name: 'no' },
    Privileged: false,
    ...resolved.hostConfig,
  };
  const setIfDefined = (key: string, value: unknown) => {
    if (value !== undefined) hostConfig[key] = value;
  };
  setIfDefined('Privileged', resolved.privileged);
  setIfDefined('CapAdd', resolved.capAdd);
  setIfDefined('CapDrop', resolved.capDrop);
  setIfDefined('SecurityOpt', resolved.securityOpt);
  setIfDefined(
    'Devices',
    resolved.devices?.map((device) => ({
      PathOnHost: device.source,
      PathInContainer: device.target,
      CgroupPermissions: device.permissions,
    })),
  );
  setIfDefined('ReadonlyRootfs', resolved.readOnlyRootfs);
  setIfDefined('PidMode', resolved.pidMode);
  setIfDefined('IpcMode', resolved.ipcMode);
  setIfDefined('UtsMode', resolved.utsMode);
  setIfDefined('UsernsMode', resolved.usernsMode);
  setIfDefined('ShmSize', resolved.shmSize);
  setIfDefined('Runtime', resolved.runtime);
  setIfDefined('Init', resolved.init);
  setIfDefined('NanoCpus', resolved.resources.nanoCpus);
  setIfDefined('Memory', resolved.resources.memoryBytes);

  const network = resolved.network;
  const exposed = new Set<string>();
  if ((network.mode === 'bridge' || network.mode === 'custom') && network.ports.length > 0) {
    hostConfig.PortBindings = {};
    const bindings = hostConfig.PortBindings as Record<string, Array<Record<string, string>>>;
    for (const port of network.ports) {
      const key = `${port.containerPort}/${port.protocol}`;
      exposed.add(key);
      const entry: Record<string, string> = {
        HostPort: port.hostPort === undefined ? '' : String(port.hostPort),
      };
      if (port.hostIp) entry.HostIp = port.hostIp;
      (bindings[key] ??= []).push(entry);
    }
  }
  hostConfig.NetworkMode = network.mode === 'custom' ? network.networks[0]!.name : network.mode;
  hostConfig.PublishAllPorts = network.publishAllPorts;
  setIfDefined('Dns', network.dns);
  setIfDefined('DnsSearch', network.dnsSearch);
  setIfDefined('DnsOptions', network.dnsOptions);
  setIfDefined('ExtraHosts', network.extraHosts);
  hostConfig.Mounts = mounts;

  let networkingConfig: DockerContainerSpec['networkingConfig'];
  if (network.mode === 'custom') {
    const EndpointsConfig: Record<string, DockerEndpointConfig> = {};
    for (const attachment of network.networks) {
      EndpointsConfig[attachment.name] = {
        ...(attachment.aliases ? { Aliases: attachment.aliases } : {}),
        ...(attachment.ipv4Address || attachment.ipv6Address || attachment.linkLocalIps
          ? {
              IPAMConfig: {
                ...(attachment.ipv4Address ? { IPv4Address: attachment.ipv4Address } : {}),
                ...(attachment.ipv6Address ? { IPv6Address: attachment.ipv6Address } : {}),
                ...(attachment.linkLocalIps ? { LinkLocalIPs: attachment.linkLocalIps } : {}),
              },
            }
          : {}),
        ...(attachment.macAddress ? { MacAddress: attachment.macAddress } : {}),
        ...(attachment.links ? { Links: attachment.links } : {}),
        ...(attachment.driverOpts ? { DriverOpts: attachment.driverOpts } : {}),
      };
    }
    networkingConfig = { EndpointsConfig };
  }

  const keepAlive = resolved.entrypoint === undefined && resolved.command === undefined;
  const entrypoint = keepAlive ? [] : resolved.entrypoint;
  const command = keepAlive
    ? [resolved.shell.program, ...resolved.shell.args, KEEP_ALIVE]
    : resolved.command;
  const labels = {
    ...resolved.labels,
    'legion.workspace.managed': 'true',
    'legion.workspace.provider': context.providerName,
    'legion.workspace.definition': context.definitionId,
    'legion.workspace.instance-key': context.providerKey,
  };
  const container: DockerContainerSpec = {
    name: containerName,
    image: resolved.image,
    ...(resolved.user ? { user: resolved.user } : {}),
    workingDir: resolved.workspacePath,
    env: Object.entries(resolved.env).map(([key, value]) => `${key}=${value}`),
    labels,
    ...(entrypoint !== undefined ? { entrypoint } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(network.hostname ? { hostname: network.hostname } : {}),
    ...(network.domainname ? { domainname: network.domainname } : {}),
    ...(network.mode === 'bridge' && network.macAddress ? { macAddress: network.macAddress } : {}),
    ...(resolved.stopSignal ? { stopSignal: resolved.stopSignal } : {}),
    ...(resolved.stopTimeout !== undefined ? { stopTimeout: resolved.stopTimeout } : {}),
    ...(exposed.size > 0 ? { exposedPorts: [...exposed] } : {}),
    hostConfig,
    ...(networkingConfig ? { networkingConfig } : {}),
  };
  return { containerName, container, volumes, managedVolumes };
}
```

`DockerContainerSpec`/`DockerEndpointConfig` come from Task 4; `ResolvedDockerDefinition` from Task 3.

- [ ] **Step 5: Run focused tests**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerCreatePlan.test.ts packages/core/src/workspace/providers/docker/DockerErrors.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/workspace/providers/docker/DockerErrors.ts packages/core/src/workspace/providers/docker/DockerProviderState.ts packages/core/src/workspace/providers/docker/DockerCreatePlan.ts packages/core/src/workspace/providers/docker/DockerCreatePlan.test.ts packages/core/src/workspace/providers/docker/DockerErrors.test.ts
git commit -m "feat(docker): add provider state and container create plan"
```

### Task 9: Docker workspace provider lifecycle

**Files:**

- Create: `packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.ts`
- Test: `packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.test.ts`

**Interfaces:**

- Produces `DockerWorkspaceProviderOptions { socketPath: string; allowedMountRoots: string[] }`.
- Produces `DockerWorkspaceProvider(name, options, { processManager, clientFactory })` implementing `WorkspaceProvider` with provider capabilities `{ static: false, create/destroy/start/stop/fs/exec/processes/interactive/tty: true }`.
- Provider state includes `providerKey`, `containerId`, `containerName`, `workspacePath`, `managedVolumes`, `setupComplete`, `root`, `shell`, `env`, `setup`, `setupTimeoutMs`.
- `start` returns `{ providerState }` after setup completion; `open` throws `WorkspaceProviderReconcileError` for container state/ownership problems and `WorkspaceProviderUnavailableError` for daemon connection failures.

- [ ] **Step 1: Write failing lifecycle tests**

Create `DockerWorkspaceProvider.test.ts` with an in-memory lifecycle fake (no real daemon):

```ts
import { PassThrough, Readable } from 'node:stream';
import { vi } from 'vitest';
import type { ProcessManager } from '../../../process/ProcessManager.js';
import type { WorkspaceDefinition, WorkspaceInstance } from '@legion-collective/types';
import type {
  DockerClient,
  DockerContainerInfo,
  DockerContainerSpec,
  DockerExecInfo,
  DockerExecSpec,
} from './DockerClient.js';
import { WorkspaceProviderReconcileError } from '../../errors.js';
import { DockerWorkspaceProvider } from './DockerWorkspaceProvider.js';

type ExecOutcome = { exitCode: number | null; stdout?: string; stderr?: string };

function fakeDocker() {
  const containers = new Map<string, DockerContainerInfo>();
  const volumes = new Set<string>();
  const images = new Set<string>();
  const execs = new Map<string, { spec: DockerExecSpec; outcome: ExecOutcome }>();
  const events: string[] = [];
  let seq = 0;
  let execOutcome = (_spec: DockerExecSpec): ExecOutcome => ({ exitCode: 0 });
  const client: DockerClient = {
    ping: vi.fn(async () => undefined),
    inspectImage: vi.fn(async (image) => {
      events.push(`inspect-image:${image}`);
      return images.has(image) ? { id: image } : null;
    }),
    pullImage: vi.fn(async (image) => {
      events.push(`pull:${image}`);
      images.add(image);
    }),
    createContainer: vi.fn(async (spec: DockerContainerSpec) => {
      events.push(`create-container:${spec.name}`);
      const id = `c${++seq}`;
      containers.set(id, {
        id,
        name: spec.name,
        running: false,
        status: 'created',
        labels: spec.labels,
      });
      return { id };
    }),
    inspectContainer: vi.fn(async (id) => containers.get(id) ?? null),
    startContainer: vi.fn(async (id) => {
      const current = containers.get(id)!;
      containers.set(id, { ...current, running: true, status: 'running' });
    }),
    stopContainer: vi.fn(async (id) => {
      const current = containers.get(id);
      if (current) containers.set(id, { ...current, running: false, status: 'exited' });
    }),
    removeContainer: vi.fn(async (id) => {
      containers.delete(id);
    }),
    createVolume: vi.fn(async (name) => {
      events.push(`create-volume:${name}`);
      volumes.add(name);
    }),
    inspectVolume: vi.fn(async (name) => (volumes.has(name) ? { name } : null)),
    removeVolume: vi.fn(async (name) => {
      events.push(`remove-volume:${name}`);
      volumes.delete(name);
    }),
    createExec: vi.fn(async (spec) => {
      const id = `e${++seq}`;
      execs.set(id, { spec, outcome: execOutcome(spec) });
      return { id };
    }),
    startExec: vi.fn(async (id) => {
      const record = execs.get(id)!;
      const script = record.spec.cmd.at(-1) ?? '';
      let outcome = record.outcome;
      if (script.includes('pwd -P')) {
        const quoted = script.match(/'([^']+)'/);
        outcome = {
          exitCode: 0,
          stdout: `${quoted?.[1] ?? record.spec.workingDir ?? '/workspace'}\n`,
        };
      } else if (script.includes('legion-probe-ok')) {
        outcome = { exitCode: 0, stdout: 'legion-probe-ok' };
      }
      return {
        stdin: new PassThrough(),
        stdout: Readable.from(outcome.stdout ? [Buffer.from(outcome.stdout)] : []),
        stderr: Readable.from(outcome.stderr ? [Buffer.from(outcome.stderr)] : []),
        close: () => undefined,
      };
    }),
    inspectExec: vi.fn(async (id): Promise<DockerExecInfo> => ({
      id,
      running: false,
      exitCode: execs.get(id)!.outcome.exitCode,
      pid: 10,
    })),
    resizeExec: vi.fn(async () => undefined),
    getArchive: vi.fn(async () => Buffer.alloc(0)),
    putArchive: vi.fn(async () => undefined),
    headArchive: vi.fn(async () => null),
  };
  return {
    client,
    containers,
    volumes,
    images,
    execs,
    events,
    setExecOutcome: (fn: (spec: DockerExecSpec) => ExecOutcome) => {
      execOutcome = fn;
    },
  };
}

function provider(fake = fakeDocker(), processManager = {} as ProcessManager) {
  return {
    fake,
    provider: new DockerWorkspaceProvider(
      'docker',
      { socketPath: '/tmp/docker.sock', allowedMountRoots: [] },
      { processManager, clientFactory: () => fake.client },
    ),
  };
}

const definition = (config: Record<string, unknown> = {}): WorkspaceDefinition => ({
  id: 'dev',
  name: 'Dev',
  lifecycle: 'ephemeral',
  spec: { image: 'img:1' },
  providers: { docker: { config } },
  defaultProvider: 'docker',
});

const instance = (providerState: Record<string, unknown>): WorkspaceInstance => ({
  id: 'ws-1',
  definitionId: 'dev',
  provider: 'docker',
  state: 'stopped',
  creatorId: 'alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  providerState,
});

it('creates stopped instance state in validate -> pull -> volume -> container order', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(definition(), { creatorId: 'alice' });
  expect(ref.state).toBe('stopped');
  expect(ref.providerState).toMatchObject({
    containerName: 'legion-ws-',
    workspacePath: '/workspace',
    managedVolumes: [expect.stringContaining('legion-ws-')],
    setupComplete: false,
    root: '',
    shell: { program: '/bin/sh', args: ['-c'] },
    env: {},
    setup: [],
    setupTimeoutMs: 600000,
  });
  expect(fake.events).toEqual([
    'inspect-image:img:1',
    'pull:img:1',
    expect.stringContaining('create-volume:legion-ws-'),
    expect.stringContaining('create-container:legion-ws-'),
  ]);
  expect(fake.volumes.size).toBe(1);
  expect(fake.containers.size).toBe(1);
});

it('rolls back managed volumes when container creation fails', async () => {
  const { fake, provider: docker } = provider();
  vi.mocked(fake.client.createContainer).mockRejectedValueOnce(new Error('create failed'));
  await expect(docker.create(definition(), { creatorId: 'alice' })).rejects.toThrow(
    'create failed',
  );
  expect(fake.volumes.size).toBe(0);
  expect(fake.events.some((event) => event.startsWith('remove-volume:legion-ws-'))).toBe(true);
});

it('runs setup once and returns updated providerState; repeat start skips setup', async () => {
  const { fake, provider: docker } = provider();
  fake.setExecOutcome((spec) => {
    const script = spec.cmd.at(-1) ?? '';
    return { exitCode: 0, stdout: script.includes('legion-probe-ok') ? 'legion-probe-ok' : '' };
  });
  const ref = await docker.create(definition({ mounts: [] }), { creatorId: 'alice' });
  const ws = instance(ref.providerState!);
  const first = await docker.start!(ws);
  expect(first).toMatchObject({ providerState: { setupComplete: true } });
  expect(fake.events.filter((event) => event.startsWith('create-container:'))).toHaveLength(1);
  const startsBefore = vi.mocked(fake.client.startContainer).mock.calls.length;
  const execsBefore = vi.mocked(fake.client.createExec).mock.calls.length;
  await docker.start!({ ...ws, providerState: (first as any).providerState });
  expect(vi.mocked(fake.client.startContainer).mock.calls.length).toBe(startsBefore);
  expect(vi.mocked(fake.client.createExec).mock.calls.length).toBe(execsBefore);
});

it('fails start clearly for missing containers and never recreates one', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(definition(), { creatorId: 'alice' });
  fake.containers.clear();
  await expect(docker.start!(instance(ref.providerState!))).rejects.toThrow('missing');
  expect(fake.containers.size).toBe(0);
  expect(vi.mocked(fake.client.createContainer)).toHaveBeenCalledTimes(1);
});

it('reconciles running, stopped, missing, unsupported, and unavailable containers', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(definition(), { creatorId: 'alice' });
  const ws = instance(ref.providerState!);
  const [id] = [...fake.containers.keys()];
  await expect(docker.open(ws)).rejects.toMatchObject({
    code: 'workspace_provider_state',
    state: 'stopped',
    message: '',
  });
  fake.containers.set(id!, { ...fake.containers.get(id)!, running: true, status: 'running' });
  await expect(docker.open(ws)).resolves.toMatchObject({ rootPath: '/workspace' });
  fake.containers.set(id!, { ...fake.containers.get(id)!, running: false, status: 'exited' });
  await expect(docker.open(ws)).rejects.toMatchObject({
    code: 'workspace_provider_state',
    state: 'stopped',
    message: '',
  });
  fake.containers.set(id!, { ...fake.containers.get(id)!, running: false, status: 'paused' });
  await expect(docker.open(ws)).rejects.toMatchObject({
    code: 'workspace_provider_state',
    state: 'error',
  });
  fake.containers.clear();
  await expect(docker.open(ws)).rejects.toMatchObject({
    state: 'stopped',
    message: expect.stringContaining('missing'),
  });
  vi.mocked(fake.client.inspectContainer).mockRejectedValueOnce(
    Object.assign(new Error('down'), { code: 'ENOENT' }),
  );
  await expect(docker.open(ws)).rejects.toMatchObject({
    code: 'workspace_provider_unavailable',
  });
});

it('destroy is idempotent and removes only managed volumes', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(
    definition({
      mounts: [
        { type: 'volume', name: 'shared-explicit', target: '/shared' },
        { type: 'volume', target: '/cache' },
      ],
    }),
    { creatorId: 'alice' },
  );
  const state = ref.providerState as any;
  expect(state.managedVolumes).toHaveLength(1);
  expect(fake.volumes.has('shared-explicit')).toBe(true);
  fake.containers.clear();
  await docker.destroy!(instance(ref.providerState!));
  expect(fake.volumes.has('shared-explicit')).toBe(true);
  expect(fake.volumes.has(state.managedVolumes[0])).toBe(false);
  await expect(docker.destroy!(instance(ref.providerState!))).resolves.toBeUndefined();
});
```

The fake `startExec` above returns the quoted workspace path for `pwd -P` scripts and `legion-probe-ok` for probe scripts, so `open` can reconcile a running container without a real daemon. `open` on `created`/`exited`/`stopped` containers rejects with `WorkspaceProviderReconcileError` state `stopped`; unsupported states reject with state `error`; missing containers reject with state `stopped` and a message.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.test.ts`
Expected: FAIL because `DockerWorkspaceProvider` does not exist.

- [ ] **Step 3: Implement provider lifecycle**

Create `DockerWorkspaceProvider.ts`:

```ts
export interface DockerWorkspaceProviderOptions {
  socketPath: string;
  allowedMountRoots: string[];
}

const capabilities: WorkspaceProviderCapabilities = {
  static: false,
  create: true,
  destroy: true,
  start: true,
  stop: true,
  fs: true,
  exec: true,
  processes: true,
  interactive: true,
  tty: true,
};

export class DockerWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'docker';
  readonly capabilities = capabilities;
  private client?: DockerClient;
  private readonly cleanedContainers = new Set<string>();

  constructor(
    readonly name: string,
    private readonly options: DockerWorkspaceProviderOptions,
    private readonly deps: { processManager: ProcessManager; clientFactory: () => DockerClient },
  ) {}

  private getClient(): DockerClient {
    return (this.client ??= this.deps.clientFactory());
  }

  private async withDocker<T>(operation: (client: DockerClient) => Promise<T>): Promise<T> {
    const client = this.getClient();
    try {
      return await operation(client);
    } catch (error) {
      throw mapDockerError(error, this.options.socketPath);
    }
  }

  validateDefinition(definition: WorkspaceDefinition, providerName: string): void {
    validateDockerDefinition(definition, providerName);
  }
  // create/start/stop/destroy/open below
}
```

`create`:

- Resolve config via `resolveDockerDefinition(definition, this.name)`; for every bind mount call `await assertBindAllowed(mount.source!, this.options.allowedMountRoots)` before daemon work.
- Generate `providerKey = randomBytes(12).toString('hex')`; build plan with `buildDockerCreatePlan`.
- `ensureImage`: `inspectImage`; if `never` and absent throw `WorkspaceCapabilityError("Docker image '<image>' is not present and pullPolicy is 'never'")`; if `always` or (`missing` and absent) call `pullImage`. Errors are wrapped by `withDocker`.
- For each `plan.volumes`: managed -> `createVolume(name, {'legion.workspace.managed':'true','legion.workspace.provider':this.name,'legion.workspace.instance-key':providerKey})` and track in `createdManaged`; explicit -> `inspectVolume`, if absent `createVolume(name)` without labels and do not track for destroy.
- `createContainer(plan.container)` then build and return `{ providerState: {...}, state: 'stopped' }` with state fields.
- On failure in volume/container creation, remove each `createdManaged` with `removeVolume` best-effort (log cleanup failures), then throw `mapDockerError(error, socketPath)` (preserve workspace errors).

`start`:

- `parseDockerProviderState(instance.providerState)` (errors become `WorkspaceCapabilityError`).
- Inside `withDocker`: inspect container; null -> `WorkspaceCapabilityError("Container '<id>' is missing; destroy and recreate the workspace instance")`; ownership mismatch -> capability error refusing adoption.
- If not running call `startContainer`, inspect again; if still not running or null throw `WorkspaceCapabilityError('Container exited before setup/probing; keep the configured command/entrypoint running')`.
- Build `DockerShellRunner(client, state.containerId, state.shell, state.env)`. Check `test -d '<workspacePath>'` with cwd `/`; if non-zero throw capability error. Wrap runner errors while container not running into the same "exited before setup/probing" message by inspecting container in the catch.
- If `!state.setupComplete`:
  - probe via one shell script: for commands `mkdir mv rm readlink sleep`, `command -v` and report `missing:...` with exit 127; success prints `legion-probe-ok`. If run throws (shell missing/unexecutable) or exit/output wrong, throw `WorkspaceCapabilityError` naming shell program/args and missing utility detail.
  - for each setup command index run with `{cwd: workspacePath, env: state.env, timeoutMs: state.setupTimeoutMs}`. On timeout or non-zero call `stopContainer` with inspected stop timeout/signal best-effort, then throw capability error including command index and stderr/exit; do not mark setup complete.
  - return `{ providerState: { ...state, setupComplete: true } }`.
- If already complete return `{ providerState: { ...state } }` without running setup/probe/start when already running.

`stop`:

- Parse state, inside `withDocker` inspect, missing/ownership errors, if not running return; call `stopContainer` with `{ timeoutSeconds: info.stopTimeout, signal: info.stopSignal }` only when defined.

`destroy`:

- Parse state, inside `withDocker` force-remove container (client treats 404 as success), then remove every name in `state.managedVolumes`; attempt all, collect failures, throw first failure after loop (client treats missing volume as success). Never remove explicit volumes/binds.

`open`:

- Parse state; if parse fails throw `WorkspaceProviderReconcileError('error', 'Invalid Docker provider state: ...')`.
- Inside `withDocker` inspect container:
  - null -> `WorkspaceProviderReconcileError('stopped', "Container '<id>' is missing")`.
  - ownership mismatch -> reconcile `'error'` with descriptive message.
  - not running: status in `created|exited|stopped` -> reconcile `'stopped'` with empty message; otherwise (`paused|restarting|dead|removing` etc.) -> reconcile `'error'` naming status.
  - connection errors bubble through `withDocker` as `WorkspaceProviderUnavailableError`.
- Build runner, canonical root via `resolveWorkspaceRoot(runner, state.workspacePath)`, call `cleanupAbandoned(instance.id, state.containerId, runner)` once per provider instance/container, and return `new DockerWorkspaceSession(instance.id, root, client, state.containerId, state.root, state.shell, state.env, this.deps.processManager, runner)`.
- `cleanupAbandoned` lists `processManager.list({workspaceId, status:'abandoned', limit:1000})`; best-effort `runner.signal(pid,'SIGKILL')` for `pid > 0`; ignore list/signal errors; mark container id cleaned even on failure.

Ownership check: labels must have `legion.workspace.instance-key === state.providerKey` and `legion.workspace.provider === this.name`.

- [ ] **Step 4: Run focused tests**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.test.ts`
Expected: PASS. If the fake `open` success path needs a real workspace root probe, make its `createExec`/`startExec` return `pwd -P` stdout equal to the state `workspacePath` (the fake currently returns empty output; update `startExec` to return `spec.workingDir` for `pwd -P` scripts and `'ok'` for probe scripts).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.ts packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.test.ts
git commit -m "feat(docker): implement workspace provider lifecycle"
```

### Task 10: Provider option parsing and registry registration

**Files:**

- Create: `packages/core/src/workspace/providers/docker/DockerProviderOptions.ts`
- Modify: `packages/core/src/workspace/createWorkspaceRegistry.ts`
- Modify: `packages/core/src/workspace/index.ts` (export Docker provider/types as needed)
- Test: `packages/core/src/workspace/providers/docker/DockerProviderOptions.test.ts`
- Test: `packages/core/src/workspace/createWorkspaceRegistry.test.ts` (append tests)

**Interfaces:**

- Produces `resolveDockerProviderOptions(raw: unknown, env?: NodeJS.ProcessEnv): DockerWorkspaceProviderOptions`.
- `createWorkspaceRegistry` registers `kind: "docker"` config entries with `DockerWorkspaceProvider` and a lazy `DockerodeDockerClient` factory; invalid options throw a diagnostic error naming the provider.
- Preserves reserved names only for `local` and `memory`; `docker` is allowed and multiple Docker providers may have different names.

- [ ] **Step 1: Write failing option/registration tests**

Create `DockerProviderOptions.test.ts`:

```ts
import { resolveDockerProviderOptions } from './DockerProviderOptions.js';

it('resolves socketPath from options, then unix DOCKER_HOST, then the Docker default', () => {
  expect(resolveDockerProviderOptions({}, {})).toEqual({
    socketPath: '/var/run/docker.sock',
    allowedMountRoots: [],
  });
  expect(
    resolveDockerProviderOptions({}, { DOCKER_HOST: 'unix:///run/user/1000/docker.sock' }),
  ).toEqual({
    socketPath: '/run/user/1000/docker.sock',
    allowedMountRoots: [],
  });
  expect(
    resolveDockerProviderOptions(
      { socketPath: '/run/docker.sock' },
      { DOCKER_HOST: 'unix:///ignored.sock' },
    ),
  ).toEqual({
    socketPath: '/run/docker.sock',
    allowedMountRoots: [],
  });
});

it('rejects non-absolute socket paths, remote schemes, and relative mount roots', () => {
  expect(() => resolveDockerProviderOptions({ socketPath: 'docker.sock' }, {})).toThrow(
    'socketPath',
  );
  expect(() => resolveDockerProviderOptions({ socketPath: 'tcp://127.0.0.1:2375' }, {})).toThrow(
    'socketPath',
  );
  expect(() => resolveDockerProviderOptions({ allowedMountRoots: ['relative'] }, {})).toThrow(
    'allowedMountRoots',
  );
  expect(resolveDockerProviderOptions({ allowedMountRoots: ['/srv/a/', '/'] }, {})).toEqual({
    socketPath: '/var/run/docker.sock',
    allowedMountRoots: ['/srv/a', '/'],
  });
});
```

Append to `createWorkspaceRegistry.test.ts`:

```ts
it('registers configured Docker providers without connecting to the daemon', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-create-'));
  try {
    const processManager = new ProcessManager({
      storage: new MemoryStorage(),
      workspaceRoot: root,
    });
    const registry = await createWorkspaceRegistry({
      collectiveRoot: root,
      storage: new MemoryStorage(),
      processManager,
      providers: [
        { name: 'docker', kind: 'docker', options: { socketPath: join(root, 'docker.sock') } },
        { name: 'docker-b', kind: 'docker', options: { socketPath: join(root, 'docker-b.sock') } },
      ],
    });
    const providers = registry.listProviders();
    expect(providers.filter((item) => item.kind === 'docker').map((item) => item.name)).toEqual([
      'docker',
      'docker-b',
    ]);
    expect(providers.find((item) => item.name === 'docker')?.capabilities).toMatchObject({
      create: true,
      start: true,
      stop: true,
      destroy: true,
      fs: true,
      exec: true,
      processes: true,
      interactive: true,
      tty: true,
    });
    await registry.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects invalid Docker provider options with the provider name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-create-'));
  try {
    const processManager = new ProcessManager({
      storage: new MemoryStorage(),
      workspaceRoot: root,
    });
    await expect(
      createWorkspaceRegistry({
        collectiveRoot: root,
        storage: new MemoryStorage(),
        processManager,
        providers: [{ name: 'docker', kind: 'docker', options: { socketPath: 'relative.sock' } }],
      }),
    ).rejects.toThrow("Invalid workspace provider 'docker' options");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerProviderOptions.test.ts packages/core/src/workspace/createWorkspaceRegistry.test.ts`
Expected: FAIL because option parsing/registration is absent.

- [ ] **Step 3: Implement option parsing**

Create `DockerProviderOptions.ts`:

```ts
import { posix } from 'node:path';
import { WorkspaceValidationError } from '../../errors.js';
import type { DockerWorkspaceProviderOptions } from './DockerWorkspaceProvider.js';

export function resolveDockerProviderOptions(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): DockerWorkspaceProviderOptions {
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    throw new WorkspaceValidationError('Docker provider options must be an object');
  }
  const options = (raw ?? {}) as Record<string, unknown>;
  let socketPath: string;
  if (options.socketPath !== undefined) {
    if (typeof options.socketPath !== 'string' || !posix.isAbsolute(options.socketPath)) {
      throw new WorkspaceValidationError(
        'Docker provider options.socketPath must be an absolute Unix socket path',
      );
    }
    socketPath = options.socketPath;
  } else if (env.DOCKER_HOST?.startsWith('unix://')) {
    socketPath = env.DOCKER_HOST.slice('unix://'.length);
    if (!posix.isAbsolute(socketPath)) {
      throw new WorkspaceValidationError(
        'DOCKER_HOST unix URL must contain an absolute socket path',
      );
    }
  } else {
    socketPath = '/var/run/docker.sock';
  }
  const allowed = options.allowedMountRoots ?? [];
  if (
    !Array.isArray(allowed) ||
    allowed.some((root) => typeof root !== 'string' || !posix.isAbsolute(root))
  ) {
    throw new WorkspaceValidationError(
      'Docker provider options.allowedMountRoots must be an array of absolute paths',
    );
  }
  return {
    socketPath,
    allowedMountRoots: allowed.map((root) => posix.normalize(root as string)),
  };
}
```

- [ ] **Step 4: Register Docker providers in createWorkspaceRegistry**

In `createWorkspaceRegistry.ts` import `DockerodeDockerClient`, `DockerWorkspaceProvider`, and `resolveDockerProviderOptions`. In the provider loop add:

```ts
} else if (config.kind === 'docker') {
  let dockerOptions;
  try {
    dockerOptions = resolveDockerProviderOptions(config.options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid workspace provider '${config.name}' options: ${message}`);
  }
  registry.registerProvider(
    new DockerWorkspaceProvider(config.name, dockerOptions, {
      processManager: options.processManager,
      clientFactory: () => new DockerodeDockerClient(dockerOptions.socketPath),
    }),
  );
}
```

Keep the `RESERVED_PROVIDER_NAMES` set unchanged (`local`, `memory`). Do not construct `DockerodeDockerClient` eagerly; the factory inside the provider creates it lazily on first daemon operation, so registration stays connectivity-lazy.

- [ ] **Step 5: Run focused tests**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerProviderOptions.test.ts packages/core/src/workspace/createWorkspaceRegistry.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/workspace/providers/docker/DockerProviderOptions.ts packages/core/src/workspace/createWorkspaceRegistry.ts packages/core/src/workspace/index.ts packages/core/src/workspace/providers/docker/DockerProviderOptions.test.ts packages/core/src/workspace/createWorkspaceRegistry.test.ts
git commit -m "feat(docker): register configured Docker workspace providers"
```

### Task 11: Basic Web UI fields for Docker definitions

**Files:**

- Modify: `packages/web/src/views/WorkspaceDefinitionForm.vue`
- Test: `packages/web/src/views/WorkspaceDefinitionForm.test.ts`

**Interfaces:**

- Extends the form for `provider.kind === "docker"` with image, workspace path, pull policy, network mode selector, custom-network/target-container inputs when needed, and mount rows.
- Emits normal `WorkspaceDefinition` with `spec.image`, provider `config` fields, and provider wording `Docker container` in the provider picker. Advanced JSON remains the source for shell, ports, privileges, devices, namespaces, hostConfig, and detailed network options.

- [ ] **Step 1: Write failing form tests**

Create `WorkspaceDefinitionForm.test.ts`:

```ts
import { flushPromises, mount } from '@vue/test-utils';
import WorkspaceDefinitionForm from './WorkspaceDefinitionForm.vue';

const docker = {
  name: 'docker',
  kind: 'docker',
  capabilities: {
    static: false,
    create: true,
    destroy: true,
    start: true,
    stop: true,
    fs: true,
    exec: true,
    processes: true,
    interactive: true,
    tty: true,
  },
};

it('creates a Docker definition with basic fields and managed mount row', async () => {
  const wrapper = mount(WorkspaceDefinitionForm, {
    props: { providers: [docker], busy: false },
  });
  await wrapper.get('[data-test="definition-name-input"]').setValue('Dev');
  await wrapper.get('[data-test="definition-id"]').setValue('dev');
  await wrapper.get('[data-test="definition-image"]').setValue('node:22-slim');
  await wrapper.get('[data-test="docker-workspace-path"]').setValue('/work');
  await wrapper.get('[data-test="docker-pull-policy"]').setValue('always');
  await wrapper.get('[data-test="docker-network-mode"]').setValue('bridge');
  await wrapper.get('[data-test="docker-mount-target-0"]').setValue('/data');
  await wrapper.get('form').trigger('submit');
  expect(wrapper.emitted('save')?.[0]?.[0]).toEqual({
    id: 'dev',
    name: 'Dev',
    lifecycle: 'ephemeral',
    spec: { image: 'node:22-slim' },
    providers: {
      docker: {
        config: {
          workspacePath: '/work',
          pullPolicy: 'always',
          mounts: [{ type: 'volume', target: '/data' }],
          network: { mode: 'bridge' },
        },
      },
    },
    defaultProvider: 'docker',
  });
});

it('adds/removes mount rows and supports custom networks and container network mode', async () => {
  const wrapper = mount(WorkspaceDefinitionForm, {
    props: { providers: [docker], busy: false },
  });
  await wrapper.get('[data-test="definition-name-input"]').setValue('Dev');
  await wrapper.get('[data-test="definition-id"]').setValue('dev');
  await wrapper.get('[data-test="definition-image"]').setValue('img');
  await wrapper.get('[data-test="docker-network-mode"]').setValue('custom');
  await wrapper.get('[data-test="docker-network-name"]').setValue('backend');
  await wrapper.get('[data-test="docker-add-mount"]').trigger('click');
  await wrapper.get('[data-test="docker-remove-mount-0"]').trigger('click');
  // The added row is now index 0 after removing the original row.
  await wrapper.get('[data-test="docker-mount-type-0"]').setValue('bind');
  await wrapper.get('[data-test="docker-mount-source-0"]').setValue('/srv/data');
  await wrapper.get('[data-test="docker-mount-target-0"]').setValue('/reference');
  await wrapper.get('[data-test="docker-mount-readonly-0"]').setValue(true);
  await wrapper.get('form').trigger('submit');
  expect(wrapper.emitted('save')?.[0]?.[0]).toMatchObject({
    providers: {
      docker: {
        config: {
          network: { mode: 'custom', networks: [{ name: 'backend' }] },
          mounts: [{ type: 'bind', source: '/srv/data', target: '/reference', readOnly: true }],
        },
      },
    },
  });

  await wrapper.get('[data-test="docker-network-mode"]').setValue('container');
  await wrapper.get('[data-test="docker-container-target"]').setValue('other');
  await wrapper.get('form').trigger('submit');
  expect(wrapper.emitted('save')?.at(-1)?.[0]).toMatchObject({
    providers: { docker: { config: { network: { mode: 'container:other' } } } },
  });
});

it('blocks invalid Docker form values with a visible message', async () => {
  const wrapper = mount(WorkspaceDefinitionForm, {
    props: { providers: [docker], busy: false },
  });
  await wrapper.get('[data-test="definition-name-input"]').setValue('Dev');
  await wrapper.get('[data-test="definition-id"]').setValue('dev');
  await wrapper.get('[data-test="definition-image"]').setValue('img');
  await wrapper.get('[data-test="docker-mount-target-0"]').setValue('relative');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(wrapper.emitted('save')).toBeUndefined();
  expect(wrapper.get('[data-test="definition-error"]').text()).toContain('mount');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run test --workspace=packages/web -- WorkspaceDefinitionForm.test.ts`
Expected: FAIL because Docker fields are not rendered.

- [ ] **Step 3: Add Docker state and config builder**

In `WorkspaceDefinitionForm.vue`, import `DockerMount`, `DockerNetworkConfig`, `DockerWorkspaceConfig`, `DockerNetworkMode` types. Add:

```ts
type DockerMountRow = {
  type: 'volume' | 'bind';
  name: string;
  source: string;
  target: string;
  readOnly: boolean;
};

const initialProviderName = props.initial?.defaultProvider ?? props.providers[0]?.name ?? '';
const initialOverride = props.initial?.providers[initialProviderName];
const initialConfig = (initialOverride?.config ?? {}) as DockerWorkspaceConfig;
const initialNetwork = initialConfig.network;
function networkChoice(
  mode: DockerNetworkMode | undefined,
): 'none' | 'bridge' | 'host' | 'custom' | 'container' {
  if (mode === 'custom') return 'custom';
  if (mode?.startsWith('container:')) return 'container';
  return mode ?? 'none';
}
const dockerImage = ref(initialOverride?.spec?.image ?? props.initial?.spec.image ?? '');
const dockerWorkspacePath = ref(initialConfig.workspacePath ?? '/workspace');
const dockerPullPolicy = ref<'never' | 'missing' | 'always'>(initialConfig.pullPolicy ?? 'missing');
const dockerNetworkMode = ref(networkChoice(initialNetwork?.mode));
const dockerNetworkName = ref(
  initialNetwork?.mode === 'custom' ? (initialNetwork.networks?.[0]?.name ?? '') : '',
);
const dockerContainerTarget = ref(
  initialNetwork?.mode?.startsWith('container:')
    ? initialNetwork.mode.slice('container:'.length)
    : '',
);
const dockerMounts = ref<DockerMountRow[]>(
  initialConfig.mounts
    ? initialConfig.mounts.map((mount) => ({
        type: mount.type,
        name: mount.type === 'volume' ? (mount.name ?? '') : '',
        source: mount.type === 'bind' ? mount.source : '',
        target: mount.target,
        readOnly: mount.readOnly ?? false,
      }))
    : [
        {
          type: 'volume',
          name: '',
          source: '',
          target: initialConfig.workspacePath ?? '/workspace',
          readOnly: false,
        },
      ],
);

function addDockerMount() {
  dockerMounts.value.push({ type: 'volume', name: '', source: '', target: '', readOnly: false });
}
function removeDockerMount(index: number) {
  dockerMounts.value.splice(index, 1);
}
function toDockerMount(row: DockerMountRow): DockerMount {
  if (row.type === 'bind') {
    return {
      type: 'bind',
      source: row.source.trim(),
      target: row.target.trim(),
      ...(row.readOnly ? { readOnly: true } : {}),
    };
  }
  return {
    type: 'volume',
    ...(row.name.trim() ? { name: row.name.trim() } : {}),
    target: row.target.trim(),
    ...(row.readOnly ? { readOnly: true } : {}),
  };
}
```

Build a mode-safe network object while preserving compatible advanced settings:

```ts
function buildDockerNetwork(existing: DockerNetworkConfig | undefined): DockerNetworkConfig {
  const source = existing ?? {};
  const mode = dockerNetworkMode.value;
  const network: DockerNetworkConfig = { mode };
  if (mode === 'bridge') {
    return {
      ...network,
      ...(source.hostname ? { hostname: source.hostname } : {}),
      ...(source.domainname ? { domainname: source.domainname } : {}),
      ...(source.dns ? { dns: source.dns } : {}),
      ...(source.dnsSearch ? { dnsSearch: source.dnsSearch } : {}),
      ...(source.dnsOptions ? { dnsOptions: source.dnsOptions } : {}),
      ...(source.extraHosts ? { extraHosts: source.extraHosts } : {}),
      ...(source.macAddress ? { macAddress: source.macAddress } : {}),
      ...(source.ports ? { ports: source.ports } : {}),
      ...(source.publishAllPorts !== undefined ? { publishAllPorts: source.publishAllPorts } : {}),
    };
  }
  if (mode === 'custom') {
    return {
      ...network,
      ...(source.hostname ? { hostname: source.hostname } : {}),
      ...(source.domainname ? { domainname: source.domainname } : {}),
      ...(source.dns ? { dns: source.dns } : {}),
      ...(source.dnsSearch ? { dnsSearch: source.dnsSearch } : {}),
      ...(source.dnsOptions ? { dnsOptions: source.dnsOptions } : {}),
      ...(source.extraHosts ? { extraHosts: source.extraHosts } : {}),
      ...(source.ports ? { ports: source.ports } : {}),
      ...(source.publishAllPorts !== undefined ? { publishAllPorts: source.publishAllPorts } : {}),
      networks: [{ ...(source.networks?.[0] ?? {}), name: dockerNetworkName.value.trim() }],
    };
  }
  if (mode === 'host') {
    return {
      ...network,
      ...(source.hostname ? { hostname: source.hostname } : {}),
      ...(source.domainname ? { domainname: source.domainname } : {}),
    };
  }
  if (mode === 'container') {
    return { mode: `container:${dockerContainerTarget.value.trim()}` };
  }
  return network;
}

function buildDockerConfig(existing: DockerWorkspaceConfig): DockerWorkspaceConfig {
  return {
    ...existing,
    workspacePath: dockerWorkspacePath.value.trim(),
    pullPolicy: dockerPullPolicy.value,
    mounts: dockerMounts.value.map(toDockerMount),
    network: buildDockerNetwork(existing.network),
  };
}
```

Validation helper:

```ts
function dockerFormError(): string | undefined {
  if (!dockerImage.value.trim()) return 'Enter a Docker image.';
  const workspace = dockerWorkspacePath.value.trim();
  if (!workspace.startsWith('/') || workspace === '/' || workspace.split('/').includes('..')) {
    return 'Workspace path must be an absolute container path other than /.';
  }
  if (dockerNetworkMode.value === 'custom' && !dockerNetworkName.value.trim()) {
    return 'Enter a Docker network name for custom mode.';
  }
  if (dockerNetworkMode.value === 'container' && !dockerContainerTarget.value.trim()) {
    return 'Enter the target container name or id for container network mode.';
  }
  const targets = new Set<string>();
  for (const row of dockerMounts.value) {
    const target = row.target.trim();
    if (!target.startsWith('/') || target === '/' || target.split('/').includes('..')) {
      return 'Each mount target must be an absolute container path other than /.';
    }
    if (targets.has(target)) return 'Mount targets must be unique.';
    targets.add(target);
    if (row.type === 'bind' && !row.source.trim().startsWith('/')) {
      return 'Bind mount sources must be absolute host paths.';
    }
    const name = row.name.trim();
    if (
      row.type === 'volume' &&
      name &&
      (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(name) || name.startsWith('legion-ws-'))
    ) {
      return 'Volume names must be valid and must not start with legion-ws-.';
    }
  }
  return undefined;
}
```

Update `definition()` so new and edited Docker definitions write `spec.image` and provider config while preserving other config/override fields:

```ts
function definition(): WorkspaceDefinition {
  const access = acl(sharing.access);
  const manage = acl(sharing.manage);
  const base: WorkspaceDefinition = props.initial
    ? {
        ...props.initial,
        name: name.value.trim(),
        description: description.value.trim(),
        access,
        manage,
      }
    : {
        id: id.value.trim(),
        name: name.value.trim(),
        ...(description.value.trim() ? { description: description.value.trim() } : {}),
        lifecycle: provider.value?.capabilities.create ? lifecycle.value : 'persistent',
        spec: {},
        providers: { [providerName.value]: {} },
        defaultProvider: providerName.value,
        ...(access ? { access } : {}),
        ...(manage ? { manage } : {}),
      };
  if (provider.value?.kind === 'local' && !props.initial) {
    base.spec = { ...base.spec, path: path.value.trim() };
  }
  if (provider.value?.kind === 'docker') {
    const existingOverride = props.initial?.providers[providerName.value] ?? {};
    const image = dockerImage.value.trim();
    base.spec = { ...base.spec, image };
    base.providers = {
      ...base.providers,
      [providerName.value]: {
        ...existingOverride,
        config: buildDockerConfig((existingOverride.config ?? {}) as DockerWorkspaceConfig),
        ...(existingOverride.spec?.image !== undefined
          ? { spec: { ...existingOverride.spec, image } }
          : {}),
      },
    };
  }
  return base;
}
```

In `save()`, for non-advanced form keep the existing name/id/provider check and add:

```ts
const dockerError = provider.value?.kind === 'docker' ? dockerFormError() : undefined;
if (dockerError) {
  error.value = dockerError;
  return;
}
```

- [ ] **Step 4: Add Docker fields to the template and provider wording**

In the provider option text, change the nested condition to include `item.kind === 'docker' ? 'Docker container' : ...`. Add this section inside the non-advanced template after the local/memory blocks:

```html
<template v-if="provider?.kind === 'docker'">
  <div class="grid gap-4 sm:grid-cols-2">
    <label class="text-sm font-medium">
      Image
      <input
        v-model="dockerImage"
        :class="field"
        data-test="definition-image"
        placeholder="node:22-slim"
        required
      />
    </label>
    <label class="text-sm font-medium">
      Workspace path
      <input
        v-model="dockerWorkspacePath"
        :class="field"
        data-test="docker-workspace-path"
        placeholder="/workspace"
      />
    </label>
    <label class="text-sm font-medium">
      Pull policy
      <select v-model="dockerPullPolicy" :class="field" data-test="docker-pull-policy">
        <option value="never">never</option>
        <option value="missing">missing</option>
        <option value="always">always</option>
      </select>
    </label>
    <label class="text-sm font-medium">
      Network mode
      <select v-model="dockerNetworkMode" :class="field" data-test="docker-network-mode">
        <option value="none">none</option>
        <option value="bridge">bridge</option>
        <option value="host">host</option>
        <option value="custom">custom</option>
        <option value="container">container:&lt;name-or-id&gt;</option>
      </select>
    </label>
    <label v-if="dockerNetworkMode === 'custom'" class="text-sm font-medium">
      Docker network
      <input
        v-model="dockerNetworkName"
        :class="field"
        data-test="docker-network-name"
        placeholder="backend"
      />
    </label>
    <label v-if="dockerNetworkMode === 'container'" class="text-sm font-medium">
      Target container
      <input
        v-model="dockerContainerTarget"
        :class="field"
        data-test="docker-container-target"
        placeholder="other-container"
      />
    </label>
  </div>
  <fieldset class="space-y-2 rounded-md border border-line p-3">
    <legend class="px-1 text-sm font-medium">Mounts</legend>
    <div
      v-for="(mount, index) in dockerMounts"
      :key="index"
      class="grid gap-2 sm:grid-cols-2"
      data-test="docker-mount-row"
    >
      <select v-model="mount.type" :class="field" :data-test="`docker-mount-type-${index}`">
        <option value="volume">Managed/shared volume</option>
        <option value="bind">Host bind</option>
      </select>
      <input
        v-if="mount.type === 'volume'"
        v-model="mount.name"
        :class="field"
        :data-test="`docker-mount-name-${index}`"
        placeholder="Volume name (blank = managed)"
      />
      <input
        v-else
        v-model="mount.source"
        :class="field"
        :data-test="`docker-mount-source-${index}`"
        placeholder="/srv/legion-workspaces/data"
      />
      <input
        v-model="mount.target"
        :class="field"
        :data-test="`docker-mount-target-${index}`"
        placeholder="/workspace"
      />
      <div class="flex items-center gap-3">
        <label class="flex items-center gap-2 text-sm">
          <input
            v-model="mount.readOnly"
            type="checkbox"
            :data-test="`docker-mount-readonly-${index}`"
          />
          Read only
        </label>
        <button
          :class="button"
          type="button"
          :data-test="`docker-remove-mount-${index}`"
          @click="removeDockerMount(index)"
        >
          Remove
        </button>
      </div>
    </div>
    <button :class="button" type="button" data-test="docker-add-mount" @click="addDockerMount">
      Add mount
    </button>
    <p class="text-xs text-muted">
      Empty mounts means no mounts (container root filesystem only). Default is one managed volume
      at the workspace path.
    </p>
  </fieldset>
</template>
```

- [ ] **Step 5: Run web tests and format/typecheck**

Run: `npm run test --workspace=packages/web -- WorkspaceDefinitionForm.test.ts`
Expected: PASS.
Run: `npm run format:check`
Run: `npm run typecheck`
Expected: PASS (fix Prettier if needed).

- [ ] **Step 6: Commit**

```bash
git add packages/web/src/views/WorkspaceDefinitionForm.vue packages/web/src/views/WorkspaceDefinitionForm.test.ts
git commit -m "feat(web): add basic Docker workspace definition fields"
```

### Task 12: Opt-in real Docker integration suite

**Files:**

- Create: `packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.integration.test.ts`

**Interfaces:**

- Consumes the real `DockerodeDockerClient`, `createWorkspaceRegistry`, and local Docker daemon.
- Gated by `LEGION_DOCKER_INTEGRATION=1`; fixture image defaults to `debian:bookworm-slim` and is configurable with `LEGION_DOCKER_TEST_IMAGE`.
- Skips cleanly when Docker is unavailable or the fixture image cannot be obtained.
- Cleans up created containers, managed/explicit test volumes, test networks, and temp directories.

- [ ] **Step 1: Create the integration harness and initial integration tests**

Create `DockerWorkspaceProvider.integration.test.ts`. Use the gated helpers:

```ts
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ParticipantConfig,
  WorkspaceDefinition,
  WorkspaceInstance,
} from '@legion-collective/types';
import { ProcessManager } from '../../../process/ProcessManager.js';
import { MemoryStorage } from '../../../storage/MemoryStorage.js';
import { createWorkspaceRegistry } from '../../createWorkspaceRegistry.js';
import type { WorkspaceRegistry } from '../../WorkspaceRegistry.js';
import { DockerodeDockerClient } from './DockerodeDockerClient.js';
import { resolveDockerProviderOptions } from './DockerProviderOptions.js';

const enabled = process.env.LEGION_DOCKER_INTEGRATION === '1';
const describeDocker = enabled ? describe : describe.skip;
const image = process.env.LEGION_DOCKER_TEST_IMAGE ?? 'debian:bookworm-slim';
const socketPath = resolveDockerProviderOptions({}, process.env).socketPath;
const alice = { id: 'alice', name: 'Alice', type: 'user', tools: {} } as ParticipantConfig;

let available = false;
beforeAll(async () => {
  if (!enabled) return;
  try {
    const client = new DockerodeDockerClient(socketPath);
    await client.ping();
    if (!(await client.inspectImage(image))) await client.pullImage(image);
    available = true;
  } catch {
    available = false;
  }
}, 120_000);

const dockerIt = (name: string, run: () => Promise<void>) =>
  it(name, async (ctx) => {
    if (!available) {
      ctx.skip();
      return;
    }
    await run();
  });

interface Harness {
  root: string;
  storage: MemoryStorage;
  registry: WorkspaceRegistry;
  processManager: ProcessManager;
  raw: import('dockerode').default;
}

async function harness(options: { socketPath?: string } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'legion-docker-int-'));
  const storage = new MemoryStorage();
  const processManager = new ProcessManager({ storage, workspaceRoot: root });
  const registry = await createWorkspaceRegistry({
    collectiveRoot: root,
    storage,
    processManager,
    providers: [
      {
        name: 'docker',
        kind: 'docker',
        options: { socketPath: options.socketPath ?? socketPath, allowedMountRoots: [root] },
      },
    ],
  });
  const Docker = (await import('dockerode')).default;
  const raw = new Docker({ socketPath: options.socketPath ?? socketPath });
  return { root, storage, registry, processManager, raw };
}

async function closeHarness(h: Harness): Promise<void> {
  await h.registry.close();
  await h.processManager.shutdown();
  await rm(h.root, { recursive: true, force: true });
}

async function createStarted(
  h: Harness,
  config: Record<string, unknown>,
  spec: Record<string, unknown> = {},
): Promise<{
  definitionId: string;
  instance: WorkspaceInstance;
  session: Awaited<ReturnType<WorkspaceRegistry['resolve']>>;
}> {
  const id = `int-${randomBytes(4).toString('hex')}`;
  const definition: WorkspaceDefinition = {
    id,
    name: 'Integration',
    lifecycle: 'ephemeral',
    spec: { image, env: {}, setup: [], ...spec },
    providers: {
      docker: { config: { pullPolicy: 'never', network: { mode: 'none' }, ...config } },
    },
    defaultProvider: 'docker',
  };
  await h.registry.createDefinition(definition, alice);
  const created = await h.registry.createInstance(id, alice);
  await h.registry.startInstance(created.id, alice);
  const session = await h.registry.resolve(alice, created.id);
  const instance = (await h.registry.listInstances(id, alice))[0]!;
  return { definitionId: id, instance, session };
}

async function cleanupWorkspace(h: Harness, instanceId: string): Promise<void> {
  await h.registry.destroyInstance(instanceId, alice).catch(() => undefined);
}

describeDocker('Docker workspace provider integration', () => {
  dockerIt(
    'covers lifecycle, setup-once, filesystem, exec, processes, and managed-volume cleanup',
    async () => {
      const h = await harness();
      try {
        const { definitionId, instance, session } = await createStarted(
          h,
          { mounts: undefined },
          { setup: ['printf ready > setup.txt'], env: { FOO: 'bar' } },
        );
        expect((await session.fs.read('setup.txt')).data.toString()).toBe('ready');
        expect((await session.fs.write('dir/a.txt', 'hello')).created).toBe(true);
        expect((await session.fs.read('dir/a.txt')).data.toString()).toBe('hello');
        expect((await session.fs.list('.')).map((entry) => entry.name)).toContain('dir');
        await session.fs.rename('dir/a.txt', 'dir/b.txt');
        const rev = await session.fs.revision!('dir/b.txt');
        await session.fs.conditionalWrite!('dir/b.txt', 'two', rev);
        await expect(session.fs.conditionalWrite!('dir/b.txt', 'three', rev)).rejects.toMatchObject(
          { code: 'conflict' },
        );
        await session.fs.delete('dir/b.txt');
        const oneShot = await session.exec!.exec('printf', {
          args: ['$FOO'],
          shell: true,
          env: { FOO: 'exec' },
          participantId: alice.id,
        });
        expect(oneShot).toMatchObject({ exitCode: 0, stdout: 'exec' });
        const process = await session.exec!.start('sh', {
          args: ['-c', 'read line; printf "got:%s" "$line"'],
          participantId: alice.id,
        });
        await session.exec!.writeInput!(process.id, 'hello\n', true);
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect((await session.exec!.readOutput!(process.id)).data.toString()).toContain(
          'got:hello',
        );

        const state = instance.providerState as { containerId: string; managedVolumes: string[] };
        await h.registry.stopInstance(instance.id, alice);
        await h.registry.startInstance(instance.id, alice);
        expect((await session.fs.read('setup.txt')).data.toString()).toBe('ready');
        await cleanupWorkspace(h, instance.id);
        await expect(h.raw.getContainer(state.containerId).inspect()).rejects.toMatchObject({
          statusCode: 404,
        });
        await expect(h.raw.getVolume(state.managedVolumes[0]!).inspect()).rejects.toMatchObject({
          statusCode: 404,
        });
      } finally {
        await closeHarness(h);
      }
    },
  );

  dockerIt(
    'preserves explicit volumes and binds, enforces read-only, and removes only managed volumes',
    async () => {
      const h = await harness();
      const explicit = `legion-int-explicit-${randomBytes(4).toString('hex')}`;
      try {
        const bindDir = join(h.root, 'bind');
        await mkdir(bindDir, { recursive: true });
        await writeFile(join(bindDir, 'host.txt'), 'host');
        const { instance, session } = await createStarted(h, {
          workspacePath: '/workspace',
          mounts: [
            { type: 'bind', source: bindDir, target: '/workspace', readOnly: true },
            { type: 'volume', name: explicit, target: '/workspace/cache' },
          ],
        });
        expect((await session.fs.read('host.txt')).data.toString()).toBe('host');
        await expect(session.fs.write('host.txt', 'changed')).rejects.toThrow();
        await session.fs.write('cache/ok.txt', 'cache');
        expect((await session.fs.read('cache/ok.txt')).data.toString()).toBe('cache');
        const state = instance.providerState as { managedVolumes: string[] };
        expect(state.managedVolumes).toEqual([]);
        await cleanupWorkspace(h, instance.id);
        await expect(h.raw.getVolume(explicit).inspect()).resolves.toMatchObject({
          Name: explicit,
        });
        expect(await readFile(join(bindDir, 'host.txt'), 'utf8')).toBe('host');
      } finally {
        await h.raw
          .getVolume(explicit)
          .remove()
          .catch(() => undefined);
        await closeHarness(h);
      }
    },
  );

  dockerIt(
    'supports bridge/custom networking and exposed port bindings, and rejects incompatible network modes',
    async () => {
      const h = await harness();
      const customNetwork = `legion-int-net-${randomBytes(4).toString('hex')}`;
      try {
        await h.raw.createNetwork({ Name: customNetwork, Driver: 'bridge' });
        const bridge = await createStarted(h, {
          network: { mode: 'bridge', ports: [{ containerPort: 80, protocol: 'tcp' }] },
        });
        const bridgeInfo = await h.raw
          .getContainer(bridge.instance.providerState!.containerId as string)
          .inspect();
        expect(bridgeInfo.HostConfig.NetworkMode).toBe('bridge');
        expect(bridgeInfo.HostConfig.PortBindings['80/tcp']).toEqual([
          { HostIp: '', HostPort: '' },
        ]);
        await cleanupWorkspace(h, bridge.instance.id);

        const custom = await createStarted(h, {
          network: { mode: 'custom', networks: [{ name: customNetwork, aliases: ['api'] }] },
        });
        const customInfo = await h.raw
          .getContainer(custom.instance.providerState!.containerId as string)
          .inspect();
        expect(customInfo.HostConfig.NetworkMode).toBe(customNetwork);
        expect(customInfo.NetworkSettings.Networks[customNetwork].Aliases).toContain('api');
        await cleanupWorkspace(h, custom.instance.id);

        const id = `int-bad-${randomBytes(4).toString('hex')}`;
        await expect(
          h.registry.createDefinition(
            {
              id,
              name: 'Bad',
              lifecycle: 'ephemeral',
              spec: { image },
              providers: {
                docker: { config: { network: { mode: 'host', ports: [{ containerPort: 80 }] } } },
              },
              defaultProvider: 'docker',
            },
            alice,
          ),
        ).rejects.toMatchObject({ code: 'workspace_validation' });
      } finally {
        await h.raw
          .getNetwork(customNetwork)
          .remove()
          .catch(() => undefined);
        await closeHarness(h);
      }
    },
  );

  dockerIt('reconciles running/stopped/missing containers across restarts', async () => {
    const h = await harness();
    const openRegistry = async (pm: ProcessManager) =>
      createWorkspaceRegistry({
        collectiveRoot: h.root,
        storage: h.storage,
        processManager: pm,
        providers: [
          { name: 'docker', kind: 'docker', options: { socketPath, allowedMountRoots: [h.root] } },
        ],
      });
    try {
      const { instance } = await createStarted(h, {});
      const state = instance.providerState as { containerId: string };
      await h.registry.close();
      await h.processManager.shutdown();

      const pm2 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
      const registry2 = await openRegistry(pm2);
      expect((await registry2.listInstances(instance.definitionId, alice))[0]?.state).toBe(
        'running',
      );
      await h.raw.getContainer(state.containerId).stop();
      await registry2.close();
      await pm2.shutdown();

      const pm3 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
      const registry3 = await openRegistry(pm3);
      expect((await registry3.listInstances(instance.definitionId, alice))[0]?.state).toBe(
        'stopped',
      );
      await registry3.startInstance(instance.id, alice);
      await registry3.close();
      await pm3.shutdown();

      await h.raw.getContainer(state.containerId).remove({ force: true });
      const pm4 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
      const registry4 = await openRegistry(pm4);
      const missing = (await registry4.listInstances(instance.definitionId, alice))[0]!;
      expect(missing.state).toBe('stopped');
      expect(missing.error).toContain('missing');
      await expect(registry4.startInstance(instance.id, alice)).rejects.toThrow('missing');
      await expect(h.raw.getContainer(state.containerId).inspect()).rejects.toMatchObject({
        statusCode: 404,
      });
      await registry4.destroyInstance(instance.id, alice);
      await registry4.close();
      await pm4.shutdown();
    } finally {
      await closeHarness(h);
    }
  });

  dockerIt(
    'maps daemon unavailability during reconciliation to an error state and provider-unavailable errors',
    async () => {
      const h = await harness();
      try {
        const { instance } = await createStarted(h, {});
        await h.registry.close();
        await h.processManager.shutdown();

        const pm2 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
        const badSocket = join(h.root, 'missing-docker.sock');
        const registry2 = await createWorkspaceRegistry({
          collectiveRoot: h.root,
          storage: h.storage,
          processManager: pm2,
          providers: [
            {
              name: 'docker',
              kind: 'docker',
              options: { socketPath: badSocket, allowedMountRoots: [h.root] },
            },
          ],
        });
        const errored = (await registry2.listInstances(instance.definitionId, alice))[0]!;
        expect(errored.state).toBe('error');
        expect(errored.error).toContain('Docker daemon unavailable');
        await registry2.close();
        await pm2.shutdown();

        const pm3 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
        const registry3 = await createWorkspaceRegistry({
          collectiveRoot: h.root,
          storage: h.storage,
          processManager: pm3,
          providers: [
            {
              name: 'docker',
              kind: 'docker',
              options: { socketPath, allowedMountRoots: [h.root] },
            },
          ],
        });
        await registry3.destroyInstance(instance.id, alice);
        await registry3.close();
        await pm3.shutdown();
      } finally {
        await closeHarness(h);
      }
    },
  );
});
```

- [ ] **Step 2: Run with integration disabled**

Run: `npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.integration.test.ts`
Expected: all tests skipped cleanly and exit code 0.

- [ ] **Step 3: Run against a real daemon when available**

Run: `LEGION_DOCKER_INTEGRATION=1 npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.integration.test.ts`
Expected: PASS if a local Docker daemon/fixture is available; otherwise tests skip cleanly. If `LEGION_DOCKER_TEST_IMAGE` is set, it is used instead of `debian:bookworm-slim`.

- [ ] **Step 4: Commit**

```bash
git add packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.integration.test.ts
git commit -m "test(docker): add opt-in Docker workspace integration suite"
```

### Task 13: Documentation and final verification gate

**Files:**

- Modify: `docs/testing.md`
- Modify: `README.md`

**Interfaces:**

- Documents `LEGION_DOCKER_INTEGRATION` and `LEGION_DOCKER_TEST_IMAGE`.
- Documents Docker provider configuration, default safe settings, socket-only v1, and bind-mount deployment caveat (host vs container Legion).

- [ ] **Step 1: Update testing documentation**

In `docs/testing.md`, add rows to the integration environment-variable table:

```md
| `LEGION_DOCKER_INTEGRATION=1` | `DockerWorkspaceProvider.integration.test.ts` | Requires a local Docker daemon Unix socket; uses `LEGION_DOCKER_TEST_IMAGE` (default `debian:bookworm-slim`) and skips cleanly when unavailable |
| `LEGION_DOCKER_TEST_IMAGE` | Docker integration fixture image | Optional image reference; defaults to `debian:bookworm-slim` |
```

Add a short section under Running with integration tests:

````md
Docker provider integration tests are opt-in and use the local Docker Unix socket:

```sh
LEGION_DOCKER_INTEGRATION=1 npm test -- packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.integration.test.ts
# optional fixture override
LEGION_DOCKER_INTEGRATION=1 LEGION_DOCKER_TEST_IMAGE=my-fixture:latest npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.integration.test.ts
```
````

- [ ] **Step 2: Update README workspace provider documentation**

Add a concise Docker provider section after the workspace-provider configuration paragraph in `README.md` with this example and rules:

````md
```json
{
  "workspaceProviders": [
    {
      "name": "docker",
      "kind": "docker",
      "options": {
        "socketPath": "/var/run/docker.sock",
        "allowedMountRoots": ["/srv/legion-workspaces"]
      }
    }
  ]
}
```

Docker providers use a local Unix socket only. Definitions declare `spec.image` and put
Docker-specific fields under `providers.<name>.config` (workspace path, pull policy,
mounts, shell, network mode, and optional HostConfig controls). Defaults are network
`none`, non-privileged, and no host mounts; omitted `mounts` creates one managed volume
at `/workspace`, while `mounts: []` keeps the container root filesystem only.

Host bind mounts require an absolute source beneath `allowedMountRoots` and are disabled
when the allowlist is empty. When Legion runs on the Docker host, bind paths are
canonicalized against existing ancestors; when Legion runs in a container with only the
Docker socket, bind sources are daemon-host paths checked lexically and daemon-side
symlink behavior is outside the provider's control. Docker socket access is
host-root-equivalent; manage workspace definitions with that trust boundary in mind.
````

- [ ] **Step 3: Run formatting and the full required verification gate**

Run:

```bash
npm run format:check
npm run typecheck
npm test
npm run test --workspace=packages/web
```

Expected: PASS. The Docker integration suite is skipped unless `LEGION_DOCKER_INTEGRATION=1`.

If Docker is available locally, also run:

```bash
LEGION_DOCKER_INTEGRATION=1 npx vitest run packages/core/src/workspace/providers/docker/DockerWorkspaceProvider.integration.test.ts
```

Expected: PASS or clean skip when Docker/fixture is unavailable.

- [ ] **Step 4: Commit**

```bash
git add docs/testing.md README.md
git commit -m "docs: document Docker workspace provider setup and tests"
```

- [ ] **Step 5: Final status check**

Run:

```bash
git status --short --branch
git log --oneline -6
```

Expected: working tree clean; branch contains the task commits. Do not push unless requested.
