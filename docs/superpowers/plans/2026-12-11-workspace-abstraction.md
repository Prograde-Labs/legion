# Workspace Abstraction (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Introduce first-class workspace definitions, instances, providers, and sessions, with a working local provider, workspace-aware file/process tools, ACLs, and a unified web file browser.

**Architecture:** Add a provider-neutral workspace model in `@legion-collective/types`, implement definitions/instances/providers/registry in `@legion-collective/core`, route file and process tools through `WorkspaceSession`, and wire the registry into the runtime and web UI. Legacy `workspaceRoot` paths resolve to transient local sessions so existing behavior is preserved.

**Tech Stack:** TypeScript (strict, ESM, `.js` relative imports), Vitest, Vue 3, Fastify, `node:fs/promises`, existing `Storage` abstraction.

**Spec:** `docs/superpowers/specs/2026-12-11-workspace-abstraction-design.md`

## Global Constraints

- Strict TypeScript; use `import type` for type-only imports and `.js` extensions for relative ESM imports.
- Keep package boundaries: `types` defines shared types, `core` implements behavior, `runtime` hosts it, `web` is a client.
- Preserve existing behavior and tests when `workspace` is omitted.
- ACL semantics: absent = open; `[]` = nobody; participants and groups are unioned.
- Hidden workspaces are reported as absent (`workspace_not_found`), never as forbidden.
- Definitions are JSON at `.legion/workspaces/definitions/<id>.json`; instances use `Storage` under `workspaces/instances`.
- Verification gate: `npm run format:check`, `npm run typecheck`, `npm test`, and `npm run test --workspace=packages/web` for web changes.

## File Structure (Phase 1)

- `packages/types/src/workspace.ts` — workspace model, session interfaces, ACL helper, registry interface.
- `packages/types/src/config.ts` — `CollectiveConfig` rename + `workspaceProviders`.
- `packages/types/src/participant.ts` — `defaultWorkspace`.
- `packages/types/src/events.ts` — workspace events.
- `packages/types/src/index.ts` — export workspace types.
- `packages/core/src/workspace/errors.ts` — structured workspace errors.
- `packages/core/src/workspace/WorkspaceDefinitionStore.ts` — JSON definition store + validation.
- `packages/core/src/workspace/WorkspaceInstanceStore.ts` — storage-backed instance store.
- `packages/core/src/workspace/providers/LocalWorkspaceProvider.ts` — local fs/exec session.
- `packages/core/src/workspace/providers/InMemoryWorkspaceProvider.ts` — test/ephemeral lifecycle provider.
- `packages/core/src/workspace/WorkspaceRegistry.ts` — registry, resolution, lifecycle.
- `packages/core/src/workspace/createWorkspaceRegistry.ts` — runtime construction helper.
- `packages/core/src/workspace/workspace-tools.ts` — discovery/lifecycle/definition tools.
- `packages/core/src/tools/session.ts` — shared session resolver for tools.
- `packages/core/src/tools/file-tools.ts` — route through sessions + `workspace` arg.
- `packages/core/src/process/process-tools.ts` — route through sessions + `workspace` arg.
- `packages/core/src/tools/Tool.ts` — `resolveWorkspace`, `collectiveRoot`, `workspaceRegistry`.
- `packages/runtime/src/LegionProcess.ts` — build/register registry, tools, contexts.
- `packages/web/src/composables/useWorkspaceFiles.ts` — workspace selector + `workspace` arg.
- `packages/web/src/views/FilesView.vue` — selector UI.
- `packages/web/src/views/WorkspacesView.vue` — definitions/instances UI.
- `packages/web/src/router/index.ts`, `packages/web/src/shell/AppShell.vue` — route + nav.

---

### Task 1: Workspace types and ACL helper

**Files:**

- Create: `packages/types/src/workspace.ts`
- Modify: `packages/types/src/config.ts`, `packages/types/src/participant.ts`, `packages/types/src/events.ts`, `packages/types/src/index.ts`
- Test: `packages/types/src/workspace.test.ts`

**Interfaces:**

- Produces: `WorkspaceDefinition`, `WorkspaceInstance`, `WorkspaceSpec`, `WorkspaceAcl`, `WorkspaceProvider`, `WorkspaceProviderCapabilities`, `WorkspaceSession`, `WorkspaceFs`, `WorkspaceExec`, `WorkspaceRegistryLike`, `workspaceAclAllows`.

- [ ] **Step 1: Write the failing test**

```ts
import { workspaceAclAllows } from './workspace.js';

describe('workspaceAclAllows', () => {
  const alice = { id: 'alice', groups: ['eng'] };

  it('is open when the ACL is absent', () => {
    expect(workspaceAclAllows(undefined, alice)).toBe(true);
  });

  it('is open when both lists are absent', () => {
    expect(workspaceAclAllows({}, alice)).toBe(true);
  });

  it('is nobody when both lists are empty', () => {
    expect(workspaceAclAllows({ participants: [], groups: [] }, alice)).toBe(false);
  });

  it('is nobody when only an empty list is present', () => {
    expect(workspaceAclAllows({ participants: [] }, alice)).toBe(false);
  });

  it('matches a participant id', () => {
    expect(workspaceAclAllows({ participants: ['alice'] }, alice)).toBe(true);
  });

  it('matches a group', () => {
    expect(workspaceAclAllows({ groups: ['eng'] }, alice)).toBe(true);
  });

  it('denies a non-member', () => {
    expect(workspaceAclAllows({ participants: ['bob'], groups: ['ops'] }, alice)).toBe(false);
  });

  it('unions participants and groups', () => {
    expect(workspaceAclAllows({ participants: ['bob'], groups: ['eng'] }, alice)).toBe(true);
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/types/src/workspace.test.ts`
Expected: FAIL — cannot resolve `./workspace.js`.

- [ ] **Step 3: Implement `packages/types/src/workspace.ts`**

```ts
import type { ParticipantConfig } from './participant.js';
import type { ProcessHandle } from './process.js';

export interface WorkspaceSpec {
  /** Filesystem root of the workspace (local/ssh host or remote directory). */
  path?: string;
  /** Default working directory for exec, relative to the workspace root. */
  root?: string;
  /** Image/template hint for container and VM providers. */
  image?: string;
  /** Commands run at create/start. */
  setup?: string[];
  env?: Record<string, string>;
  resources?: { cpu?: number; memoryMb?: number; diskMb?: number };
}

export interface WorkspaceProviderOverride {
  spec?: Partial<WorkspaceSpec>;
  config?: Record<string, unknown>;
}

export interface WorkspaceAcl {
  participants?: string[];
  groups?: string[];
}

export interface WorkspaceDefinition {
  id: string;
  name: string;
  description?: string;
  lifecycle: 'persistent' | 'ephemeral';
  spec: WorkspaceSpec;
  providers: Record<string, WorkspaceProviderOverride>;
  defaultProvider: string;
  access?: WorkspaceAcl;
  manage?: WorkspaceAcl;
  autoStart?: boolean;
  idleTimeoutMs?: number | null;
  idleTeardownMs?: number | null;
}

export type WorkspaceInstanceState =
  'creating' | 'starting' | 'running' | 'stopped' | 'destroying' | 'destroyed' | 'error';

export interface WorkspaceInstance {
  id: string;
  definitionId: string;
  provider: string;
  label?: string;
  state: WorkspaceInstanceState;
  creatorId: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  error?: string;
  providerState?: Record<string, unknown>;
}

export interface WorkspaceProviderConfig {
  name: string;
  kind: string;
  module?: string;
  enabled?: boolean;
  options?: Record<string, unknown>;
}

export interface WorkspaceProviderCapabilities {
  static: boolean;
  create: boolean;
  destroy: boolean;
  start: boolean;
  stop: boolean;
  fs: boolean;
  exec: boolean;
  interactive: boolean;
  tty: boolean;
}

export interface WorkspaceSessionCapabilities {
  fs: boolean;
  exec: boolean;
  interactive: boolean;
  tty: boolean;
}

export interface WorkspaceEntry {
  name: string;
  type: 'file' | 'directory' | 'other';
}

export interface WorkspaceStat {
  type: 'file' | 'directory' | 'other';
  size: number;
  mtimeMs: number;
}

export interface WorkspaceReadResult {
  data: Buffer;
  totalBytes: number;
  from: number;
}

export interface WorkspaceWriteResult {
  created: boolean;
}

export interface WorkspaceExecOpts {
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  shell?: boolean;
  tty?: boolean;
  cols?: number;
  rows?: number;
  name?: string;
  participantId?: string;
}

export interface WorkspaceExecResult {
  processId: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface WorkspaceOutputChunk {
  data: Buffer;
  totalBytes: number;
  from: number;
}

export interface WorkspaceFs {
  list(path: string): Promise<WorkspaceEntry[]>;
  read(path: string): Promise<WorkspaceReadResult>;
  stat(path: string): Promise<WorkspaceStat>;
  write(path: string, data: Buffer | string): Promise<WorkspaceWriteResult>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  delete(path: string): Promise<void>;
  revision?(path: string): Promise<string>;
  conditionalWrite?(
    path: string,
    data: Buffer | string,
    revision: string,
  ): Promise<WorkspaceWriteResult>;
}

export interface WorkspaceExec {
  exec(command: string, opts?: WorkspaceExecOpts): Promise<WorkspaceExecResult>;
  start?(command: string, opts?: WorkspaceExecOpts): Promise<ProcessHandle>;
  readOutput?(
    processId: string,
    opts?: { bytes?: number; from?: number },
  ): Promise<WorkspaceOutputChunk>;
  writeInput?(processId: string, data: string, eof?: boolean): Promise<void>;
  stop?(
    processId: string,
    opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number },
  ): Promise<void>;
  list?(): Promise<ProcessHandle[]>;
  delete?(processId: string): Promise<void>;
}

export interface WorkspaceSession {
  readonly instanceId: string;
  /** Root namespace for workspace-relative paths and `pathPrefix` scopes. */
  readonly rootPath: string;
  readonly capabilities: WorkspaceSessionCapabilities;
  readonly fs: WorkspaceFs;
  readonly exec?: WorkspaceExec;
}

export interface ProviderInstanceRef {
  label?: string;
  state?: WorkspaceInstanceState;
  providerState?: Record<string, unknown>;
}

export interface CreateOpts {
  creatorId: string;
  label?: string;
}

export interface WorkspaceProvider {
  readonly name: string;
  readonly kind: string;
  readonly capabilities: WorkspaceProviderCapabilities;
  list?(definition: WorkspaceDefinition): Promise<ProviderInstanceRef[]>;
  create?(definition: WorkspaceDefinition, opts: CreateOpts): Promise<ProviderInstanceRef>;
  destroy?(instance: WorkspaceInstance): Promise<void>;
  start?(instance: WorkspaceInstance): Promise<void>;
  stop?(instance: WorkspaceInstance): Promise<void>;
  open(instance: WorkspaceInstance): Promise<WorkspaceSession>;
}

export interface WorkspaceDefaultDescription {
  instanceId: string;
  definitionId?: string;
  rootPath: string;
  legacy: boolean;
}

export interface WorkspaceRegistryLike {
  resolve(participant: ParticipantConfig, requested?: string): Promise<WorkspaceSession>;
  describeDefault(participant: ParticipantConfig): Promise<WorkspaceDefaultDescription>;
  listDefinitions(participant: ParticipantConfig): Promise<WorkspaceDefinition[]>;
  getDefinition(
    id: string,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition | undefined>;
  listInstances(definitionId: string, participant: ParticipantConfig): Promise<WorkspaceInstance[]>;
  createInstance(
    definitionId: string,
    participant: ParticipantConfig,
    opts?: { provider?: string; label?: string },
  ): Promise<WorkspaceInstance>;
  destroyInstance(instanceId: string, participant: ParticipantConfig): Promise<void>;
  startInstance(instanceId: string, participant: ParticipantConfig): Promise<WorkspaceInstance>;
  stopInstance(instanceId: string, participant: ParticipantConfig): Promise<WorkspaceInstance>;
  createDefinition(
    definition: WorkspaceDefinition,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition>;
  modifyDefinition(
    id: string,
    patch: Partial<WorkspaceDefinition>,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition>;
  deleteDefinition(id: string, participant: ParticipantConfig): Promise<void>;
}

/**
 * ACL rule: absent = open; `[]` = nobody; participants and groups are unioned.
 * An empty object (`{}`) has both lists absent and is open.
 */
export function workspaceAclAllows(
  acl: WorkspaceAcl | undefined,
  participant: Pick<ParticipantConfig, 'id' | 'groups'>,
): boolean {
  if (!acl) return true;
  if (acl.participants === undefined && acl.groups === undefined) return true;
  if (acl.participants?.includes(participant.id)) return true;
  if (acl.groups && participant.groups) {
    return participant.groups.some((group) => acl.groups!.includes(group));
  }
  return false;
}
```

- [ ] **Step 4: Update config, participant, events, and exports**

`packages/types/src/config.ts`: rename the interface and keep a deprecated alias:

```ts
export interface CollectiveConfig {
  version: '2';
  environments?: string[];
  workspaceRoot?: string;
  storage?: StorageConfig;
  server?: ServerConfig;
  connectors?: ConnectorConfig[];
  mcpServers?: MCPServerConfig[];
  workspaceProviders?: WorkspaceProviderConfig[];
  logging?: LoggingConfig;
  middlewareModules?: MiddlewareModuleConfig[];
  communication?: CommunicationConfig;
}

/** @deprecated use `CollectiveConfig`. */
export type WorkspaceConfig = CollectiveConfig;

export interface LocalConfig extends Partial<CollectiveConfig> {
  routing?: RoutingConfig;
}

export interface EnvironmentConfig extends Partial<CollectiveConfig> {
  routing?: RoutingConfig;
}
```

Add `import type { WorkspaceProviderConfig } from './workspace.js';` at the top of `config.ts`.

`packages/types/src/participant.ts`: add to `BaseParticipant`:

```ts
/** Instance ID of the participant's default workspace. */
defaultWorkspace?: string;
```

`packages/types/src/events.ts`: add to `LegionEventMap`:

```ts
'workspace:definition-changed': { definitionId: string };
'workspace:instance-created': { definitionId: string; instanceId: string; state: string };
'workspace:instance-started': { definitionId: string; instanceId: string; state: string };
'workspace:instance-stopped': { definitionId: string; instanceId: string; state: string };
'workspace:instance-destroyed': { definitionId: string; instanceId: string; state: string };
'workspace:instance-error': { definitionId: string; instanceId: string; state: string; error: string };
```

`packages/types/src/index.ts`: add `export * from './workspace.js';`.

- [ ] **Step 5: Run the test and typecheck**

Run: `npx vitest run packages/types/src/workspace.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/types/src
git commit -m "feat(types): add workspace model and ACL helper"
```

### Task 2: Workspace definition store

**Files:**

- Create: `packages/core/src/workspace/WorkspaceDefinitionStore.ts`, `packages/core/src/workspace/errors.ts`
- Test: `packages/core/src/workspace/WorkspaceDefinitionStore.test.ts`

**Interfaces:**

- Consumes: `WorkspaceDefinition` from `@legion-collective/types`.
- Produces: `WorkspaceDefinitionStore` with `list()`, `read(id)`, `save(definition)`, `delete(id)`; `validateWorkspaceDefinition(definition)`; error classes `WorkspaceNotFoundError`, `WorkspaceCapabilityError`, `WorkspaceForbiddenError`, `WorkspaceValidationError`, `WorkspaceConflictError`.

- [ ] **Step 1: Write the failing test**

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceDefinition } from '@legion-collective/types';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';

const base = (overrides: Partial<WorkspaceDefinition> = {}): WorkspaceDefinition => ({
  id: 'team',
  name: 'Team',
  lifecycle: 'persistent',
  spec: { path: 'team' },
  providers: { local: {} },
  defaultProvider: 'local',
  ...overrides,
});

describe('WorkspaceDefinitionStore', () => {
  let root: string;
  let store: WorkspaceDefinitionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-defs-'));
    store = new WorkspaceDefinitionStore(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('returns an empty list when the directory is missing', async () => {
    expect(await store.list()).toEqual([]);
  });

  it('saves, lists, reads, and deletes a definition', async () => {
    await store.save(base());
    expect(await store.list()).toEqual([base()]);
    expect(await store.read('team')).toEqual(base());
    await store.delete('team');
    expect(await store.read('team')).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('rejects an invalid id', async () => {
    await expect(store.save(base({ id: '../escape' }))).rejects.toThrow(
      'Invalid workspace definition id',
    );
  });

  it('rejects a defaultProvider that is not declared', async () => {
    await expect(store.save(base({ defaultProvider: 'docker' }))).rejects.toThrow(
      "defaultProvider 'docker' is not declared in providers",
    );
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/workspace/WorkspaceDefinitionStore.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the errors and store**

`packages/core/src/workspace/errors.ts`:

```ts
export class WorkspaceNotFoundError extends Error {
  readonly code = 'workspace_not_found';
  constructor(id: string) {
    super(`Workspace not found: ${id}`);
    this.name = 'WorkspaceNotFoundError';
  }
}

export class WorkspaceCapabilityError extends Error {
  readonly code = 'workspace_capability';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceCapabilityError';
  }
}

export class WorkspaceForbiddenError extends Error {
  readonly code = 'workspace_forbidden';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceForbiddenError';
  }
}

export class WorkspaceValidationError extends Error {
  readonly code = 'workspace_validation';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceValidationError';
  }
}

export class WorkspaceConflictError extends Error {
  readonly code = 'conflict';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceConflictError';
  }
}
```

`packages/core/src/workspace/WorkspaceDefinitionStore.ts`:

```ts
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkspaceAcl, WorkspaceDefinition } from '@legion-collective/types';
import { WorkspaceValidationError } from './errors.js';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function validateAcl(value: unknown, field: string): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkspaceValidationError(`${field} must be an object`);
  }
  const acl = value as WorkspaceAcl;
  for (const key of ['participants', 'groups'] as const) {
    const list = acl[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string' && entry.trim())) {
      throw new WorkspaceValidationError(`${field}.${key} must be an array of non-empty strings`);
    }
  }
}

export function validateWorkspaceDefinition(definition: WorkspaceDefinition): void {
  if (!ID_PATTERN.test(definition.id)) {
    throw new WorkspaceValidationError(`Invalid workspace definition id: ${definition.id}`);
  }
  if (!definition.name.trim()) {
    throw new WorkspaceValidationError('Workspace definition name must be non-empty');
  }
  if (definition.lifecycle !== 'persistent' && definition.lifecycle !== 'ephemeral') {
    throw new WorkspaceValidationError(`Invalid lifecycle: ${definition.lifecycle}`);
  }
  if (!definition.spec || typeof definition.spec !== 'object') {
    throw new WorkspaceValidationError('Workspace definition spec must be an object');
  }
  if (!definition.providers || typeof definition.providers !== 'object') {
    throw new WorkspaceValidationError('Workspace definition providers must be an object');
  }
  if (!(definition.defaultProvider in definition.providers)) {
    throw new WorkspaceValidationError(
      `defaultProvider '${definition.defaultProvider}' is not declared in providers`,
    );
  }
  validateAcl(definition.access, 'access');
  validateAcl(definition.manage, 'manage');
  for (const field of ['idleTimeoutMs', 'idleTeardownMs'] as const) {
    const value = definition[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new WorkspaceValidationError(`${field} must be a non-negative number or null`);
    }
  }
}

export class WorkspaceDefinitionStore {
  private readonly dir: string;

  constructor(private readonly collectiveRoot: string) {
    this.dir = join(collectiveRoot, '.legion', 'workspaces', 'definitions');
  }

  private file(id: string): string {
    if (!ID_PATTERN.test(id)) {
      throw new WorkspaceValidationError(`Invalid workspace definition id: ${id}`);
    }
    return join(this.dir, `${id}.json`);
  }

  async list(): Promise<WorkspaceDefinition[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const definitions: WorkspaceDefinition[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const definition = await this.read(name.slice(0, -5));
      if (definition) definitions.push(definition);
    }
    return definitions.sort((a, b) => a.id.localeCompare(b.id));
  }

  async read(id: string): Promise<WorkspaceDefinition | null> {
    let raw: string;
    try {
      raw = await readFile(this.file(id), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new WorkspaceValidationError(`Invalid JSON in workspace definition ${id}`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new WorkspaceValidationError(`Workspace definition ${id} must be a JSON object`);
    }
    const definition = parsed as WorkspaceDefinition;
    validateWorkspaceDefinition(definition);
    return definition;
  }

  async save(definition: WorkspaceDefinition): Promise<void> {
    validateWorkspaceDefinition(definition);
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file(definition.id), `${JSON.stringify(definition, null, 2)}\n`, 'utf8');
  }

  async delete(id: string): Promise<void> {
    await rm(this.file(id), { force: true });
  }
}
```

- [ ] **Step 4: Run the test**

Run: `npx vitest run packages/core/src/workspace/WorkspaceDefinitionStore.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/workspace
git commit -m "feat(core): add workspace definition store"
```

---

### Task 3: Workspace instance store

**Files:**

- Create: `packages/core/src/workspace/WorkspaceInstanceStore.ts`
- Test: `packages/core/src/workspace/WorkspaceInstanceStore.test.ts`

**Interfaces:**

- Consumes: `Storage` from `../storage/Storage.js`, `WorkspaceInstance` from types.
- Produces: `WorkspaceInstanceStore` with `list()`, `get(id)`, `save(instance)`, `delete(id)`.

- [ ] **Step 1: Write the failing test**

```ts
import type { WorkspaceInstance } from '@legion-collective/types';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';

const instance = (id: string): WorkspaceInstance => ({
  id,
  definitionId: 'team',
  provider: 'local',
  state: 'running',
  creatorId: 'alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  providerState: { path: '/tmp/team' },
});

describe('WorkspaceInstanceStore', () => {
  it('round-trips instances through storage', async () => {
    const store = new WorkspaceInstanceStore(new MemoryStorage());
    expect(await store.list()).toEqual([]);
    await store.save(instance('ws-1'));
    expect(await store.get('ws-1')).toEqual(instance('ws-1'));
    expect(await store.list()).toEqual([instance('ws-1')]);
    await store.delete('ws-1');
    expect(await store.get('ws-1')).toBeNull();
    expect(await store.list()).toEqual([]);
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/workspace/WorkspaceInstanceStore.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the store**

```ts
import type { WorkspaceInstance } from '@legion-collective/types';
import type { Storage } from '../storage/Storage.js';

export class WorkspaceInstanceStore {
  private readonly storage: Storage;

  constructor(storage: Storage) {
    this.storage = storage.scope('workspaces/instances');
  }

  async list(): Promise<WorkspaceInstance[]> {
    const ids = await this.storage.list('');
    const instances: WorkspaceInstance[] = [];
    for (const id of ids) {
      const instance = await this.storage.readJson<WorkspaceInstance>(id);
      if (instance) instances.push(instance);
    }
    return instances.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<WorkspaceInstance | null> {
    return this.storage.readJson<WorkspaceInstance>(id);
  }

  async save(instance: WorkspaceInstance): Promise<void> {
    await this.storage.writeJson(instance.id, instance);
  }

  async delete(id: string): Promise<void> {
    await this.storage.delete(id);
  }
}
```

- [ ] **Step 4: Run the test**

Run: `npx vitest run packages/core/src/workspace/WorkspaceInstanceStore.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/workspace
git commit -m "feat(core): add storage-backed workspace instance store"
```

### Task 4: Local filesystem session

**Files:**

- Create: `packages/core/src/workspace/providers/LocalWorkspaceProvider.ts`
- Test: `packages/core/src/workspace/providers/LocalWorkspaceProvider.test.ts`

**Interfaces:**

- Consumes: `WorkspaceProvider`, `WorkspaceSession`, `WorkspaceFs`, `WorkspaceInstance`, `WorkspaceDefinition` from types; `WorkspaceCapabilityError`, `WorkspaceConflictError` from `../errors.js`.
- Produces: `LocalWorkspaceProvider` (constructor `(name: string, deps: { collectiveRoot: string; processManager?: ProcessManager })`), `LocalWorkspaceSession` (constructor `(instanceId: string, rootPath: string, processManager?: ProcessManager)`).

- [ ] **Step 1: Write the failing test**

```ts
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceDefinition, WorkspaceInstance } from '@legion-collective/types';
import { LocalWorkspaceProvider } from './LocalWorkspaceProvider.js';

describe('LocalWorkspaceProvider', () => {
  let root: string;
  let provider: LocalWorkspaceProvider;
  let instance: WorkspaceInstance;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-local-'));
    provider = new LocalWorkspaceProvider('local', { collectiveRoot: root });
    instance = {
      id: 'ws-1',
      definitionId: 'team',
      provider: 'local',
      state: 'running',
      creatorId: 'alice',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      providerState: { path: root },
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('advertises a static local provider', () => {
    expect(provider.capabilities).toMatchObject({
      static: true,
      create: false,
      destroy: false,
      start: false,
      stop: false,
      fs: true,
      exec: true,
    });
  });

  it('lists one instance rooted at the definition path', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
    };
    const refs = await provider.list(definition);
    expect(refs).toEqual([{ state: 'running', providerState: { path: join(root, 'team') } }]);
  });

  it('reads, writes, lists, and deletes workspace-relative paths', async () => {
    const session = await provider.open(instance);
    const written = await session.fs.write('a/b.txt', 'hello');
    expect(written.created).toBe(true);
    expect((await session.fs.read('a/b.txt')).data.toString()).toBe('hello');
    expect((await session.fs.list('.')).map((entry) => entry.name)).toContain('a');
    expect((await session.fs.stat('a/b.txt')).type).toBe('file');
    await session.fs.rename('a/b.txt', 'a/c.txt');
    await session.fs.delete('a/c.txt');
    await expect(session.fs.read('a/c.txt')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects paths outside the workspace root', async () => {
    const session = await provider.open(instance);
    await expect(session.fs.read('../escape')).rejects.toThrow('outside workspace');
  });

  it('supports revision-safe writes', async () => {
    const session = await provider.open(instance);
    await session.fs.write('note.txt', 'one');
    const revision = await session.fs.revision!('note.txt');
    await session.fs.conditionalWrite!('note.txt', 'two', revision);
    expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('two');
    await expect(session.fs.conditionalWrite!('note.txt', 'three', revision)).rejects.toMatchObject(
      {
        code: 'conflict',
      },
    );
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/workspace/providers/LocalWorkspaceProvider.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the provider and session**

```ts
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
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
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

class LocalWorkspaceFs implements WorkspaceFs {
  constructor(private readonly root: string) {}

  private resolve(path: string): string {
    const resolved = isAbsolute(path) ? normalize(path) : normalize(join(this.root, path));
    const rel = relative(this.root, resolved);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new WorkspaceCapabilityError(`Invalid path (outside workspace): ${path}`);
    }
    return resolved;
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
  ) {}

  private cwd(cwd?: string): string {
    if (!cwd) return this.root;
    return isAbsolute(cwd) ? cwd : resolve(this.root, cwd);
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
      ? new LocalWorkspaceExec(instanceId, rootPath, processManager)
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

  private resolvePath(definition: WorkspaceDefinition): string {
    const configured = definition.spec.path;
    if (!configured) return resolve(this.deps.collectiveRoot);
    return isAbsolute(configured)
      ? resolve(configured)
      : resolve(this.deps.collectiveRoot, configured);
  }

  async list(definition: WorkspaceDefinition): Promise<ProviderInstanceRef[]> {
    return [{ state: 'running', providerState: { path: this.resolvePath(definition) } }];
  }

  async open(instance: WorkspaceInstance): Promise<WorkspaceSession> {
    const path =
      typeof instance.providerState?.path === 'string'
        ? instance.providerState.path
        : resolve(this.deps.collectiveRoot);
    return new LocalWorkspaceSession(instance.id, path, this.deps.processManager);
  }
}
```

- [ ] **Step 4: Run the test**

Run: `npx vitest run packages/core/src/workspace/providers/LocalWorkspaceProvider.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/workspace/providers
git commit -m "feat(core): add local workspace provider and fs session"
```

---

### Task 5: Local exec session and process workspace IDs

**Files:**

- Modify: `packages/types/src/process.ts`
- Modify: `packages/core/src/process/ProcessManager.ts`
- Test: `packages/core/src/workspace/providers/LocalWorkspaceExec.test.ts`

**Interfaces:**

- Consumes: `ProcessManager`, `MemoryStorage`, `LocalWorkspaceProvider`.
- Produces: `ProcessMeta.workspaceId?`, `ProcessHandle.workspaceId?`, `SpawnConfig.workspaceId?`; local `WorkspaceExec` operations.

- [ ] **Step 1: Write the failing test**

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceInstance } from '@legion-collective/types';
import { ProcessManager } from '../../../process/ProcessManager.js';
import { MemoryStorage } from '../../../storage/MemoryStorage.js';
import { LocalWorkspaceProvider } from './LocalWorkspaceProvider.js';

describe('local workspace exec', () => {
  let root: string;
  let processManager: ProcessManager;
  let instance: WorkspaceInstance;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-exec-'));
    processManager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
    instance = {
      id: 'ws-1',
      definitionId: 'team',
      provider: 'local',
      state: 'running',
      creatorId: 'alice',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      providerState: { path: root },
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('executes synchronously with the session root as cwd', async () => {
    const provider = new LocalWorkspaceProvider('local', { collectiveRoot: root, processManager });
    const session = await provider.open(instance);
    const result = await session.exec!.exec('printf', {
      args: ['hello'],
      participantId: 'alice',
    });
    expect(result.stdout).toBe('hello');
    expect(result.exitCode).toBe(0);
  });

  it('tags long-running process handles with the workspace id', async () => {
    const provider = new LocalWorkspaceProvider('local', { collectiveRoot: root, processManager });
    const session = await provider.open(instance);
    const handle = await session.exec!.start('sleep', {
      args: ['0.05'],
      participantId: 'alice',
    });
    expect(handle.workspaceId).toBe('ws-1');
    await session.exec!.stop(handle.id);
  });

  it('lists only handles for its workspace', async () => {
    const provider = new LocalWorkspaceProvider('local', { collectiveRoot: root, processManager });
    const session = await provider.open(instance);
    await session.exec!.start('sleep', { args: ['0.05'], participantId: 'alice' });
    const handles = await session.exec!.list!();
    expect(handles.length).toBe(1);
    expect(handles[0].workspaceId).toBe('ws-1');
    await session.exec!.stop(handles[0].id);
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/workspace/providers/LocalWorkspaceExec.test.ts`
Expected: FAIL — `workspaceId` does not exist on `ProcessHandle` / `SpawnConfig`.

- [ ] **Step 3: Add `workspaceId` to process types**

In `packages/types/src/process.ts`:

```ts
export interface ProcessMeta {
  // ...existing fields...
  workspaceId?: string;
}

export interface ProcessHandle {
  // ...existing fields...
  workspaceId?: string;
}

export interface SpawnConfig {
  // ...existing fields...
  workspaceId?: string;
}
```

- [ ] **Step 4: Propagate `workspaceId` in `ProcessManager`**

In `packages/core/src/process/ProcessManager.ts`:

```ts
private toHandle(meta: ProcessMeta): ProcessHandle {
  return {
    id: meta.id,
    name: meta.name,
    command: meta.command,
    args: meta.args,
    cwd: meta.cwd,
    tty: meta.tty,
    shell: meta.shell,
    startedAt: meta.startedAt,
    startedByParticipantId: meta.startedByParticipantId,
    pid: meta.pid,
    status: meta.status,
    exitCode: meta.exitCode,
    exitedAt: meta.exitedAt,
    workspaceId: meta.workspaceId,
  };
}
```

In `start()`:

```ts
const meta: ProcessMeta = {
  id,
  name: config.name,
  command: config.command,
  args,
  cwd,
  tty,
  shell,
  startedAt: nowIso(),
  startedByParticipantId,
  pid: 0,
  status: 'starting',
  exitCode: null,
  exitedAt: null,
  workspaceId: config.workspaceId,
};
```

- [ ] **Step 5: Run the test**

Run: `npx vitest run packages/core/src/workspace/providers/LocalWorkspaceExec.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/types/src/process.ts packages/core/src/process/ProcessManager.ts packages/core/src/workspace/providers
git commit -m "feat(core): route local exec through workspace sessions"
```

### Task 6: In-memory provider for ephemeral lifecycle tests

**Files:**

- Create: `packages/core/src/workspace/providers/InMemoryWorkspaceProvider.ts`
- Test: `packages/core/src/workspace/providers/InMemoryWorkspaceProvider.test.ts`

**Interfaces:**

- Consumes: `WorkspaceProvider`, `WorkspaceDefinition`, `WorkspaceInstance`, `WorkspaceSession`, `WorkspaceFs`, `WorkspaceExec`.
- Produces: `InMemoryWorkspaceProvider` with full create/destroy/start/stop capabilities.

- [ ] **Step 1: Write the failing test**

```ts
import type { WorkspaceDefinition, WorkspaceInstance } from '@legion-collective/types';
import { InMemoryWorkspaceProvider } from './InMemoryWorkspaceProvider.js';

const definition: WorkspaceDefinition = {
  id: 'sandbox',
  name: 'Sandbox',
  lifecycle: 'ephemeral',
  spec: {},
  providers: { memory: {} },
  defaultProvider: 'memory',
};

const instance = (id: string): WorkspaceInstance => ({
  id,
  definitionId: 'sandbox',
  provider: 'memory',
  state: 'stopped',
  creatorId: 'alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  providerState: { memoryId: 'm-1' },
});

describe('InMemoryWorkspaceProvider', () => {
  it('creates a provider state handle', async () => {
    const provider = new InMemoryWorkspaceProvider('memory');
    const ref = await provider.create!(definition, { creatorId: 'alice' });
    expect(ref.state).toBe('stopped');
    expect(typeof ref.providerState?.memoryId).toBe('string');
  });

  it('starts, opens, and stops a session', async () => {
    const provider = new InMemoryWorkspaceProvider('memory');
    const ref = await provider.create!(definition, { creatorId: 'alice' });
    const record = instance('ws-1');
    record.providerState = ref.providerState;
    await provider.start!(record);
    const session = await provider.open(record);
    expect(session.capabilities.exec).toBe(true);
    await session.fs.write('note.txt', 'hi');
    expect((await session.fs.read('note.txt')).data.toString()).toBe('hi');
    await provider.stop!(record);
    await provider.destroy!(record);
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/workspace/providers/InMemoryWorkspaceProvider.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the provider**

```ts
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
  interactive: true,
  tty: false,
};

const sessionCapabilities: WorkspaceSessionCapabilities = {
  fs: true,
  exec: true,
  interactive: true,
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
```

- [ ] **Step 4: Run the test**

Run: `npx vitest run packages/core/src/workspace/providers/InMemoryWorkspaceProvider.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/workspace/providers
git commit -m "feat(core): add in-memory workspace provider for ephemeral lifecycle"
```

---

### Task 7: Workspace registry resolution and ACL

**Files:**

- Create: `packages/core/src/workspace/WorkspaceRegistry.ts`
- Test: `packages/core/src/workspace/WorkspaceRegistry.test.ts`

**Interfaces:**

- Consumes: `WorkspaceDefinitionStore`, `WorkspaceInstanceStore`, `WorkspaceProvider`, `EventBus`, `workspaceAclAllows`.
- Produces: `WorkspaceRegistry` with `load()`, `registerProvider()`, `listDefinitions()`, `getDefinition()`, `listInstances()`, `resolve()`, `describeDefault()`, `reconcile()`, `close()`.

- [ ] **Step 1: Write the failing test**

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ParticipantConfig, WorkspaceDefinition } from '@legion-collective/types';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { LocalWorkspaceProvider } from './providers/LocalWorkspaceProvider.js';
import { WorkspaceRegistry } from './WorkspaceRegistry.js';

const participant = (overrides: Partial<ParticipantConfig> = {}): ParticipantConfig =>
  ({
    id: 'alice',
    name: 'Alice',
    type: 'user',
    tools: {},
    groups: ['eng'],
    ...overrides,
  }) as ParticipantConfig;

describe('WorkspaceRegistry resolution', () => {
  let root: string;
  let registry: WorkspaceRegistry;
  let definitions: WorkspaceDefinitionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-registry-'));
    definitions = new WorkspaceDefinitionStore(root);
    registry = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions,
      instances: new WorkspaceInstanceStore(new MemoryStorage()),
      providers: new Map(),
    });
    registry.registerProvider(new LocalWorkspaceProvider('local', { collectiveRoot: root }));
    await registry.load();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('falls back to the collective local session', async () => {
    const session = await registry.resolve(participant());
    expect(session.instanceId).toBe('collective-local');
    expect(session.rootPath).toBe(root);
  });

  it('resolves a legacy participant workspaceRoot to a transient local session', async () => {
    const session = await registry.resolve(participant({ workspaceRoot: 'projects/a' }));
    expect(session.instanceId).toBe(`legacy:${join(root, 'projects/a')}`);
    expect(session.rootPath).toBe(join(root, 'projects/a'));
  });

  it('resolves a legacy collective workspaceRoot when the participant has none', async () => {
    const legacy = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions,
      instances: new WorkspaceInstanceStore(new MemoryStorage()),
      providers: new Map(),
      legacyWorkspaceRoot: 'shared',
    });
    legacy.registerProvider(new LocalWorkspaceProvider('local', { collectiveRoot: root }));
    await legacy.load();
    const session = await legacy.resolve(participant());
    expect(session.rootPath).toBe(join(root, 'shared'));
  });

  it('treats an inaccessible explicit default as not found, not as a fallback', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
      access: { participants: ['bob'] },
    };
    await definitions.save(definition);
    await registry.load();
    const instance = (await registry.listInstances('team', participant({ id: 'bob' })))[0];
    await expect(
      registry.resolve(participant({ defaultWorkspace: instance.id })),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });
  });

  it('resolves a definition alias when it has exactly one accessible instance', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
    };
    await definitions.save(definition);
    await registry.load();
    const session = await registry.resolve(participant(), 'team');
    expect(session.rootPath).toBe(join(root, 'team'));
  });

  it('matches a group ACL', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
      access: { groups: ['eng'] },
    };
    await definitions.save(definition);
    await registry.load();
    await expect(registry.resolve(participant(), 'team')).resolves.toBeDefined();
  });

  it('hides a workspace from a participant outside its ACL', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
      access: { participants: ['bob'] },
    };
    await definitions.save(definition);
    await registry.load();
    await expect(registry.resolve(participant(), 'team')).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/workspace/WorkspaceRegistry.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the registry (resolution half)**

```ts
import { isAbsolute, resolve } from 'node:path';
import type {
  ParticipantConfig,
  WorkspaceDefaultDescription,
  WorkspaceDefinition,
  WorkspaceInstance,
  WorkspaceProvider,
  WorkspaceSession,
} from '@legion-collective/types';
import { workspaceAclAllows } from '@legion-collective/types';
import type { EventBus } from '../events/EventBus.js';
import { nowIso } from '../util/ids.js';
import type { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import type { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { WorkspaceCapabilityError, WorkspaceNotFoundError } from './errors.js';

export interface WorkspaceRegistryDeps {
  collectiveRoot: string;
  definitions: WorkspaceDefinitionStore;
  instances: WorkspaceInstanceStore;
  providers: Map<string, WorkspaceProvider>;
  legacyWorkspaceRoot?: string;
  eventBus?: EventBus;
}

const COLLECTIVE_DEFINITION_ID = 'collective';
const COLLECTIVE_INSTANCE_ID = 'collective-local';

export class WorkspaceRegistry {
  private readonly definitions = new Map<string, WorkspaceDefinition>();
  private readonly instances = new Map<string, WorkspaceInstance>();
  private readonly providers: Map<string, WorkspaceProvider>;
  private readonly sessions = new Map<
    string,
    { state: WorkspaceInstance['state']; session: WorkspaceSession }
  >();
  private readonly collectiveDefinition: WorkspaceDefinition;
  private readonly collectiveInstance: WorkspaceInstance;

  constructor(private readonly deps: WorkspaceRegistryDeps) {
    this.providers = deps.providers;
    const now = nowIso();
    this.collectiveDefinition = {
      id: COLLECTIVE_DEFINITION_ID,
      name: 'Collective',
      lifecycle: 'persistent',
      spec: { path: '.' },
      providers: { local: {} },
      defaultProvider: 'local',
    };
    this.collectiveInstance = {
      id: COLLECTIVE_INSTANCE_ID,
      definitionId: COLLECTIVE_DEFINITION_ID,
      provider: 'local',
      state: 'running',
      creatorId: 'system',
      createdAt: now,
      updatedAt: now,
      providerState: { path: resolve(deps.collectiveRoot) },
    };
    this.definitions.set(COLLECTIVE_DEFINITION_ID, this.collectiveDefinition);
    this.instances.set(COLLECTIVE_INSTANCE_ID, this.collectiveInstance);
  }

  registerProvider(provider: WorkspaceProvider): void {
    this.providers.set(provider.name, provider);
  }

  async load(): Promise<void> {
    for (const definition of await this.deps.definitions.list()) {
      this.definitions.set(definition.id, definition);
    }
    for (const instance of await this.deps.instances.list()) {
      this.instances.set(instance.id, instance);
    }
    await this.reconcile();
  }

  async reconcile(): Promise<void> {
    for (const instance of this.instances.values()) {
      if (instance.id === COLLECTIVE_INSTANCE_ID) continue;
      if (instance.state === 'creating' || instance.state === 'destroying') {
        instance.state = 'error';
        instance.error = `Interrupted while ${instance.state}`;
        instance.updatedAt = nowIso();
        await this.deps.instances.save(instance);
        continue;
      }
      if (instance.state !== 'running') continue;
      const provider = this.providers.get(instance.provider);
      if (!provider) {
        instance.state = 'error';
        instance.error = `Provider '${instance.provider}' is not registered`;
        instance.updatedAt = nowIso();
        await this.deps.instances.save(instance);
        continue;
      }
      try {
        await provider.open(instance);
      } catch (err) {
        instance.state = provider.capabilities.start ? 'stopped' : 'error';
        instance.error = err instanceof Error ? err.message : String(err);
        instance.updatedAt = nowIso();
        await this.deps.instances.save(instance);
      }
    }
  }

  private definitionFor(instance: WorkspaceInstance): WorkspaceDefinition | undefined {
    return this.definitions.get(instance.definitionId);
  }

  private visible(
    definition: WorkspaceDefinition | undefined,
    participant: ParticipantConfig,
  ): definition is WorkspaceDefinition {
    return !!definition && workspaceAclAllows(definition.access, participant);
  }

  async listDefinitions(participant: ParticipantConfig): Promise<WorkspaceDefinition[]> {
    return [...this.definitions.values()]
      .filter((definition) => this.visible(definition, participant))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async getDefinition(
    id: string,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition | undefined> {
    const definition = this.definitions.get(id);
    return this.visible(definition, participant) ? definition : undefined;
  }

  async listInstances(
    definitionId: string,
    participant: ParticipantConfig,
  ): Promise<WorkspaceInstance[]> {
    const definition = this.definitions.get(definitionId);
    if (!this.visible(definition, participant)) return [];
    return [...this.instances.values()]
      .filter((instance) => instance.definitionId === definitionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  private instanceFor(definitionId: string): WorkspaceInstance | undefined {
    return [...this.instances.values()].find((instance) => instance.definitionId === definitionId);
  }

  private async open(instance: WorkspaceInstance): Promise<WorkspaceSession> {
    const provider = this.providers.get(instance.provider);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
    }
    const cached = this.sessions.get(instance.id);
    if (cached && cached.state === instance.state) return cached.session;
    const session = await provider.open(instance);
    this.sessions.set(instance.id, { state: instance.state, session });
    return session;
  }

  private async ensureRunning(
    instance: WorkspaceInstance,
    definition: WorkspaceDefinition,
  ): Promise<void> {
    if (instance.state === 'running') return;
    const provider = this.providers.get(instance.provider);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
    }
    if (
      instance.state === 'stopped' &&
      definition.autoStart !== false &&
      provider.capabilities.start
    ) {
      await provider.start?.(instance);
      instance.state = 'running';
      instance.updatedAt = nowIso();
      await this.deps.instances.save(instance);
      this.deps.eventBus?.emit('workspace:instance-started', {
        definitionId: definition.id,
        instanceId: instance.id,
        state: instance.state,
      });
      return;
    }
    throw new WorkspaceCapabilityError(`Workspace instance '${instance.id}' is ${instance.state}`);
  }

  async resolve(participant: ParticipantConfig, requested?: string): Promise<WorkspaceSession> {
    const instance = await this.selectInstance(participant, requested);
    const definition = this.definitionFor(instance);
    if (!definition) throw new WorkspaceNotFoundError(requested ?? instance.id);
    await this.ensureRunning(instance, definition);
    instance.lastUsedAt = nowIso();
    return this.open(instance);
  }

  private async selectInstance(
    participant: ParticipantConfig,
    requested?: string,
  ): Promise<WorkspaceInstance> {
    if (requested) {
      const instance = this.instances.get(requested);
      if (instance) {
        if (!this.visible(this.definitionFor(instance), participant)) {
          throw new WorkspaceNotFoundError(requested);
        }
        return instance;
      }
      const definition = this.definitions.get(requested);
      if (!definition || !this.visible(definition, participant)) {
        throw new WorkspaceNotFoundError(requested);
      }
      const candidates = [...this.instances.values()].filter(
        (candidate) => candidate.definitionId === definition.id,
      );
      if (candidates.length === 1) return candidates[0];
      if (candidates.length === 0) throw new WorkspaceNotFoundError(requested);
      throw new WorkspaceCapabilityError(
        `Workspace definition '${requested}' has multiple instances; specify an instance id`,
      );
    }

    if (participant.defaultWorkspace) {
      const instance = this.instances.get(participant.defaultWorkspace);
      if (!instance) throw new WorkspaceNotFoundError(participant.defaultWorkspace);
      if (!this.visible(this.definitionFor(instance), participant)) {
        throw new WorkspaceNotFoundError(participant.defaultWorkspace);
      }
      return instance;
    }

    if (participant.workspaceRoot) return this.legacyInstance(participant.workspaceRoot);
    if (this.deps.legacyWorkspaceRoot) {
      return this.legacyInstance(this.deps.legacyWorkspaceRoot);
    }
    return this.collectiveInstance;
  }

  private legacyInstance(path: string): WorkspaceInstance {
    const absolute = isAbsolute(path) ? resolve(path) : resolve(this.deps.collectiveRoot, path);
    return {
      id: `legacy:${absolute}`,
      definitionId: COLLECTIVE_DEFINITION_ID,
      provider: 'local',
      state: 'running',
      creatorId: 'system',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      providerState: { path: absolute },
    };
  }

  async describeDefault(participant: ParticipantConfig): Promise<WorkspaceDefaultDescription> {
    const session = await this.resolve(participant);
    const instance = this.instances.get(session.instanceId);
    return {
      instanceId: session.instanceId,
      definitionId: instance?.definitionId,
      rootPath: session.rootPath,
      legacy: !instance,
    };
  }

  async close(): Promise<void> {
    this.sessions.clear();
  }
}
```

- [ ] **Step 4: Run the test**

Run: `npx vitest run packages/core/src/workspace/WorkspaceRegistry.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/workspace
git commit -m "feat(core): add workspace registry resolution and ACL"
```

### Task 8: Workspace registry lifecycle

**Files:**

- Modify: `packages/core/src/workspace/WorkspaceRegistry.ts`
- Test: `packages/core/src/workspace/WorkspaceRegistry.lifecycle.test.ts`

**Interfaces:**

- Consumes: `validateWorkspaceDefinition`, `WorkspaceForbiddenError`, `WorkspaceValidationError`, `createId`, `workspaceAclAllows`.
- Produces: `createDefinition`, `modifyDefinition`, `deleteDefinition`, `createInstance`, `destroyInstance`, `startInstance`, `stopInstance`; `WorkspaceRegistry implements WorkspaceRegistryLike`.

- [ ] **Step 1: Write the failing test**

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ParticipantConfig, WorkspaceDefinition } from '@legion-collective/types';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { InMemoryWorkspaceProvider } from './providers/InMemoryWorkspaceProvider.js';
import { LocalWorkspaceProvider } from './providers/LocalWorkspaceProvider.js';
import { WorkspaceRegistry } from './WorkspaceRegistry.js';

const participant = (overrides: Partial<ParticipantConfig> = {}): ParticipantConfig =>
  ({ id: 'alice', name: 'Alice', type: 'user', tools: {}, ...overrides }) as ParticipantConfig;

const persistent = (overrides: Partial<WorkspaceDefinition> = {}): WorkspaceDefinition => ({
  id: 'team',
  name: 'Team',
  lifecycle: 'persistent',
  spec: { path: 'team' },
  providers: { local: {} },
  defaultProvider: 'local',
  ...overrides,
});

const ephemeral = (overrides: Partial<WorkspaceDefinition> = {}): WorkspaceDefinition => ({
  id: 'sandbox',
  name: 'Sandbox',
  lifecycle: 'ephemeral',
  spec: {},
  providers: { memory: {} },
  defaultProvider: 'memory',
  ...overrides,
});

describe('WorkspaceRegistry lifecycle', () => {
  let root: string;
  let registry: WorkspaceRegistry;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-lifecycle-'));
    registry = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions: new WorkspaceDefinitionStore(root),
      instances: new WorkspaceInstanceStore(new MemoryStorage()),
      providers: new Map(),
    });
    registry.registerProvider(new LocalWorkspaceProvider('local', { collectiveRoot: root }));
    registry.registerProvider(new InMemoryWorkspaceProvider('memory'));
    await registry.load();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates a persistent definition with one running local instance', async () => {
    await registry.createDefinition(persistent(), participant());
    const instances = await registry.listInstances('team', participant());
    expect(instances).toHaveLength(1);
    expect(instances[0].state).toBe('running');
    expect(instances[0].provider).toBe('local');
  });

  it('creates an ephemeral definition with no instances', async () => {
    await registry.createDefinition(ephemeral(), participant());
    expect(await registry.listInstances('sandbox', participant())).toEqual([]);
  });

  it('runs the full ephemeral lifecycle', async () => {
    await registry.createDefinition(ephemeral(), participant());
    const created = await registry.createInstance('sandbox', participant());
    expect(created.state).toBe('stopped');
    const started = await registry.startInstance(created.id, participant());
    expect(started.state).toBe('running');
    const stopped = await registry.stopInstance(created.id, participant());
    expect(stopped.state).toBe('stopped');
    await registry.destroyInstance(created.id, participant());
    expect(await registry.listInstances('sandbox', participant())).toEqual([]);
  });

  it('rejects start/stop on a static local provider', async () => {
    await registry.createDefinition(persistent(), participant());
    const [instance] = await registry.listInstances('team', participant());
    await expect(registry.startInstance(instance.id, participant())).rejects.toMatchObject({
      code: 'workspace_capability',
    });
    await expect(registry.stopInstance(instance.id, participant())).rejects.toMatchObject({
      code: 'workspace_capability',
    });
  });

  it('requires manage rights for instance creation', async () => {
    await registry.createDefinition(
      ephemeral({ manage: { participants: ['bob'] } }),
      participant(),
    );
    await expect(registry.createInstance('sandbox', participant())).rejects.toMatchObject({
      code: 'workspace_forbidden',
    });
  });

  it('rejects a second instance for a persistent definition', async () => {
    await registry.createDefinition(persistent(), participant());
    await expect(registry.createInstance('team', participant())).rejects.toMatchObject({
      code: 'workspace_capability',
    });
  });

  it('deletes a definition and its instances', async () => {
    await registry.createDefinition(ephemeral(), participant());
    const instance = await registry.createInstance('sandbox', participant());
    await registry.deleteDefinition('sandbox', participant());
    expect(await registry.getDefinition('sandbox', participant())).toBeUndefined();
    expect(await registry.listInstances('sandbox', participant())).toEqual([]);
    expect(instance.id).toBeDefined();
  });

  it('rejects the reserved collective id', async () => {
    await expect(
      registry.createDefinition(persistent({ id: 'collective' }), participant()),
    ).rejects.toMatchObject({ code: 'workspace_validation' });
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/workspace/WorkspaceRegistry.lifecycle.test.ts`
Expected: FAIL — `createDefinition` is not a function.

- [ ] **Step 3: Add lifecycle methods to `WorkspaceRegistry`**

Change the class declaration to `implements WorkspaceRegistryLike`, import the new types/helpers, and add:

```ts
import type {
  CreateOpts,
  ParticipantConfig,
  ProviderInstanceRef,
  WorkspaceDefaultDescription,
  WorkspaceDefinition,
  WorkspaceInstance,
  WorkspaceProvider,
  WorkspaceRegistryLike,
  WorkspaceSession,
} from '@legion-collective/types';
import { createId, nowIso } from '../util/ids.js';
import { validateWorkspaceDefinition } from './WorkspaceDefinitionStore.js';
import {
  WorkspaceCapabilityError,
  WorkspaceForbiddenError,
  WorkspaceNotFoundError,
  WorkspaceValidationError,
} from './errors.js';

async createDefinition(
  definition: WorkspaceDefinition,
  participant: ParticipantConfig,
): Promise<WorkspaceDefinition> {
  if (definition.id === COLLECTIVE_DEFINITION_ID) {
    throw new WorkspaceValidationError(`'${COLLECTIVE_DEFINITION_ID}' is reserved`);
  }
  validateWorkspaceDefinition(definition);
  if (definition.lifecycle === 'ephemeral') {
    const hasCreate = Object.keys(definition.providers).some(
      (name) => this.providers.get(name)?.capabilities.create,
    );
    if (!hasCreate) {
      throw new WorkspaceCapabilityError(
        'ephemeral definitions require a provider with create capability',
      );
    }
  }
  await this.deps.definitions.save(definition);
  this.definitions.set(definition.id, definition);
  if (definition.lifecycle === 'persistent') {
    await this.createInstanceInternal(definition, participant.id);
  }
  this.deps.eventBus?.emit('workspace:definition-changed', {
    definitionId: definition.id,
  });
  return definition;
}

async modifyDefinition(
  id: string,
  patch: Partial<WorkspaceDefinition>,
  _participant: ParticipantConfig,
): Promise<WorkspaceDefinition> {
  const definition = this.definitions.get(id);
  if (!definition) throw new WorkspaceNotFoundError(id);
  if (id === COLLECTIVE_DEFINITION_ID) {
    throw new WorkspaceValidationError(`'${COLLECTIVE_DEFINITION_ID}' is reserved`);
  }
  const next = { ...definition, ...patch, id: definition.id };
  validateWorkspaceDefinition(next);
  await this.deps.definitions.save(next);
  this.definitions.set(id, next);
  this.deps.eventBus?.emit('workspace:definition-changed', { definitionId: id });
  return next;
}

async deleteDefinition(id: string, _participant: ParticipantConfig): Promise<void> {
  const definition = this.definitions.get(id);
  if (!definition) throw new WorkspaceNotFoundError(id);
  if (id === COLLECTIVE_DEFINITION_ID) {
    throw new WorkspaceValidationError(`'${COLLECTIVE_DEFINITION_ID}' is reserved`);
  }
  for (const instance of [...this.instances.values()]) {
    if (instance.definitionId !== id) continue;
    const provider = this.providers.get(instance.provider);
    if (provider?.capabilities.destroy) {
      await provider.destroy?.(instance).catch(() => undefined);
    }
    this.instances.delete(instance.id);
    this.sessions.delete(instance.id);
    this.deps.eventBus?.emit('workspace:instance-destroyed', {
      definitionId: id,
      instanceId: instance.id,
      state: 'destroyed',
    });
  }
  await this.deps.definitions.delete(id);
  this.definitions.delete(id);
  this.deps.eventBus?.emit('workspace:definition-changed', { definitionId: id });
}

async createInstance(
  definitionId: string,
  participant: ParticipantConfig,
  opts?: { provider?: string; label?: string },
): Promise<WorkspaceInstance> {
  const definition = this.definitions.get(definitionId);
  if (!definition) throw new WorkspaceNotFoundError(definitionId);
  if (!workspaceAclAllows(definition.manage, participant)) {
    throw new WorkspaceForbiddenError(
      `Participant '${participant.id}' cannot manage workspace '${definitionId}'`,
    );
  }
  return this.createInstanceInternal(definition, participant.id, opts);
}

private async createInstanceInternal(
  definition: WorkspaceDefinition,
  creatorId: string,
  opts?: { provider?: string; label?: string },
): Promise<WorkspaceInstance> {
  const providerName = opts?.provider ?? definition.defaultProvider;
  if (!(providerName in definition.providers)) {
    throw new WorkspaceValidationError(
      `Provider '${providerName}' is not declared in workspace '${definition.id}'`,
    );
  }
  const provider = this.providers.get(providerName);
  if (!provider) {
    throw new WorkspaceCapabilityError(`Provider '${providerName}' is not registered`);
  }
  if (definition.lifecycle === 'persistent' && this.instanceFor(definition.id)) {
    throw new WorkspaceCapabilityError(
      `Persistent definition '${definition.id}' already has an instance`,
    );
  }

  let ref: ProviderInstanceRef;
  if (provider.capabilities.create) {
    ref = await provider.create!(definition, { creatorId, label: opts?.label });
  } else if (provider.capabilities.static) {
    const refs = (await provider.list?.(definition)) ?? [];
    if (refs.length === 0) {
      throw new WorkspaceCapabilityError(`Provider '${providerName}' returned no instance`);
    }
    ref = refs[0];
  } else {
    throw new WorkspaceCapabilityError(
      `Provider '${providerName}' cannot create instances`,
    );
  }

  const now = nowIso();
  const instance: WorkspaceInstance = {
    id: createId('ws'),
    definitionId: definition.id,
    provider: providerName,
    label: opts?.label ?? ref.label,
    state: ref.state ?? (provider.capabilities.static ? 'running' : 'stopped'),
    creatorId,
    createdAt: now,
    updatedAt: now,
    providerState: ref.providerState,
  };
  await this.deps.instances.save(instance);
  this.instances.set(instance.id, instance);
  this.deps.eventBus?.emit('workspace:instance-created', {
    definitionId: definition.id,
    instanceId: instance.id,
    state: instance.state,
  });
  return instance;
}

async destroyInstance(instanceId: string, participant: ParticipantConfig): Promise<void> {
  const instance = this.instances.get(instanceId);
  if (!instance) throw new WorkspaceNotFoundError(instanceId);
  const definition = this.definitionFor(instance);
  if (!definition) throw new WorkspaceNotFoundError(instanceId);
  if (!workspaceAclAllows(definition.manage, participant)) {
    throw new WorkspaceForbiddenError(
      `Participant '${participant.id}' cannot manage workspace '${definition.id}'`,
    );
  }
  const provider = this.providers.get(instance.provider);
  if (!provider) {
    throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
  }
  if (provider.capabilities.destroy) {
    await provider.destroy?.(instance);
  } else if (!provider.capabilities.static) {
    throw new WorkspaceCapabilityError(
      `Provider '${instance.provider}' cannot destroy instances`,
    );
  }
  instance.state = 'destroyed';
  instance.updatedAt = nowIso();
  await this.deps.instances.delete(instanceId);
  this.instances.delete(instanceId);
  this.sessions.delete(instanceId);
  this.deps.eventBus?.emit('workspace:instance-destroyed', {
    definitionId: definition.id,
    instanceId,
    state: 'destroyed',
  });
}

async startInstance(instanceId: string, participant: ParticipantConfig): Promise<WorkspaceInstance> {
  return this.lifecycle(instanceId, participant, 'start');
}

async stopInstance(instanceId: string, participant: ParticipantConfig): Promise<WorkspaceInstance> {
  return this.lifecycle(instanceId, participant, 'stop');
}

private async lifecycle(
  instanceId: string,
  participant: ParticipantConfig,
  verb: 'start' | 'stop',
): Promise<WorkspaceInstance> {
  const instance = this.instances.get(instanceId);
  if (!instance) throw new WorkspaceNotFoundError(instanceId);
  const definition = this.definitionFor(instance);
  if (!definition) throw new WorkspaceNotFoundError(instanceId);
  if (!workspaceAclAllows(definition.manage, participant)) {
    throw new WorkspaceForbiddenError(
      `Participant '${participant.id}' cannot manage workspace '${definition.id}'`,
    );
  }
  const provider = this.providers.get(instance.provider);
  if (!provider) {
    throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
  }
  if (!provider.capabilities[verb]) {
    throw new WorkspaceCapabilityError(
      `Provider '${instance.provider}' cannot ${verb} instances`,
    );
  }
  await provider[verb]?.(instance);
  instance.state = verb === 'start' ? 'running' : 'stopped';
  instance.updatedAt = nowIso();
  await this.deps.instances.save(instance);
  this.sessions.delete(instanceId);
  this.deps.eventBus?.emit(
    verb === 'start' ? 'workspace:instance-started' : 'workspace:instance-stopped',
    { definitionId: definition.id, instanceId, state: instance.state },
  );
  return instance;
}
```

Also update `load()` to adopt missing persistent instances after loading:

```ts
for (const definition of this.definitions.values()) {
  if (definition.id === COLLECTIVE_DEFINITION_ID) continue;
  if (definition.lifecycle === 'persistent' && !this.instanceFor(definition.id)) {
    await this.createInstanceInternal(definition, 'system').catch(() => undefined);
  }
}
```

- [ ] **Step 4: Run the test**

Run: `npx vitest run packages/core/src/workspace/WorkspaceRegistry.lifecycle.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/workspace
git commit -m "feat(core): add workspace definition and instance lifecycle"
```

---

### Task 9: Runtime wiring and ToolContext

**Files:**

- Create: `packages/core/src/workspace/createWorkspaceRegistry.ts`, `packages/core/src/workspace/index.ts`
- Modify: `packages/core/src/tools/Tool.ts`, `packages/core/src/index.ts`, `packages/runtime/src/LegionProcess.ts`
- Test: `packages/core/src/workspace/createWorkspaceRegistry.test.ts`

**Interfaces:**

- Consumes: `WorkspaceDefinitionStore`, `WorkspaceInstanceStore`, `LocalWorkspaceProvider`, `InMemoryWorkspaceProvider`, `Storage`, `ProcessManager`.
- Produces: `createWorkspaceRegistry(options)`; `ToolContext.collectiveRoot`, `ToolContext.workspace`, `ToolContext.resolveWorkspace`, `ToolContext.workspaceRegistry`.

- [ ] **Step 1: Write the failing test**

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ParticipantConfig } from '@legion-collective/types';
import { ProcessManager } from '../process/ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { createWorkspaceRegistry } from './createWorkspaceRegistry.js';

describe('createWorkspaceRegistry', () => {
  it('registers the built-in local provider and resolves the collective root', async () => {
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
      });
      const participant = {
        id: 'alice',
        name: 'Alice',
        type: 'user',
        tools: {},
      } as ParticipantConfig;
      const session = await registry.resolve(participant);
      expect(session.instanceId).toBe('collective-local');
      expect(session.rootPath).toBe(root);
      await registry.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/workspace/createWorkspaceRegistry.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the construction helper and exports**

`packages/core/src/workspace/createWorkspaceRegistry.ts`:

```ts
import type { WorkspaceProvider, WorkspaceProviderConfig } from '@legion-collective/types';
import type { EventBus } from '../events/EventBus.js';
import type { ProcessManager } from '../process/ProcessManager.js';
import type { Storage } from '../storage/Storage.js';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { InMemoryWorkspaceProvider } from './providers/InMemoryWorkspaceProvider.js';
import { LocalWorkspaceProvider } from './providers/LocalWorkspaceProvider.js';
import { WorkspaceRegistry } from './WorkspaceRegistry.js';

export interface CreateWorkspaceRegistryOptions {
  collectiveRoot: string;
  storage: Storage;
  processManager: ProcessManager;
  providers?: WorkspaceProviderConfig[];
  legacyWorkspaceRoot?: string;
  eventBus?: EventBus;
}

export async function createWorkspaceRegistry(
  options: CreateWorkspaceRegistryOptions,
): Promise<WorkspaceRegistry> {
  const registry = new WorkspaceRegistry({
    collectiveRoot: options.collectiveRoot,
    definitions: new WorkspaceDefinitionStore(options.collectiveRoot),
    instances: new WorkspaceInstanceStore(options.storage),
    providers: new Map<string, WorkspaceProvider>(),
    legacyWorkspaceRoot: options.legacyWorkspaceRoot,
    eventBus: options.eventBus,
  });

  registry.registerProvider(
    new LocalWorkspaceProvider('local', {
      collectiveRoot: options.collectiveRoot,
      processManager: options.processManager,
    }),
  );

  for (const config of options.providers ?? []) {
    if (config.enabled === false) continue;
    if (config.kind === 'local') {
      registry.registerProvider(
        new LocalWorkspaceProvider(config.name, {
          collectiveRoot: options.collectiveRoot,
          processManager: options.processManager,
        }),
      );
    } else if (config.kind === 'memory') {
      registry.registerProvider(new InMemoryWorkspaceProvider(config.name));
    }
  }

  await registry.load();
  return registry;
}
```

`packages/core/src/workspace/index.ts`:

```ts
export * from './errors.js';
export * from './WorkspaceDefinitionStore.js';
export * from './WorkspaceInstanceStore.js';
export * from './WorkspaceRegistry.js';
export * from './createWorkspaceRegistry.js';
export * from './providers/LocalWorkspaceProvider.js';
export * from './providers/InMemoryWorkspaceProvider.js';
```

`packages/core/src/index.ts`: add `export * from './workspace/index.js';`.

- [ ] **Step 4: Add the context fields**

In `packages/core/src/tools/Tool.ts`, import `CollectiveConfig`, `WorkspaceRegistryLike`, `WorkspaceSession` from types and change `config` plus add fields:

```ts
config: CollectiveConfig;
// ...existing fields...
/** The collective (launch) root. */
collectiveRoot?: string;
/** @deprecated alias for `collectiveRoot`. */
collectiveWorkspaceRoot?: string;
/** Resolved default workspace session, when the caller opened one eagerly. */
workspace?: WorkspaceSession;
/** Canonical asynchronous workspace resolver for per-call selection. */
resolveWorkspace?: (id?: string) => Promise<WorkspaceSession>;
/** Workspace registry for discovery and lifecycle tools. */
workspaceRegistry?: WorkspaceRegistryLike;
```

- [ ] **Step 5: Wire the registry into `LegionProcess`**

Import `createWorkspaceRegistry` and `type WorkspaceRegistry` from core. After the ProcessManager creation (step 5c):

```ts
const workspaceRegistry = await createWorkspaceRegistry({
  collectiveRoot: workspaceRoot,
  storage,
  processManager,
  providers: mergedConfig.workspaceProviders,
  legacyWorkspaceRoot: mergedConfig.workspaceRoot,
  eventBus,
});
```

Workspace tools are registered in Task 12, after they are implemented.

Add `workspaceRegistry` to the constructor arguments and store it as `private readonly workspaceRegistry: WorkspaceRegistry`; in `stop()` call `await this.workspaceRegistry.close();`.

Add `openWorkspace?: (participant: ParticipantConfig, id?: string) => Promise<WorkspaceSession>` to `MiddlewareRunnerDependencies` in `packages/core/src/middleware/MiddlewareRunner.ts`, and pass `openWorkspace: (participant, id) => workspaceRegistry.resolve(participant, id)` when constructing `MiddlewareRunner`. Middleware-owned tools can then target a workspace through the built context.

In `buildMiddlewareToolContext`, add `workspaceRegistry` to `MiddlewareToolContextDeps` and the returned context:

```ts
workspaceRegistry: deps.workspaceRegistry,
resolveWorkspace: (id?: string) => deps.workspaceRegistry.resolve(deps.participant, id),
collectiveRoot: deps.collectiveWorkspaceRoot,
```

In `buildConnectorContext`, add `workspaceRegistry` to `ConnectorContextDeps`, pass it from `startWithBackend`, and in `buildToolContext`:

```ts
workspaceRegistry,
resolveWorkspace: (id?: string) => workspaceRegistry.resolve(participant, id),
collectiveRoot: workspaceRoot,
```

Keep `collectiveWorkspaceRoot: workspaceRoot` for compatibility.

- [ ] **Step 6: Run the test and typecheck**

Run: `npx vitest run packages/core/src/workspace/createWorkspaceRegistry.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src packages/runtime/src/LegionProcess.ts
git commit -m "feat(core,runtime): wire workspace registry into tool contexts"
```

### Task 9b: Per-call workspace authorization scopes

**Files:**

- Create: `packages/runtime/src/server/workspace-auth.ts`
- Modify: `packages/runtime/src/LegionProcess.ts`
- Test: `packages/runtime/src/server/workspace-auth.test.ts`

**Interfaces:**

- Consumes: `Collective`, `AuthEngine`, `WorkspaceRegistryLike`, `WorkspaceSession`.
- Produces: `authorizeWorkspaceTool(deps, participantId, toolName, args)`; connector `authorize` resolves the selected workspace before evaluating `pathPrefix` scopes.

- [ ] **Step 1: Write the failing test**

```ts
import type {
  AuthEngine,
  Collective,
  WorkspaceRegistryLike,
  WorkspaceSession,
} from '@legion-collective/core';
import { authorizeWorkspaceTool } from './workspace-auth.js';

const session = (rootPath: string): WorkspaceSession => ({
  instanceId: 'ws-1',
  rootPath,
  capabilities: { fs: true, exec: true, interactive: true, tty: true },
  fs: {} as never,
});

describe('authorizeWorkspaceTool', () => {
  const participant = { id: 'alice', name: 'Alice', type: 'user', tools: {} };
  const collective = {
    get: (id: string) => (id === 'alice' ? participant : undefined),
  } as unknown as Collective;

  it('evaluates scopes against the selected workspace root', async () => {
    const seen: string[] = [];
    const authEngine = {
      authorize: (
        _id: string,
        _tool: string,
        _args: unknown,
        _policies: unknown,
        ctx: { workspaceRoot: string },
      ) => {
        seen.push(ctx.workspaceRoot);
        return { authorized: true, reason: 'auto' as const };
      },
    } as unknown as AuthEngine;
    const registry = {
      resolve: async (_p: unknown, requested?: string) =>
        session(requested === 'team' ? '/team' : '/default'),
    } as unknown as WorkspaceRegistryLike;

    const result = await authorizeWorkspaceTool(
      { collective, authEngine, workspaceRegistry: registry },
      'alice',
      'file_read',
      { workspace: 'team', path: 'a' },
    );
    expect(result.ok).toBe(true);
    expect(seen).toEqual(['/team']);
    expect(result.effectiveRoot).toBe('/team');
  });

  it('returns the resolver error for an inaccessible workspace', async () => {
    const authEngine = { authorize: () => ({ authorized: true }) } as unknown as AuthEngine;
    const registry = {
      resolve: async () => {
        throw Object.assign(new Error('Workspace not found: team'), {
          code: 'workspace_not_found',
        });
      },
    } as unknown as WorkspaceRegistryLike;
    const result = await authorizeWorkspaceTool(
      { collective, authEngine, workspaceRegistry: registry },
      'alice',
      'file_read',
      { workspace: 'team' },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Workspace not found');
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/runtime/src/server/workspace-auth.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the helper**

```ts
import type {
  AuthEngine,
  Collective,
  ParticipantConfig,
  WorkspaceRegistryLike,
  WorkspaceSession,
} from '@legion-collective/core';

export interface WorkspaceAuthorizeResult {
  ok: boolean;
  error?: string;
  participant?: ParticipantConfig;
  effectiveRoot?: string;
  workspace?: WorkspaceSession;
}

export interface WorkspaceAuthorizeDeps {
  collective: Collective;
  authEngine: AuthEngine;
  workspaceRegistry: WorkspaceRegistryLike;
}

export async function authorizeWorkspaceTool(
  deps: WorkspaceAuthorizeDeps,
  participantId: string,
  toolName: string,
  args: unknown,
): Promise<WorkspaceAuthorizeResult> {
  const participant = deps.collective.get(participantId);
  if (!participant) {
    return { ok: false, error: `Participant not found: ${participantId}` };
  }
  if ((participant.status ?? 'active') !== 'active') {
    return { ok: false, error: `Participant '${participantId}' is retired` };
  }

  const requested = (args as { workspace?: string } | undefined)?.workspace;
  let session: WorkspaceSession;
  try {
    session = await deps.workspaceRegistry.resolve(participant, requested);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const result = deps.authEngine.authorize(participantId, toolName, args, participant.tools, {
    workspaceRoot: session.rootPath,
  });
  if (result.authorized) {
    return {
      ok: true,
      participant,
      effectiveRoot: session.rootPath,
      workspace: session,
    };
  }
  const error =
    result.reason === 'scope'
      ? (result.detail ?? `argument scope violation: ${toolName}`)
      : (result.reason ?? 'Not authorized');
  return { ok: false, error };
}
```

- [ ] **Step 4: Use the helper in the connector context**

In `packages/runtime/src/LegionProcess.ts`, replace the local `authorize` function in `buildConnectorContext` with:

```ts
async function authorize(participantId: string, toolName: string, args: unknown) {
  return authorizeWorkspaceTool(
    { collective, authEngine, workspaceRegistry },
    participantId,
    toolName,
    args,
  );
}
```

Make `callTool` and `streamTool` await it:

```ts
const caller = await authorize(participantId, toolName, args);
```

Pass the selected session into `buildToolContext`:

```ts
function buildToolContext(
  participant: ParticipantConfig,
  effectiveRoot: string,
  conversationId: string,
  conversation?: ConversationThread,
  workspace?: WorkspaceSession,
): ToolContext {
  return {
    // ...existing fields...
    workspaceRoot: workspace?.rootPath ?? effectiveRoot,
    workspace,
    workspaceRegistry,
    resolveWorkspace: (id?: string) => workspaceRegistry.resolve(participant, id),
    collectiveRoot: workspaceRoot,
    collectiveWorkspaceRoot: workspaceRoot,
  };
}
```

Then call `buildToolContext(caller.participant, caller.effectiveRoot!, conversationId, thread, caller.workspace)`.

- [ ] **Step 5: Run the test and typecheck**

Run: `npx vitest run packages/runtime/src/server/workspace-auth.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/runtime/src
git commit -m "feat(runtime): resolve per-call workspace roots for argument scopes"
```

---

### Task 10: Route file tools through workspace sessions

**Files:**

- Create: `packages/core/src/tools/session.ts`
- Modify: `packages/core/src/tools/file-tools.ts`
- Test: `packages/core/src/tools/file-tools.workspace.test.ts`

**Interfaces:**

- Consumes: `WorkspaceSession`, `LocalWorkspaceSession`, `ToolContext.resolveWorkspace`.
- Produces: `sessionFor(context, workspace?)`; file tools accept an optional `workspace` argument and use `session.fs`.

- [ ] **Step 1: Write the failing test**

```ts
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from './Tool.js';
import { LocalWorkspaceSession } from '../workspace/providers/LocalWorkspaceProvider.js';
import { fileReadTool, fileWriteTool } from './file-tools.js';

const context = (resolveWorkspace?: ToolContext['resolveWorkspace']): ToolContext =>
  ({
    participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
    conversationId: 'conv',
    workspaceRoot: '/legacy-root',
    collectiveRoot: '/legacy-root',
    resolveWorkspace,
  }) as unknown as ToolContext;

describe('workspace-aware file tools', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-tools-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('writes and reads through the selected workspace session', async () => {
    const session = new LocalWorkspaceSession('ws-1', root);
    const ctx = context(async () => session);
    const write = await fileWriteTool.execute(
      { path: 'note.txt', content: 'hello', workspace: 'ws-1' },
      ctx,
    );
    expect(write.status).toBe('success');
    expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('hello');
    const read = await fileReadTool.execute({ path: 'note.txt', workspace: 'ws-1' }, ctx);
    expect(read.status).toBe('success');
    expect((read.data as { content: string }).content).toBe('hello');
  });

  it('falls back to the legacy workspaceRoot when no resolver is present', async () => {
    const ctx = { ...context(), workspaceRoot: root } as ToolContext;
    const write = await fileWriteTool.execute({ path: 'legacy.txt', content: 'old' }, ctx);
    expect(write.status).toBe('success');
    expect(await readFile(join(root, 'legacy.txt'), 'utf8')).toBe('old');
  });

  it('returns a structured error when the workspace is unknown', async () => {
    const ctx = context(async () => {
      throw Object.assign(new Error('Workspace not found: nope'), {
        code: 'workspace_not_found',
      });
    });
    const result = await fileReadTool.execute({ path: 'note.txt', workspace: 'nope' }, ctx);
    expect(result.status).toBe('error');
    expect(result.data).toMatchObject({ code: 'workspace_not_found' });
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/tools/file-tools.workspace.test.ts`
Expected: FAIL — `workspace` is ignored.

- [ ] **Step 3: Add the shared session resolver**

`packages/core/src/tools/session.ts`:

```ts
import type { WorkspaceSession } from '@legion-collective/types';
import type { ProcessManager } from '../process/ProcessManager.js';
import { LocalWorkspaceSession } from '../workspace/providers/LocalWorkspaceProvider.js';
import type { ToolContext } from './Tool.js';

/**
 * Resolve the workspace session for a tool call. When the context has no
 * resolver (legacy tests or hosts), fall back to a local session rooted at the
 * legacy `workspaceRoot`.
 */
export async function sessionFor(
  context: ToolContext,
  workspace?: string,
): Promise<WorkspaceSession> {
  if (context.resolveWorkspace) return context.resolveWorkspace(workspace);
  return new LocalWorkspaceSession(
    `legacy:${context.workspaceRoot}`,
    context.workspaceRoot,
    context.processManager as ProcessManager | undefined,
  );
}
```

- [ ] **Step 4: Add `workspace` to the file tool schemas**

In `file-tools.ts`, add `workspace: { type: 'string', description: 'Workspace instance or definition id; defaults to the participant workspace.' }` to `pathParam`, `mutationPathParam`, `fileReadTool.parameters.properties`, `fileWriteTool.parameters.properties`, and `fileEditTool.parameters.properties`. Change `fileDeleteTool` `required` to `['path']`.

- [ ] **Step 5: Replace the tool implementations**

Add imports and helpers at the top of `file-tools.ts`:

```ts
import type { WorkspaceSession } from '@legion-collective/types';
import { WorkspaceConflictError } from '../workspace/errors.js';
import { sessionFor } from './session.js';

async function plainListing(
  session: WorkspaceSession,
  path: string,
  guarded = false,
): Promise<ToolResult> {
  const entries = await session.fs.list(path);
  const data = guarded
    ? {
        path,
        entries: entries.map((entry) => {
          const entryPath = path === '.' ? entry.name : `${path}/${entry.name}`;
          return {
            ...entry,
            path: entryPath,
            ...(entry.type !== 'other' ? { deleteToken: entryPath } : {}),
          };
        }),
        rootId: session.instanceId,
      }
    : { path, entries };
  return {
    status: 'success',
    data,
    content: `Read directory ${path}, ${entries.length} entries`,
  };
}

async function plainExactRead(session: WorkspaceSession, path: string): Promise<ToolResult> {
  const { data } = await session.fs.read(path);
  let text = data.toString('utf8');
  const bom = text.startsWith('\ufeff');
  if (bom) text = text.slice(1);
  if (isBinary(text)) return { status: 'error', error: `Cannot read binary file: ${path}` };
  const revision = session.fs.revision ? await session.fs.revision(path) : 'plain';
  return {
    status: 'success',
    data: {
      path,
      text,
      revision,
      bom,
      eol: text.includes('\r\n') ? 'crlf' : 'lf',
      rootId: session.instanceId,
    },
  };
}

async function plainConditionalWrite(
  session: WorkspaceSession,
  path: string,
  content: string,
  revision: string,
): Promise<ToolResult> {
  if (revision !== 'plain' && session.fs.conditionalWrite) {
    await session.fs.conditionalWrite(path, content, revision);
  } else {
    await session.fs.write(path, content);
  }
  const next = session.fs.revision ? await session.fs.revision(path) : 'plain';
  return {
    status: 'success',
    data: { path, created: false, revision: next },
    content: `Wrote file successfully: ${path}`,
  };
}

async function plainCreate(
  session: WorkspaceSession,
  path: string,
  content: string,
): Promise<ToolResult> {
  try {
    await session.fs.stat(path);
    return {
      status: 'error',
      error: `File already exists: ${path}`,
      data: { code: 'collision' },
    };
  } catch {
    // Missing is expected.
  }
  const result = await session.fs.write(path, content);
  return {
    status: 'success',
    data: { path, created: result.created },
    content: `Created file successfully: ${path}`,
  };
}
```

Replace `fileReadTool.execute`:

```ts
async execute(args, context): Promise<ToolResult> {
  const request = args as { path: string; mode?: string; rootId?: string; workspace?: string };
  const session = await sessionFor(context, request.workspace);
  if (request.mode === 'exact' && isGuardedConfigured(session.rootPath)) {
    return exactRead(request.path, request.rootId, { ...context, workspaceRoot: session.rootPath });
  }
  const { path, offset = 1, limit = MAX_READ_LINES } = args as {
    path: string;
    offset?: number;
    limit?: number;
  };
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset)) {
    return { status: 'error', error: 'offset must be a positive integer' };
  }
  if (offset < 1) return { status: 'error', error: 'offset must be at least 1' };
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit)) {
    return { status: 'error', error: 'limit must be a positive integer' };
  }
  if (limit < 1) return { status: 'error', error: 'limit must be at least 1' };

  if (request.mode === 'exact') return plainExactRead(session, path);

  let text: string;
  try {
    text = (await session.fs.read(path)).data.toString('utf8');
  } catch (err) {
    return fileError(path, err, 'read');
  }
  if (isBinary(text)) return { status: 'error', error: `Cannot read binary file: ${path}` };

  const lines = splitPhysicalLines(text);
  const total = lines.length;
  const start = offset - 1;
  const pageLimit = Math.min(limit, MAX_READ_LINES);
  const selected: string[] = [];
  let bytes = 0;
  let next: number | undefined;

  for (let i = start; i < total && selected.length < pageLimit; i++) {
    const line = clampLine(lines[i]);
    const rendered = `${i + 1}: ${line}`;
    const add = Buffer.byteLength(rendered, 'utf8') + (selected.length > 0 ? 1 : 0);
    const headerBytes = Buffer.byteLength(
      `Read file ${path}, lines ${start + 1}-${start + selected.length + 1}`,
      'utf8',
    );
    const markerBytes = Buffer.byteLength(
      `\n[Output truncated. Continue reading with offset: ${i + 2}]`,
      'utf8',
    );
    if (selected.length > 0 && headerBytes + 1 + bytes + add + markerBytes > MAX_READ_BYTES) {
      next = i + 1;
      break;
    }
    selected.push(line);
    bytes += add;
  }
  if (next === undefined && selected.length === pageLimit && start + selected.length < total) {
    next = start + selected.length + 1;
  }

  const header =
    total === 0
      ? `Read file ${path}, 0 lines`
      : selected.length === 0
        ? `Read file ${path}, 0 lines (offset ${offset} is past the end; the file has ${total} lines)`
        : `Read file ${path}, lines ${start + 1}-${start + selected.length}`;
  const numbered = selected.map((line, i) => `${start + i + 1}: ${line}`);
  const body = [header, ...numbered].join('\n');
  const content =
    next === undefined
      ? body
      : `${body}\n[Output truncated. Continue reading with offset: ${next}]`;

  return {
    status: 'success',
    data: {
      path,
      offset,
      lineCount: selected.length,
      ...(next !== undefined ? { next } : {}),
      content: selected.join('\n'),
    },
    content,
  };
}
```

Replace `fileWriteTool.execute`:

```ts
async execute(args, context): Promise<ToolResult> {
  const request = args as WriteRequest & { workspace?: string };
  const session = await sessionFor(context, request.workspace);
  if (request.mode === 'conditional') {
    if (isGuardedConfigured(session.rootPath)) {
      return conditionalWrite(request, { ...context, workspaceRoot: session.rootPath });
    }
    try {
      return await plainConditionalWrite(
        session,
        request.path,
        request.content,
        request.revision ?? 'plain',
      );
    } catch (err) {
      return {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof WorkspaceConflictError ? { data: { code: 'conflict' } } : {}),
      };
    }
  }
  if (request.mode === 'create') {
    if (isGuardedConfigured(session.rootPath)) {
      return createWrite(request, { ...context, workspaceRoot: session.rootPath });
    }
    return plainCreate(session, request.path, request.content);
  }
  if (isGuardedConfigured(session.rootPath)) return legacyMutationRefused;
  const { path, content } = request;
  try {
    const result = await session.fs.write(path, content);
    return {
      status: 'success',
      data: { path, created: result.created },
      content: `${result.created ? 'Created file successfully' : 'Wrote file successfully'}: ${path}`,
    };
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}
```

Replace `fileEditTool.execute` body after argument validation:

```ts
const session = await sessionFor(context, (args as { workspace?: string }).workspace);
const stats = await session.fs.stat(path).catch((err) => {
  return err as NodeJS.ErrnoException;
});
if (stats instanceof Error) return fileError(path, stats, 'edit');
if (stats.type === 'directory') {
  return { status: 'error', error: `Path is a directory: ${path}` };
}
if (stats.type !== 'file') {
  return { status: 'error', error: `Path is not a regular file: ${path}` };
}

let buffer: Buffer;
try {
  buffer = (await session.fs.read(path)).data;
} catch (err) {
  return fileError(path, err, 'edit');
}
const text = buffer.toString('utf8');
if (!Buffer.from(text, 'utf8').equals(buffer)) {
  return { status: 'error', error: `File is not valid UTF-8: ${path}` };
}
if (isBinary(text)) return { status: 'error', error: `Cannot edit binary file: ${path}` };

const matches = countOccurrences(text, oldString);
if (matches === 0) {
  return {
    status: 'error',
    error: `Could not find oldString in ${path}. It must match exactly, including whitespace and indentation.`,
  };
}
if (matches > 1 && !replaceAll) {
  return {
    status: 'error',
    error: `Found ${matches} matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true.`,
  };
}

const updated = replaceAll
  ? text.split(oldString).join(newString)
  : text.replace(oldString, () => newString);
try {
  await session.fs.write(path, updated);
} catch (err) {
  return { status: 'error', error: err instanceof Error ? err.message : String(err) };
}

const replacements = replaceAll ? matches : 1;
return {
  status: 'success',
  data: { path, replacements },
  content: `Edited ${path} (${replacements} replacement${replacements === 1 ? '' : 's'})`,
};
```

Replace `fileListTool.execute`:

```ts
async execute(args, context): Promise<ToolResult> {
  const { path, mode, rootId, watchedPath, baseline, workspace } = args as {
    path: string;
    mode?: string;
    rootId?: string;
    watchedPath?: string;
    baseline?: string;
    workspace?: string;
  };
  const session = await sessionFor(context, workspace);
  if (mode === 'guarded' && isGuardedConfigured(session.rootPath)) {
    return guardedListing(
      path,
      rootId,
      session.rootPath,
      context.participant.id,
      watchedPath,
      baseline,
    );
  }
  try {
    return await plainListing(session, path, mode === 'guarded');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'error', error: `Directory not found: ${path}` };
    if (code === 'ENOTDIR') return { status: 'error', error: `Path is not a directory: ${path}` };
    return { status: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}
```

Replace `fileMkdirTool.execute`:

```ts
async execute(args, context): Promise<ToolResult> {
  const { path, rootId, workspace } = args as MutationRequest & { workspace?: string };
  const session = await sessionFor(context, workspace);
  if (isGuardedConfigured(session.rootPath)) {
    return guardedMkdir(path, rootId, { ...context, workspaceRoot: session.rootPath });
  }
  try {
    await session.fs.mkdir(path);
    return { status: 'success', data: { path }, content: `Created directory: ${path}` };
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}
```

Replace `fileRenameTool.execute`:

```ts
async execute(args, context): Promise<ToolResult> {
  const { path, destination, rootId, workspace } = args as MutationRequest & {
    destination: string;
    workspace?: string;
  };
  const session = await sessionFor(context, workspace);
  if (isGuardedConfigured(session.rootPath)) {
    return guardedRename(path, destination, rootId, { ...context, workspaceRoot: session.rootPath });
  }
  try {
    await session.fs.stat(destination);
    return {
      status: 'error',
      error: `The destination already exists: ${destination}`,
      data: { code: 'collision' },
    };
  } catch {
    // Missing destination is expected.
  }
  try {
    await session.fs.rename(path, destination);
    return { status: 'success', data: { moved: true }, content: `Moved ${path} to ${destination}` };
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}
```

Replace `fileDeleteTool.execute`:

```ts
async execute(args, context): Promise<ToolResult> {
  const { path, rootId, deleteToken, workspace } = args as MutationRequest & {
    deleteToken?: string;
    workspace?: string;
  };
  const session = await sessionFor(context, workspace);
  if (isGuardedConfigured(session.rootPath)) {
    return guardedDelete(path, rootId, deleteToken, {
      ...context,
      workspaceRoot: session.rootPath,
    });
  }
  try {
    await session.fs.delete(path);
    return { status: 'success', data: { path }, content: `Deleted ${path}` };
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}
```

- [ ] **Step 6: Run the test and the existing file-tool tests**

Run: `npx vitest run packages/core/src/tools/file-tools.workspace.test.ts packages/core/src/tools/file-tools.test.ts`
Expected: PASS. If an existing test asserts exact plain-listing data, keep the plain shape unchanged for `mode !== 'guarded'`; the new `plainListing` is only used when `mode === 'guarded'` falls back.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/tools
git commit -m "feat(core): route file tools through workspace sessions"
```

### Task 11: Route process tools through workspace sessions

**Files:**

- Modify: `packages/core/src/process/process-tools.ts`
- Test: `packages/core/src/process/process-tools.workspace.test.ts`

**Interfaces:**

- Consumes: `sessionFor`, `WorkspaceSession`, `ProcessManager`.
- Produces: `execute_command` and `start_process` accept `workspace`; handle tools resolve `handle.workspaceId` and check access through `sessionFor`.

- [ ] **Step 1: Write the failing test**

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from '../tools/Tool.js';
import { LocalWorkspaceSession } from '../workspace/providers/LocalWorkspaceProvider.js';
import { ProcessManager } from './ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { executeCommandTool, startProcessTool } from './process-tools.js';

describe('workspace-aware process tools', () => {
  let root: string;
  let processManager: ProcessManager;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-proc-tools-'));
    processManager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('executes in the selected workspace', async () => {
    const session = new LocalWorkspaceSession('ws-1', root, processManager);
    const ctx = {
      participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
      conversationId: 'conv',
      workspaceRoot: '/legacy',
      resolveWorkspace: async () => session,
    } as unknown as ToolContext;
    const result = await executeCommandTool.execute(
      { command: 'printf', args: ['hello'], workspace: 'ws-1' },
      ctx,
    );
    expect(result.status).toBe('success');
    expect((result.data as { stdout: string }).stdout).toBe('hello');
  });

  it('tags started processes with the workspace id', async () => {
    const session = new LocalWorkspaceSession('ws-1', root, processManager);
    const ctx = {
      participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
      conversationId: 'conv',
      workspaceRoot: '/legacy',
      resolveWorkspace: async () => session,
    } as unknown as ToolContext;
    const result = await startProcessTool.execute(
      { command: 'sleep', args: ['0.05'], workspace: 'ws-1' },
      ctx,
    );
    expect(result.status).toBe('success');
    expect((result.data as { workspaceId?: string }).workspaceId).toBe('ws-1');
  });

  it('returns a capability error when the workspace has no exec', async () => {
    const session = {
      instanceId: 'ws-1',
      rootPath: root,
      capabilities: { fs: true, exec: false, interactive: false, tty: false },
      fs: {} as never,
    };
    const ctx = {
      participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
      conversationId: 'conv',
      workspaceRoot: '/legacy',
      resolveWorkspace: async () => session,
    } as unknown as ToolContext;
    const result = await executeCommandTool.execute({ command: 'true' }, ctx);
    expect(result.status).toBe('error');
    expect(result.error).toContain('does not support');
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/process/process-tools.workspace.test.ts`
Expected: FAIL — `workspace` is ignored and the capability check is missing.

- [ ] **Step 3: Add `workspace` to the spawn schema**

In `spawnInputSchema.properties`, add:

```ts
workspace: {
  type: 'string',
  description: 'Workspace instance or definition id; defaults to the participant workspace.',
},
```

- [ ] **Step 4: Replace the tool implementations**

Add imports:

```ts
import type { WorkspaceSession } from '@legion-collective/types';
import { sessionFor } from '../tools/session.js';
```

Replace `executeCommandTool.execute`:

```ts
async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const a = args as any;
    const session = await sessionFor(ctx, a.workspace);
    if (!session.exec) {
      return err('This workspace does not support command execution.');
    }
    const result = await session.exec.exec(a.command, {
      args: a.args,
      cwd: a.cwd,
      env: a.env,
      tty: a.tty,
      shell: a.shell,
      name: a.name,
      cols: a.cols,
      rows: a.rows,
      timeoutMs: a.timeoutMs,
      participantId: ctx.participant.id,
    });
    return ok(result);
  } catch (e) {
    return err(e);
  }
}
```

Replace `startProcessTool.execute`:

```ts
async execute(argsRaw: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const { workspace, ...args } = argsRaw as Record<string, unknown> & { workspace?: string };
    const session = await sessionFor(ctx, workspace);
    if (!session.exec?.start) {
      return err('This workspace does not support long-running processes.');
    }
    const handle = await session.exec.start(args.command as string, {
      args: args.args as string[] | undefined,
      cwd: args.cwd as string | undefined,
      env: args.env as Record<string, string> | undefined,
      tty: args.tty as boolean | undefined,
      shell: args.shell as boolean | undefined,
      name: args.name as string | undefined,
      cols: args.cols as number | undefined,
      rows: args.rows as number | undefined,
      participantId: ctx.participant.id,
    });
    return ok(handle);
  } catch (e) {
    return err(e);
  }
}
```

Replace `listProcessesTool.execute`:

```ts
async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const a = args as any;
    const session = await sessionFor(ctx, a.workspace);
    let handles = session.exec?.list ? await session.exec.list() : await pm(ctx).list();
    if (a.status && a.status !== 'all') {
      handles = handles.filter((handle) => handle.status === a.status);
    }
    const offset = a.offset ?? 0;
    const limit = a.limit ?? 100;
    return ok(handles.slice(offset, offset + limit));
  } catch (e) {
    return err(e);
  }
}
```

Replace `getProcessTool.execute`:

```ts
async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
  const a = args as any;
  const handle = await pm(ctx).inspect(a.id);
  if (!handle) return err(`Process ${a.id} not found`);
  if (handle.workspaceId) await sessionFor(ctx, handle.workspaceId);
  return ok(handle);
}
```

Replace `readProcessOutputTool.execute`:

```ts
async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const a = args as any;
    const handle = await pm(ctx).inspect(a.id);
    if (!handle) return err(`Process ${a.id} not found`);
    const session = await sessionFor(ctx, handle.workspaceId);
    if (!session.exec?.readOutput) return err('This workspace does not expose process output.');
    const result = await session.exec.readOutput(a.id, { bytes: a.bytes, from: a.from });
    const decode = a.decode ?? 'utf8';
    return ok({
      data: decode === 'base64' ? result.data.toString('base64') : result.data.toString('utf8'),
      totalBytes: result.totalBytes,
      from: result.from,
    });
  } catch (e) {
    return err(e);
  }
}
```

Replace `writeProcessInputTool.execute`:

```ts
async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const a = args as {
      id: string;
      data?: string;
      eof?: boolean;
      resize?: { cols: number; rows: number };
    };
    if (a.eof !== undefined && typeof a.eof !== 'boolean') return err('EOF must be a boolean');
    if (a.resize !== undefined) {
      if (!a.resize || a.data !== undefined || a.eof === true) {
        return err('Provide terminal dimensions or input, not both');
      }
      pm(ctx).resize(a.id, a.resize.cols, a.resize.rows);
    } else {
      const data = a.data ?? (a.eof === true ? '' : undefined);
      if (typeof data !== 'string') return err('Provide input data, EOF, or terminal dimensions');
      const handle = await pm(ctx).inspect(a.id);
      if (!handle) return err(`Process ${a.id} not found`);
      const session = await sessionFor(ctx, handle.workspaceId);
      if (!session.exec?.writeInput) return err('This workspace does not accept process input.');
      await session.exec.writeInput(a.id, data, a.eof);
    }
    return ok({ ok: true });
  } catch (e) {
    return err(e);
  }
}
```

Replace `stopProcessTool.execute`:

```ts
async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const a = args as any;
    const handle = await pm(ctx).inspect(a.id);
    if (!handle) return err(`Process ${a.id} not found`);
    const session = await sessionFor(ctx, handle.workspaceId);
    if (!session.exec?.stop) return err('This workspace cannot stop processes.');
    await session.exec.stop(a.id, { signal: a.signal, graceMs: a.graceMs });
    return ok(pm(ctx).get(a.id) ?? (await pm(ctx).inspect(a.id)));
  } catch (e) {
    return err(e);
  }
}
```

Replace `deleteProcessTool.execute`:

```ts
async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const a = args as any;
    const handle = await pm(ctx).inspect(a.id);
    if (!handle) return err(`Process ${a.id} not found`);
    const session = await sessionFor(ctx, handle.workspaceId);
    if (session.exec?.delete) await session.exec.delete(a.id);
    else await pm(ctx).delete(a.id);
    return ok({ ok: true, id: a.id });
  } catch (e) {
    return err(e);
  }
}
```

- [ ] **Step 5: Run the new and existing process-tool tests**

Run: `npx vitest run packages/core/src/process/process-tools.workspace.test.ts packages/core/src/process/process-tools.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/process/process-tools.ts
git commit -m "feat(core): route process tools through workspace sessions"
```

---

### Task 12: Workspace discovery, lifecycle, and definition tools

**Files:**

- Create: `packages/core/src/workspace/workspace-tools.ts`
- Test: `packages/core/src/workspace/workspace-tools.test.ts`

**Interfaces:**

- Consumes: `WorkspaceRegistryLike`, `ToolContext`.
- Produces: `workspaceTools: Tool[]` containing `list_workspaces`, `get_workspace`, `create_workspace_instance`, `destroy_workspace_instance`, `start_workspace_instance`, `stop_workspace_instance`, `create_workspace_definition`, `modify_workspace_definition`, `delete_workspace_definition`.

- [ ] **Step 1: Write the failing test**

```ts
import type { ToolContext } from '../tools/Tool.js';
import type { WorkspaceDefinition, WorkspaceRegistryLike } from '@legion-collective/types';
import { listWorkspacesTool, createWorkspaceInstanceTool } from './workspace-tools.js';

const definition: WorkspaceDefinition = {
  id: 'team',
  name: 'Team',
  lifecycle: 'persistent',
  spec: { path: 'team' },
  providers: { local: {} },
  defaultProvider: 'local',
};

function context(registry: Partial<WorkspaceRegistryLike>): ToolContext {
  return {
    participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
    conversationId: 'conv',
    workspaceRoot: '/tmp',
    workspaceRegistry: registry as WorkspaceRegistryLike,
  } as unknown as ToolContext;
}

describe('workspace tools', () => {
  it('lists visible definitions and the default workspace', async () => {
    const registry: Partial<WorkspaceRegistryLike> = {
      listDefinitions: async () => [definition],
      listInstances: async () => [
        {
          id: 'ws-1',
          definitionId: 'team',
          provider: 'local',
          state: 'running',
          creatorId: 'alice',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      describeDefault: async () => ({
        instanceId: 'ws-1',
        definitionId: 'team',
        rootPath: '/tmp/team',
        legacy: false,
      }),
    };
    const result = await listWorkspacesTool.execute({}, context(registry));
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({
      workspaces: [{ definition, instances: [{ id: 'ws-1' }] }],
      default: { instanceId: 'ws-1', rootPath: '/tmp/team' },
    });
  });

  it('surfaces manage denial as a structured error', async () => {
    const registry: Partial<WorkspaceRegistryLike> = {
      createInstance: async () => {
        throw Object.assign(new Error('cannot manage'), { code: 'workspace_forbidden' });
      },
    };
    const result = await createWorkspaceInstanceTool.execute(
      { definitionId: 'team' },
      context(registry),
    );
    expect(result.status).toBe('error');
    expect(result.data).toMatchObject({ code: 'workspace_forbidden' });
  });

  it('reports a missing registry', async () => {
    const result = await listWorkspacesTool.execute({}, {
      ...context({}),
      workspaceRegistry: undefined,
    } as ToolContext);
    expect(result.status).toBe('error');
    expect(result.error).toContain('registry unavailable');
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run packages/core/src/workspace/workspace-tools.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the tools**

```ts
import type {
  ToolResult,
  WorkspaceDefinition,
  WorkspaceRegistryLike,
} from '@legion-collective/types';
import type { Tool, ToolContext } from '../tools/Tool.js';

function registry(context: ToolContext): WorkspaceRegistryLike {
  if (!context.workspaceRegistry) throw new Error('workspace registry unavailable');
  return context.workspaceRegistry;
}

function toolError(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string }).code;
  return { status: 'error', error: message, ...(code ? { data: { code } } : {}) };
}

export const listWorkspacesTool: Tool = {
  name: 'list_workspaces',
  description:
    'List workspace definitions and instances visible to the caller, plus the resolved default workspace.',
  parameters: { type: 'object', properties: {} },
  async execute(_args, context): Promise<ToolResult> {
    try {
      const reg = registry(context);
      const definitions = await reg.listDefinitions(context.participant);
      const workspaces = [];
      for (const definition of definitions) {
        workspaces.push({
          definition,
          instances: await reg.listInstances(definition.id, context.participant),
        });
      }
      let defaultWorkspace;
      let defaultError;
      try {
        defaultWorkspace = await reg.describeDefault(context.participant);
      } catch (err) {
        defaultError = err instanceof Error ? err.message : String(err);
      }
      return {
        status: 'success',
        data: {
          workspaces,
          default: defaultWorkspace ?? null,
          ...(defaultError ? { defaultError } : {}),
        },
      };
    } catch (err) {
      return toolError(err);
    }
  },
};

export const getWorkspaceTool: Tool = {
  name: 'get_workspace',
  description: 'Get a workspace definition and its visible instances.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const reg = registry(context);
      const definition = await reg.getDefinition((args as { id: string }).id, context.participant);
      if (!definition)
        throw Object.assign(new Error(`Workspace not found: ${(args as { id: string }).id}`), {
          code: 'workspace_not_found',
        });
      return {
        status: 'success',
        data: {
          definition,
          instances: await reg.listInstances(definition.id, context.participant),
        },
      };
    } catch (err) {
      return toolError(err);
    }
  },
};

function instanceTool(
  name: string,
  description: string,
  run: (
    reg: WorkspaceRegistryLike,
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<unknown>,
): Tool {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        definitionId: { type: 'string' },
        id: { type: 'string' },
        provider: { type: 'string' },
        label: { type: 'string' },
      },
    },
    async execute(args, context): Promise<ToolResult> {
      try {
        return {
          status: 'success',
          data: await run(registry(context), args as Record<string, unknown>, context),
        };
      } catch (err) {
        return toolError(err);
      }
    },
  };
}

export const createWorkspaceInstanceTool = instanceTool(
  'create_workspace_instance',
  'Create an instance of a workspace definition. Requires manage rights.',
  (reg, args, context) =>
    reg.createInstance(args.definitionId as string, context.participant, {
      provider: args.provider as string | undefined,
      label: args.label as string | undefined,
    }),
);

export const destroyWorkspaceInstanceTool = instanceTool(
  'destroy_workspace_instance',
  'Destroy a workspace instance. Requires manage rights.',
  async (reg, args, context) => {
    await reg.destroyInstance(args.id as string, context.participant);
    return { id: args.id };
  },
);

export const startWorkspaceInstanceTool = instanceTool(
  'start_workspace_instance',
  'Start a stopped workspace instance. Requires manage rights.',
  (reg, args, context) => reg.startInstance(args.id as string, context.participant),
);

export const stopWorkspaceInstanceTool = instanceTool(
  'stop_workspace_instance',
  'Stop a running workspace instance. Requires manage rights.',
  (reg, args, context) => reg.stopInstance(args.id as string, context.participant),
);

export const createWorkspaceDefinitionTool: Tool = {
  name: 'create_workspace_definition',
  description: 'Create a workspace definition. Gated by tool policy only.',
  parameters: {
    type: 'object',
    properties: { definition: { type: 'object' } },
    required: ['definition'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const definition = (args as { definition: WorkspaceDefinition }).definition;
      return {
        status: 'success',
        data: await registry(context).createDefinition(definition, context.participant),
      };
    } catch (err) {
      return toolError(err);
    }
  },
};

export const modifyWorkspaceDefinitionTool: Tool = {
  name: 'modify_workspace_definition',
  description: 'Modify a workspace definition or its ACL. Gated by tool policy only.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' }, patch: { type: 'object' } },
    required: ['id', 'patch'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const { id, patch } = args as { id: string; patch: Partial<WorkspaceDefinition> };
      return {
        status: 'success',
        data: await registry(context).modifyDefinition(id, patch, context.participant),
      };
    } catch (err) {
      return toolError(err);
    }
  },
};

export const deleteWorkspaceDefinitionTool: Tool = {
  name: 'delete_workspace_definition',
  description: 'Delete a workspace definition and its instances. Gated by tool policy only.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const id = (args as { id: string }).id;
      await registry(context).deleteDefinition(id, context.participant);
      return { status: 'success', data: { id } };
    } catch (err) {
      return toolError(err);
    }
  },
};

export const workspaceTools: Tool[] = [
  listWorkspacesTool,
  getWorkspaceTool,
  createWorkspaceInstanceTool,
  destroyWorkspaceInstanceTool,
  startWorkspaceInstanceTool,
  stopWorkspaceInstanceTool,
  createWorkspaceDefinitionTool,
  modifyWorkspaceDefinitionTool,
  deleteWorkspaceDefinitionTool,
];
```

- [ ] **Step 4: Export the tools and register them**

Add `export * from './workspace-tools.js';` to `packages/core/src/workspace/index.ts`. Register the tools in `packages/runtime/src/LegionProcess.ts` after the process tools:

```ts
import { workspaceTools } from '@legion-collective/core';
// ...
for (const tool of workspaceTools) {
  toolRegistry.register(tool);
}
```

- [ ] **Step 5: Run the test**

Run: `npx vitest run packages/core/src/workspace/workspace-tools.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/workspace
git commit -m "feat(core): add workspace discovery, lifecycle, and definition tools"
```

### Task 13: Web file browser workspace selector

**Files:**

- Modify: `packages/web/src/composables/useWorkspaceFiles.ts`
- Modify: `packages/web/src/views/FilesView.vue`
- Test: `packages/web/src/views/FilesView.test.ts`

**Interfaces:**

- Consumes: `list_workspaces` tool output.
- Produces: `workspace`, `workspaces`, `setWorkspace`, `loadWorkspaces` from `useWorkspaceFiles`; every file tool call includes `workspace` when selected.

- [ ] **Step 1: Update the test fixture and add a failing test**

In `FilesView.test.ts`, extend the mock in `view()`:

```ts
if (name === 'list_workspaces')
  return {
    workspaces: [
      {
        definition: { id: 'team', name: 'Team' },
        instances: [{ id: 'team-1', state: 'running' }],
      },
    ],
    default: { instanceId: 'collective-local', rootPath: '/', legacy: false },
  };
```

Add:

```ts
it('passes the selected workspace to file tools', async () => {
  const wrapper = await view();
  const select = wrapper.get('[data-test="workspace-select"]');
  await select.setValue('team-1');
  await flushPromises();
  expect(
    mocks.execute.mock.calls.some(
      ([name, args]) => name === 'file_list' && args.workspace === 'team-1',
    ),
  ).toBe(true);
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run test --workspace=packages/web -- FilesView.test.ts`
Expected: FAIL — no `workspace-select` element and no `workspace` argument.

- [ ] **Step 3: Add the selector state and call wrapper to `useWorkspaceFiles.ts`**

Add near the top of `useWorkspaceFiles()`:

```ts
const workspace = ref<string>();
const workspaces = ref<Array<{ id: string; name: string; state?: string }>>([]);

function call<T>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
  return execute<T>(tool, {
    ...args,
    ...(workspace.value ? { workspace: workspace.value } : {}),
  });
}

async function loadWorkspaces(): Promise<void> {
  try {
    const data = await execute<{
      workspaces?: Array<{
        definition: { id: string; name: string };
        instances?: Array<{ id: string; state: string }>;
      }>;
    }>('list_workspaces');
    const options: Array<{ id: string; name: string; state?: string }> = [];
    for (const entry of data.workspaces ?? []) {
      for (const instance of entry.instances ?? []) {
        options.push({
          id: instance.id,
          name: `${entry.definition.name} (${instance.state})`,
          state: instance.state,
        });
      }
    }
    workspaces.value = options;
  } catch {
    workspaces.value = [];
  }
}

function setWorkspace(id?: string): void {
  if (id === workspace.value) return;
  workspace.value = id;
  clearWorkspace();
  access.value = 'pending';
  void verify();
}
```

Replace the three `execute` calls with `call`:

- In `list()`: `const result = await call<Listing>('file_list', { ... });`
- In `open()`: `const data = await call<Exact>('file_read', { path, mode: 'exact', rootId: originalRoot });`
- In `mutate()`: `const result = await call<T>(tool, args);`

In `verify()`, after the grant check and before `list('.', true)`, add:

```ts
await loadWorkspaces();
```

Return the new values from the composable:

```ts
return {
  // ...existing returns...
  workspace,
  workspaces,
  setWorkspace,
  loadWorkspaces,
};
```

- [ ] **Step 4: Add the selector to `FilesView.vue`**

Destructure the new values:

```ts
const { workspace, workspaces, setWorkspace } = files;
```

Add near the existing filter input in the template:

```vue
<label class="text-xs text-muted">
  Workspace
  <select
    data-test="workspace-select"
    class="ml-2 rounded border border-line bg-surface px-2 py-1 text-sm"
    :value="workspace ?? ''"
    @change="setWorkspace(($event.target as HTMLSelectElement).value || undefined)"
  >
    <option value="">Default</option>
    <option v-for="option in workspaces" :key="option.id" :value="option.id">
      {{ option.name }}
    </option>
  </select>
</label>
```

- [ ] **Step 5: Run the web test**

Run: `npm run test --workspace=packages/web -- FilesView.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/web/src/composables/useWorkspaceFiles.ts packages/web/src/views/FilesView.vue packages/web/src/views/FilesView.test.ts
git commit -m "feat(web): add workspace selector to the file browser"
```

---

### Task 14: Web workspaces view, route, and navigation

**Files:**

- Create: `packages/web/src/views/WorkspacesView.vue`, `packages/web/src/views/WorkspacesView.test.ts`
- Modify: `packages/web/src/router/index.ts`, `packages/web/src/shell/AppShell.vue`

**Interfaces:**

- Consumes: `list_workspaces`, `create_workspace_instance`, `destroy_workspace_instance`, `start_workspace_instance`, `stop_workspace_instance`, `create_workspace_definition`, `modify_workspace_definition`, `delete_workspace_definition`.
- Produces: `/workspaces` route and nav link.

- [ ] **Step 1: Write the failing test**

```ts
import { beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import WorkspacesView from './WorkspacesView.vue';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../composables/useLegionApi.js', () => ({
  useLegionApi: () => ({ execute: mocks.execute }),
}));

beforeEach(() => {
  mocks.execute.mockReset();
  mocks.execute.mockImplementation(async (name: string) => {
    if (name === 'list_workspaces') {
      return {
        workspaces: [
          {
            definition: { id: 'team', name: 'Team', lifecycle: 'persistent' },
            instances: [{ id: 'ws-1', state: 'running', provider: 'local' }],
          },
        ],
        default: { instanceId: 'collective-local', rootPath: '/', legacy: false },
      };
    }
    if (name === 'create_workspace_instance') return { id: 'ws-2', state: 'stopped' };
    if (name === 'destroy_workspace_instance') return { id: 'ws-1' };
    if (name === 'start_workspace_instance') return { id: 'ws-1', state: 'running' };
    if (name === 'stop_workspace_instance') return { id: 'ws-1', state: 'stopped' };
    throw new Error(`unexpected tool: ${name}`);
  });
});

it('lists definitions and instances', async () => {
  const wrapper = mount(WorkspacesView);
  await flushPromises();
  expect(wrapper.text()).toContain('Team');
  expect(wrapper.text()).toContain('ws-1');
});

it('creates an instance through the lifecycle tool', async () => {
  const wrapper = mount(WorkspacesView);
  await flushPromises();
  await wrapper.get('[data-test="create-instance-team"]').trigger('click');
  await flushPromises();
  expect(
    mocks.execute.mock.calls.some(
      ([name, args]) => name === 'create_workspace_instance' && args.definitionId === 'team',
    ),
  ).toBe(true);
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run test --workspace=packages/web -- WorkspacesView.test.ts`
Expected: FAIL — component not found.

- [ ] **Step 3: Implement `WorkspacesView.vue`**

```vue
<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useLegionApi } from '../composables/useLegionApi.js';

type Instance = { id: string; state: string; provider?: string };
type Definition = { id: string; name: string; lifecycle: string };
type Entry = { definition: Definition; instances: Instance[] };
type Listing = { workspaces: Entry[]; default: unknown; defaultError?: string };

const { execute } = useLegionApi();
const entries = ref<Entry[]>([]);
const defaultWorkspace = ref<unknown>(null);
const defaultError = ref('');
const error = ref('');
const busy = ref(false);
const definitionJson = ref('');

async function load(): Promise<void> {
  error.value = '';
  try {
    const data = await execute<Listing>('list_workspaces');
    entries.value = data.workspaces ?? [];
    defaultWorkspace.value = data.default ?? null;
    defaultError.value = data.defaultError ?? '';
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not load workspaces.';
  }
}

async function run(tool: string, args: Record<string, unknown>): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await execute(tool, args);
    await load();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

function createInstance(definitionId: string): Promise<void> {
  return run('create_workspace_instance', { definitionId });
}

function createDefinition(): Promise<void> {
  let definition: unknown;
  try {
    definition = JSON.parse(definitionJson.value);
  } catch {
    error.value = 'Definition JSON is invalid.';
    return Promise.resolve();
  }
  return run('create_workspace_definition', { definition });
}

onMounted(load);
</script>

<template>
  <section class="p-4">
    <h1 class="text-lg font-semibold">Workspaces</h1>
    <p v-if="error" class="text-sm text-red-600" data-test="error">{{ error }}</p>
    <p v-if="defaultError" class="text-sm text-amber-600" data-test="default-error">
      Default workspace: {{ defaultError }}
    </p>

    <div v-for="entry in entries" :key="entry.definition.id" class="mt-4 border-t border-line pt-3">
      <h2 class="font-medium" data-test="definition-name">{{ entry.definition.name }}</h2>
      <p class="text-xs text-muted">{{ entry.definition.id }} · {{ entry.definition.lifecycle }}</p>
      <ul class="mt-2 space-y-1">
        <li v-for="instance in entry.instances" :key="instance.id" class="flex items-center gap-2">
          <span data-test="instance-id">{{ instance.id }}</span>
          <span class="text-xs text-muted">{{ instance.state }}</span>
          <button
            class="rounded border border-line px-2 py-0.5 text-xs"
            :disabled="busy"
            @click="run('start_workspace_instance', { id: instance.id })"
          >
            Start
          </button>
          <button
            class="rounded border border-line px-2 py-0.5 text-xs"
            :disabled="busy"
            @click="run('stop_workspace_instance', { id: instance.id })"
          >
            Stop
          </button>
          <button
            class="rounded border border-line px-2 py-0.5 text-xs"
            :disabled="busy"
            @click="run('destroy_workspace_instance', { id: instance.id })"
          >
            Destroy
          </button>
        </li>
      </ul>
      <button
        class="mt-2 rounded border border-line px-2 py-0.5 text-xs"
        :data-test="`create-instance-${entry.definition.id}`"
        :disabled="busy"
        @click="createInstance(entry.definition.id)"
      >
        New instance
      </button>
    </div>

    <div class="mt-6 border-t border-line pt-3">
      <h2 class="font-medium">Create definition</h2>
      <textarea
        v-model="definitionJson"
        data-test="definition-json"
        class="mt-2 h-40 w-full rounded border border-line bg-surface p-2 font-mono text-xs"
        placeholder='{"id":"team","name":"Team","lifecycle":"persistent","spec":{"path":"team"},"providers":{"local":{}},"defaultProvider":"local"}'
      />
      <button
        class="mt-2 rounded border border-line px-2 py-0.5 text-xs"
        :disabled="busy"
        @click="createDefinition"
      >
        Save definition
      </button>
    </div>
  </section>
</template>
```

- [ ] **Step 4: Add the route and nav link**

In `packages/web/src/router/index.ts`, add:

```ts
{
  path: '/workspaces',
  component: () => import('../views/WorkspacesView.vue'),
  meta: { requiresAuth: true },
},
```

In `packages/web/src/shell/AppShell.vue`, add a computed:

```ts
const workspacesVisible = computed(() => toolAccess.can('list_workspaces') === 'auto');
```

and a nav link after the Workspace/Files link:

```vue
<RouterLink
  v-if="workspacesVisible"
  to="/workspaces"
  class="px-3 py-1.5 rounded-md text-sm hover:bg-surface"
>
  <span aria-hidden="true" class="max-sm:hidden">🧰</span
  ><span class="sm:ml-1.5">Workspaces</span>
</RouterLink>
```

- [ ] **Step 5: Run the tests**

Run: `npm run test --workspace=packages/web -- WorkspacesView.test.ts FilesView.test.ts AppShell.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/web/src
git commit -m "feat(web): add workspaces view and navigation"
```

---

### Task 15: Compatibility aliases and final verification

**Files:**

- Modify: `packages/core/src/tools/Tool.ts` (already adds `collectiveRoot`; keep alias)
- Modify: `packages/runtime/src/LegionProcess.ts` (set `collectiveRoot` alongside `collectiveWorkspaceRoot`)
- Test: `packages/core/src/collective/workspace-root.test.ts` (add an alias assertion)

**Interfaces:**

- Produces: `collectiveRoot` on `ToolContext` with `collectiveWorkspaceRoot` retained; `WorkspaceConfig` alias retained.

- [ ] **Step 1: Add a compatibility assertion**

In `packages/core/src/collective/workspace-root.test.ts`, add:

```ts
it('keeps the collectiveWorkspaceRoot alias behaviour', () => {
  expect(resolveParticipantWorkspaceRoot({ workspaceRoot: 'a' }, undefined, '/launch')).toBe(
    '/launch/a',
  );
});
```

- [ ] **Step 2: Set both names in runtime contexts**

In `LegionProcess.buildMiddlewareToolContext` and `buildConnectorContext`, ensure the returned context has:

```ts
collectiveRoot: workspaceRoot,
collectiveWorkspaceRoot: workspaceRoot,
```

- [ ] **Step 3: Run the full verification gate**

```bash
npm run format:check
npm run typecheck
npm test
npm run test --workspace=packages/web
```

Expected: all pass. If `format:check` fails, run `npm run format` and re-run.

- [ ] **Step 4: Commit**

```bash
git add packages/core/src packages/runtime/src packages/web/src
git commit -m "chore: workspace compatibility aliases and verification"
```

---

## Self-Review

**Spec coverage (Phase 1):**

- Data model (definition, instance, provider config) — Task 1.
- Provider interface and capability profiles (local) — Task 1, Task 4.
- Session interface split fs/exec — Task 1, Task 4, Task 5.
- Lifecycle (persistent/ephemeral, create/start/stop/destroy, autoStart, capability errors) — Task 8.
- Registry and default resolution order — Task 7.
- Hidden-as-absent ACL — Task 1, Task 7, Task 12.
- `pathPrefix` scopes against the selected workspace root — Task 9b.
- File tools with `workspace` — Task 10.
- Process tools with `workspace` and handle access — Task 11.
- Discovery/lifecycle/definition tools — Task 12.
- Persistence (definitions JSON, instances via Storage) — Task 2, Task 3, Task 9.
- Runtime context and events — Task 1, Task 9, Task 15.
- Web file manager unification — Task 13.
- Web workspaces view — Task 14.
- Compatibility (`WorkspaceConfig` alias, `collectiveRoot` alias, legacy paths) — Task 1, Task 15.
- Testing — each task has a failing test first.

**Deferred to Phase 2–4 plans:** SSH and Docker providers, normalized remote process handles, pluggable provider modules (ACA, Proxmox), file transfer, network/ports, resource limits, snapshots.

**Type consistency check:**

- `WorkspaceRegistryLike.resolve(participant, requested?)` is used by `ToolContext.resolveWorkspace(id?)` via `registry.resolve(participant, id)`.
- `WorkspaceSession.rootPath` is used by file tools for guarded delegation and by `describeDefault`.
- `workspaceId` is on `ProcessHandle` (not `WorkspaceInstance`); process tools resolve `handle.workspaceId`.
- `WorkspaceProvider.create` returns `ProviderInstanceRef`; the registry assigns the instance id.
- `WorkspaceRegistry.createInstanceInternal` takes `creatorId: string`; public `createInstance` passes `participant.id`.

**Placeholder scan:** no TBD/TODO; every step has concrete code or an exact command.
