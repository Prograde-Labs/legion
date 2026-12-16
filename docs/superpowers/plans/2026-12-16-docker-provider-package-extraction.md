# Docker Workspace Provider Package Extraction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extract the Docker workspace provider into an optional package loaded through an explicit `module` config field, remove Docker runtime dependencies from core, and exclude the provider from the default Docker image.

**Architecture:** Core keeps built-in `local`/`memory` providers and gains a fail-fast dynamic provider loader that resolves a configured module, calls its `createProvider(context)` factory, and validates the returned provider. The Docker implementation, tests, option validation, fake client, and `dockerode`/`tar-stream` dependencies move to `packages/workspace-provider-docker`, which imports only the public core provider-SDK surface. The default Docker image still builds all packages but installs/copies only production runtime workspaces, omitting the provider package and its dependencies.

**Tech Stack:** TypeScript ESM, npm workspaces, Vitest, Node `createRequire`/dynamic `import()`, Vue web package untouched, Docker multi-stage build.

**Spec:** `docs/superpowers/specs/2026-12-16-docker-provider-package-extraction-design.md`

## Global Constraints

- New package: `packages/workspace-provider-docker`, npm name `@legion-collective/workspace-provider-docker`.
- Docker provider config uses explicit `module`, e.g. `{ "name": "docker", "kind": "docker", "module": "@legion-collective/workspace-provider-docker", "options": { ... } }`.
- Built-in `local`/`memory`, disabled entries, and reserved-name behavior remain unchanged.
- Every other enabled provider must have a non-empty `module`; load failures throw `WorkspaceValidationError` naming provider/module and preserving `cause`.
- Move backend/runtime implementation, tests, validation, options parsing, integration test, and fake client; keep Docker config types in `@legion-collective/types` and Docker fields in Web UI unchanged.
- Preserve existing Docker provider behavior, definition schema, provider state, process backend behavior, and UI form.
- Remove `dockerode`, `tar-stream`, `@types/dockerode`, and `@types/tar-stream` from `@legion-collective/core`; core does not depend on the Docker provider package.
- Default Docker image excludes the provider package, compiled output, and transitive dependencies; no separate Docker-enabled image flavor in this scope.
- Docker integration tests remain opt-in via `LEGION_DOCKER_INTEGRATION=1` with optional `LEGION_DOCKER_TEST_IMAGE` (default `debian:bookworm-slim`).
- Required verification: `npm run format:check`, `npm run typecheck`, `npm test`, `npm run test --workspace=packages/web`, `npm run build --workspace=packages/web`, Docker image packaging check, plus live Teams instance update/restart/smoke test.
- Leave prior Docker spec/plan documents untouched as historical records.

---

### Task 1: Expose the public workspace provider SDK surface from core

**Files:**

- Create: `packages/core/src/workspace/providers/WorkspaceProviderModule.ts`
- Modify: `packages/core/src/workspace/errors.ts` (`WorkspaceValidationError` constructor)
- Modify: `packages/core/src/workspace/index.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/src/workspace/errors.test.ts`

**Interfaces:**

- Produces: `WorkspaceProviderModuleContext` with `{ name, kind, options, collectiveRoot, processManager, eventBus? }`.
- Produces: `WorkspaceProviderFactory = (context: WorkspaceProviderModuleContext) => WorkspaceProvider | Promise<WorkspaceProvider>`.
- Produces: core barrel exports for `ProcessBackend` types, workspace errors, `withKeyedLock`, and the module context/factory types.
- Produces: `new WorkspaceValidationError(message, options?: ErrorOptions)` preserving `cause`.

- [ ] **Step 1: Write the failing cause-preservation test**

Create `packages/core/src/workspace/errors.test.ts`:

```ts
import { WorkspaceValidationError } from './errors.js';

it('preserves cause on WorkspaceValidationError', () => {
  const cause = new Error('underlying');
  const error = new WorkspaceValidationError('outer', { cause });

  expect(error).toBeInstanceOf(WorkspaceValidationError);
  expect(error.message).toBe('outer');
  expect(error.cause).toBe(cause);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/workspace/errors.test.ts`
Expected: FAIL because `error.cause` is `undefined`.

- [ ] **Step 3: Add the SDK types, exports, and error cause support**

Create `packages/core/src/workspace/providers/WorkspaceProviderModule.ts`:

```ts
import type { WorkspaceProvider } from '@legion-collective/types';
import type { EventBus } from '../../events/EventBus.js';
import type { ProcessManager } from '../../process/ProcessManager.js';

export interface WorkspaceProviderModuleContext {
  readonly name: string;
  readonly kind: string;
  readonly options: Record<string, unknown>;
  readonly collectiveRoot: string;
  readonly processManager: ProcessManager;
  readonly eventBus?: EventBus;
}

export type WorkspaceProviderFactory = (
  context: WorkspaceProviderModuleContext,
) => WorkspaceProvider | Promise<WorkspaceProvider>;
```

Update `WorkspaceValidationError` in `packages/core/src/workspace/errors.ts`:

```ts
export class WorkspaceValidationError extends Error {
  readonly code = 'workspace_validation';
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkspaceValidationError';
  }
}
```

Add to `packages/core/src/workspace/index.ts`:

```ts
export * from './providers/WorkspaceProviderModule.js';
```

Add to `packages/core/src/index.ts`:

```ts
export * from './process/ProcessBackend.js';
export { withKeyedLock } from './storage/keyed-lock.js';
```

- [ ] **Step 4: Run the test and type build**

Run:

```sh
npx vitest run packages/core/src/workspace/errors.test.ts
npm run build --workspace=packages/core
```

Expected: PASS and successful core build.

- [ ] **Step 5: Commit**

```sh
git add packages/core/src/workspace/errors.ts \
  packages/core/src/workspace/errors.test.ts \
  packages/core/src/workspace/providers/WorkspaceProviderModule.ts \
  packages/core/src/workspace/index.ts \
  packages/core/src/index.ts
git commit -m "feat(core): expose workspace provider SDK surface"
```

---

### Task 2: Add the fail-fast external workspace provider loader

**Files:**

- Create: `packages/core/src/workspace/providers/loadExternalWorkspaceProvider.ts`
- Test: `packages/core/src/workspace/providers/loadExternalWorkspaceProvider.test.ts`

**Interfaces:**

- Consumes: `WorkspaceProviderModuleContext`, `WorkspaceProviderFactory` from Task 1; `WorkspaceValidationError` from core errors.
- Produces: `loadExternalWorkspaceProvider(config: WorkspaceProviderConfig, deps: { collectiveRoot, processManager, eventBus? }): Promise<WorkspaceProvider>`.
- Produces resolution behavior: absolute path → file URL; relative path (`./`, `../`, `.`, `..`) → resolved from `collectiveRoot`; bare specifier → `collectiveRoot` package resolution first, then Legion installation resolution via `createRequire(import.meta.url)`.
- Produces fail-fast `WorkspaceValidationError` messages of the form `Failed to load workspace provider '<name>' from module '<module>': <detail>` with original error as `cause`.

- [ ] **Step 1: Write failing loader tests**

Create `packages/core/src/workspace/providers/loadExternalWorkspaceProvider.test.ts`:

```ts
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WorkspaceProviderConfig } from '@legion-collective/types';
import { EventBus } from '../../events/EventBus.js';
import { ProcessManager } from '../../process/ProcessManager.js';
import { MemoryStorage } from '../../storage/MemoryStorage.js';
import { WorkspaceValidationError } from '../errors.js';
import { loadExternalWorkspaceProvider } from './loadExternalWorkspaceProvider.js';
import type { WorkspaceProviderModuleContext } from './WorkspaceProviderModule.js';

const CAPABILITIES = `{
  static: false,
  create: true,
  destroy: true,
  start: true,
  stop: true,
  fs: true,
  exec: true,
  interactive: true,
  tty: true,
}`;

function providerBody({
  name = 'context.name',
  kind = 'context.kind',
  open = true,
}: {
  name?: string;
  kind?: string;
  open?: boolean;
} = {}): string {
  return `
  return {
    name: ${name},
    kind: ${kind},
    capabilities: ${CAPABILITIES},
    ${open ? "async open() { throw new Error('unused'); }," : ''}
  };`;
}

function syncProviderSource(body = providerBody(), captureContext = false): string {
  return `
export function createProvider(context) {
  ${captureContext ? 'globalThis.__legionProviderContext = context;' : ''}
  ${body}
}`;
}

function asyncProviderSource(): string {
  return `
export async function createProvider(context) {
  return {
    name: context.name,
    kind: context.kind,
    capabilities: ${CAPABILITIES},
    async open() { throw new Error('unused'); },
  };
}`;
}

function capturedContext(): WorkspaceProviderModuleContext | undefined {
  return (globalThis as unknown as { __legionProviderContext?: WorkspaceProviderModuleContext })
    .__legionProviderContext;
}

describe('loadExternalWorkspaceProvider', () => {
  let root: string;
  let processManager: ProcessManager;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-provider-loader-'));
    processManager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
    (
      globalThis as unknown as { __legionProviderContext?: WorkspaceProviderModuleContext }
    ).__legionProviderContext = undefined;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeFixture(relativePath: string, source: string): Promise<string> {
    const path = join(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, source, 'utf8');
    return path;
  }

  function config(
    module: string | undefined,
    overrides: Partial<WorkspaceProviderConfig> = {},
  ): WorkspaceProviderConfig {
    return {
      name: 'external',
      kind: 'fixture',
      ...(module === undefined ? {} : { module }),
      ...overrides,
    };
  }

  function load(
    module: string | undefined,
    overrides: Partial<WorkspaceProviderConfig> = {},
    eventBus = new EventBus(),
  ) {
    return loadExternalWorkspaceProvider(config(module, overrides), {
      collectiveRoot: root,
      processManager,
      eventBus,
    });
  }

  it('rejects enabled providers without a non-empty module field', async () => {
    for (const module of [undefined, '', '   ']) {
      await expect(load(module)).rejects.toMatchObject({
        name: 'WorkspaceValidationError',
        message: expect.stringMatching(/workspace provider 'external'.*requires.*module/i),
      });
    }
  });

  it('wraps unresolvable modules with provider/module attribution and a cause', async () => {
    const error = await load('legion-missing-provider-module').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkspaceValidationError);
    expect((error as Error).message).toContain("workspace provider 'external'");
    expect((error as Error).message).toContain("module 'legion-missing-provider-module'");
    expect((error as Error).cause).toBeInstanceOf(Error);
  });

  it('rejects modules without a function createProvider export', async () => {
    for (const [file, source] of [
      ['no-export.mjs', 'export const other = true;'],
      ['not-function.mjs', 'export const createProvider = 42;'],
    ] as const) {
      const modulePath = await writeFixture(file, `${source}\n`);
      const error = await load(modulePath).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(WorkspaceValidationError);
      expect((error as Error).message).toContain(
        "does not export a named 'createProvider' function",
      );
      expect((error as Error).cause).toBeInstanceOf(Error);
    }
  });

  it('supports synchronous factories and passes the full context', async () => {
    const modulePath = await writeFixture('sync-provider.mjs', syncProviderSource(undefined, true));
    const eventBus = new EventBus();
    const provider = await load(modulePath, { name: 'custom', options: { answer: 42 } }, eventBus);

    expect(provider).toMatchObject({ name: 'custom', kind: 'fixture' });
    expect(provider.capabilities).toMatchObject({ create: true, fs: true, exec: true });
    const context = capturedContext();
    expect(context).toMatchObject({
      name: 'custom',
      kind: 'fixture',
      options: { answer: 42 },
      collectiveRoot: root,
    });
    expect(context?.processManager).toBe(processManager);
    expect(context?.eventBus).toBe(eventBus);
  });

  it('supports asynchronous factories', async () => {
    const modulePath = await writeFixture('async-provider.mjs', asyncProviderSource());
    const provider = await load(modulePath);

    expect(provider).toMatchObject({ name: 'external', kind: 'fixture' });
    expect(provider.capabilities).toMatchObject({ start: true, tty: true });
  });

  it('attaches factory failures as WorkspaceValidationError causes', async () => {
    const modulePath = await writeFixture(
      'throws.mjs',
      "export function createProvider() { throw new Error('factory exploded'); }\n",
    );
    const error = await load(modulePath).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(WorkspaceValidationError);
    expect((error as Error).message).toMatch(
      /workspace provider 'external' from module .*: factory exploded/,
    );
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(((error as Error).cause as Error).message).toBe('factory exploded');
  });

  it('rejects invalid provider shapes and name/kind mismatches', async () => {
    const cases = [
      [
        'null-provider.mjs',
        'export function createProvider() { return null; }',
        'return an object',
      ],
      [
        'no-open.mjs',
        syncProviderSource(providerBody({ open: false })),
        'does not implement open()',
      ],
      [
        'wrong-name.mjs',
        syncProviderSource(providerBody({ name: "'other'" })),
        "does not match configured name 'external'",
      ],
      [
        'wrong-kind.mjs',
        syncProviderSource(providerBody({ kind: "'other'" })),
        "does not match configured kind 'fixture'",
      ],
    ] as const;

    for (const [file, source, detail] of cases) {
      const modulePath = await writeFixture(file, source);
      await expect(load(modulePath)).rejects.toMatchObject({
        name: 'WorkspaceValidationError',
        message: expect.stringContaining(detail),
      });
    }
  });

  it('resolves absolute and relative module paths', async () => {
    const absolute = await writeFixture('absolute-provider.mjs', syncProviderSource());
    expect((await load(absolute)).name).toBe('external');

    await writeFixture('nested/relative-provider.mjs', syncProviderSource());
    expect((await load('./nested/relative-provider.mjs')).name).toBe('external');
  });

  it('resolves bare package specifiers from the workspace first', async () => {
    await writeFile(join(root, 'package.json'), '{"name":"fixture","private":true}\n', 'utf8');
    const packageDir = join(root, 'node_modules', 'fixture-provider');
    await mkdir(packageDir, { recursive: true });
    await writeFile(
      join(packageDir, 'package.json'),
      JSON.stringify({
        name: 'fixture-provider',
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
      }),
      'utf8',
    );
    await writeFile(join(packageDir, 'index.js'), syncProviderSource(), 'utf8');

    const provider = await load('fixture-provider');
    expect(provider.name).toBe('external');
  });

  it('falls back to packages resolvable from the Legion installation', async () => {
    const error = await load('tar-stream').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkspaceValidationError);
    expect((error as Error).message).toContain("does not export a named 'createProvider' function");
    expect((error as Error).message).not.toContain("Cannot resolve module 'tar-stream'");
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run packages/core/src/workspace/providers/loadExternalWorkspaceProvider.test.ts`
Expected: FAIL because `loadExternalWorkspaceProvider.ts` does not exist.

- [ ] **Step 3: Implement the loader**

Create `packages/core/src/workspace/providers/loadExternalWorkspaceProvider.ts`:

```ts
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WorkspaceProvider, WorkspaceProviderConfig } from '@legion-collective/types';
import type { EventBus } from '../../events/EventBus.js';
import type { ProcessManager } from '../../process/ProcessManager.js';
import { WorkspaceValidationError } from '../errors.js';
import type {
  WorkspaceProviderFactory,
  WorkspaceProviderModuleContext,
} from './WorkspaceProviderModule.js';

export interface LoadExternalWorkspaceProviderDeps {
  collectiveRoot: string;
  processManager: ProcessManager;
  eventBus?: EventBus;
}

const REQUIRED_CAPABILITIES = [
  'static',
  'create',
  'destroy',
  'start',
  'stop',
  'fs',
  'exec',
  'interactive',
  'tty',
] as const;

function resolveFrom(baseFile: string, spec: string): string | undefined {
  try {
    return createRequire(baseFile).resolve(spec);
  } catch {
    return undefined;
  }
}

function resolveModuleSpec(spec: string, collectiveRoot: string): string {
  if (isAbsolute(spec)) return pathToFileURL(spec).href;
  if (spec.startsWith('.')) return pathToFileURL(resolve(collectiveRoot, spec)).href;

  const fromWorkspace = resolveFrom(join(collectiveRoot, 'package.json'), spec);
  if (fromWorkspace) return pathToFileURL(fromWorkspace).href;

  const fromInstallation = resolveFrom(import.meta.url, spec);
  if (fromInstallation) return pathToFileURL(fromInstallation).href;

  throw new Error(
    `Cannot resolve module '${spec}' from workspace '${collectiveRoot}' or Legion installation`,
  );
}

function assertWorkspaceProvider(
  value: unknown,
  config: WorkspaceProviderConfig,
): asserts value is WorkspaceProvider {
  if (!value || typeof value !== 'object') {
    throw new Error('provider factory did not return an object');
  }
  const provider = value as Partial<WorkspaceProvider>;
  if (provider.name !== config.name) {
    throw new Error(
      `provider name '${String(provider.name)}' does not match configured name '${config.name}'`,
    );
  }
  if (provider.kind !== config.kind) {
    throw new Error(
      `provider kind '${String(provider.kind)}' does not match configured kind '${config.kind}'`,
    );
  }
  if (typeof provider.open !== 'function') {
    throw new Error('provider does not implement open()');
  }
  const capabilities = provider.capabilities as Record<string, unknown> | undefined;
  if (
    !capabilities ||
    typeof capabilities !== 'object' ||
    REQUIRED_CAPABILITIES.some((key) => typeof capabilities[key] !== 'boolean')
  ) {
    throw new Error('provider capabilities are invalid');
  }
}

export async function loadExternalWorkspaceProvider(
  config: WorkspaceProviderConfig,
  deps: LoadExternalWorkspaceProviderDeps,
): Promise<WorkspaceProvider> {
  const moduleSpec = config.module?.trim();
  if (!moduleSpec) {
    throw new WorkspaceValidationError(
      `Workspace provider '${config.name}' (kind '${config.kind}') requires a non-empty module path`,
    );
  }

  try {
    const moduleUrl = resolveModuleSpec(moduleSpec, deps.collectiveRoot);
    const mod = (await import(moduleUrl)) as { createProvider?: unknown };
    if (typeof mod.createProvider !== 'function') {
      throw new Error("module does not export a named 'createProvider' function");
    }
    const context: WorkspaceProviderModuleContext = {
      name: config.name,
      kind: config.kind,
      options: config.options ?? {},
      collectiveRoot: deps.collectiveRoot,
      processManager: deps.processManager,
      eventBus: deps.eventBus,
    };
    const provider = await (mod.createProvider as WorkspaceProviderFactory)(context);
    assertWorkspaceProvider(provider, config);
    return provider;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorkspaceValidationError(
      `Failed to load workspace provider '${config.name}' from module '${moduleSpec}': ${detail}`,
      { cause: error },
    );
  }
}
```

- [ ] **Step 4: Run the loader tests and core build**

Run:

```sh
npx vitest run packages/core/src/workspace/providers/loadExternalWorkspaceProvider.test.ts
npm run build --workspace=packages/core
```

Expected: all loader tests PASS; core builds.

- [ ] **Step 5: Commit**

```sh
git add packages/core/src/workspace/providers/loadExternalWorkspaceProvider.ts \
  packages/core/src/workspace/providers/loadExternalWorkspaceProvider.test.ts
git commit -m "feat(core): load external workspace providers from module config"
```

---

### Task 3: Register configured providers through the generic loader

**Files:**

- Modify: `packages/core/src/workspace/createWorkspaceRegistry.ts`
- Test: `packages/core/src/workspace/createWorkspaceRegistry.test.ts`

**Interfaces:**

- Consumes: `loadExternalWorkspaceProvider` from Task 2.
- Produces: registry flow that keeps built-in `local`/`memory`, skips disabled/reserved entries, and delegates all other enabled providers to the loader.
- Produces: fail-fast registry creation for an enabled non-built-in provider missing `module`.

- [ ] **Step 1: Replace Docker-specific registry tests with external-module tests**

Update the imports at the top of `packages/core/src/workspace/createWorkspaceRegistry.test.ts` from:

```ts
import { mkdtemp, rm } from 'node:fs/promises';
```

to:

```ts
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
```

Remove Docker expectations and replace the two Docker tests (`registers configured Docker providers...` and `rejects invalid Docker provider options...`) with:

```ts
it('registers an enabled external provider resolved from its configured module', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-create-'));
  try {
    const modulePath = join(root, 'external-provider.mjs');
    await writeFile(
      modulePath,
      `export function createProvider(context) {
          return {
            name: context.name,
            kind: context.kind,
            capabilities: {
              static: false,
              create: true,
              destroy: true,
              start: true,
              stop: true,
              fs: true,
              exec: true,
              interactive: true,
              tty: true,
            },
            async open() { throw new Error('unused'); },
          };
        }\n`,
      'utf8',
    );
    const processManager = new ProcessManager({
      storage: new MemoryStorage(),
      workspaceRoot: root,
    });
    const registry = await createWorkspaceRegistry({
      collectiveRoot: root,
      storage: new MemoryStorage(),
      processManager,
      providers: [
        {
          name: 'external',
          kind: 'fixture',
          module: modulePath,
          options: { answer: 42 },
        },
      ],
    });
    const providers = registry.listProviders();
    expect(providers.find((item) => item.name === 'external')).toMatchObject({
      name: 'external',
      kind: 'fixture',
      capabilities: {
        create: true,
        fs: true,
        exec: true,
        interactive: true,
        tty: true,
      },
    });
    await registry.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects an enabled non-built-in provider without module', async () => {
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
        providers: [{ name: 'mystery', kind: 'unknown' }],
      }),
    ).rejects.toMatchObject({
      name: 'WorkspaceValidationError',
      message: expect.stringMatching(/workspace provider 'mystery'.*requires.*module/i),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
```

Update the reserved-name test config to include a disabled no-module entry, which must be skipped:

```ts
        providers: [
          { name: 'local', kind: 'memory' },
          { name: 'mystery', kind: 'unknown', enabled: false },
        ],
```

- [ ] **Step 2: Run the registry tests to verify failure**

Run: `npx vitest run packages/core/src/workspace/createWorkspaceRegistry.test.ts`
Expected: FAIL because the registry still imports Docker code and ignores/special-cases `kind: 'docker'`/unknown providers.

- [ ] **Step 3: Update `createWorkspaceRegistry` to use the loader**

In `packages/core/src/workspace/createWorkspaceRegistry.ts`:

1. Remove the three Docker imports (`DockerodeDockerClient`, `resolveDockerProviderOptions`, `DockerWorkspaceProvider`).
2. Import `loadExternalWorkspaceProvider` from `./providers/loadExternalWorkspaceProvider.js`.
3. Replace the `else if (config.kind === 'docker')` branch with:

```ts
    } else {
      const provider = await loadExternalWorkspaceProvider(config, {
        collectiveRoot: options.collectiveRoot,
        processManager: options.processManager,
        eventBus: options.eventBus,
      });
      registry.registerProvider(provider);
    }
```

The resulting loop keeps:

```ts
for (const config of options.providers ?? []) {
  if (config.enabled === false) continue;
  if (RESERVED_PROVIDER_NAMES.has(config.name)) continue;
  if (config.kind === 'local') {
    registry.registerProvider(
      new LocalWorkspaceProvider(config.name, {
        collectiveRoot: options.collectiveRoot,
        processManager: options.processManager,
      }),
    );
  } else if (config.kind === 'memory') {
    registry.registerProvider(new InMemoryWorkspaceProvider(config.name));
  } else {
    const provider = await loadExternalWorkspaceProvider(config, {
      collectiveRoot: options.collectiveRoot,
      processManager: options.processManager,
      eventBus: options.eventBus,
    });
    registry.registerProvider(provider);
  }
}
```

- [ ] **Step 4: Run the registry and loader tests**

Run:

```sh
npx vitest run packages/core/src/workspace/createWorkspaceRegistry.test.ts packages/core/src/workspace/providers/loadExternalWorkspaceProvider.test.ts
npm run build --workspace=packages/core
```

Expected: PASS and successful core build.

- [ ] **Step 5: Commit**

```sh
git add packages/core/src/workspace/createWorkspaceRegistry.ts \
  packages/core/src/workspace/createWorkspaceRegistry.test.ts
git commit -m "refactor(core): register external workspace providers via module loader"
```

---

### Task 4: Extract the Docker provider package and factory entry point

**Files:**

- Create: `packages/workspace-provider-docker/package.json`
- Create: `packages/workspace-provider-docker/tsconfig.json`
- Create: `packages/workspace-provider-docker/src/index.ts`
- Move: `packages/core/src/workspace/providers/docker/**` → `packages/workspace-provider-docker/src/**`
- Test: `packages/workspace-provider-docker/src/index.test.ts`
- Modify: `package.json` (root workspaces)
- Modify: `tsconfig.json` (root reference)
- Modify: `packages/core/package.json` (remove Docker dependencies/types)
- Modify: `packages/core/src/workspace/index.ts` (remove Docker exports)
- Update: `package-lock.json` via `npm install`

**Interfaces:**

- Produces: `@legion-collective/workspace-provider-docker` package with named export `createProvider(context: WorkspaceProviderModuleContext): DockerWorkspaceProvider`.
- Produces: package exports for `DockerWorkspaceProvider`, `DockerWorkspaceProviderOptions`, `DockerodeDockerClient`, and `resolveDockerProviderOptions`.
- Consumes: public core exports `WorkspaceProviderModuleContext`, `ProcessManager`, `ProcessBackend` types, workspace errors, `withKeyedLock`; public types from `@legion-collective/types`.

- [ ] **Step 1: Create package metadata and move the provider files**

Create `packages/workspace-provider-docker/package.json`:

```json
{
  "name": "@legion-collective/workspace-provider-docker",
  "license": "Apache-2.0",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "scripts": {
    "build": "tsc --build"
  },
  "dependencies": {
    "@legion-collective/core": "*",
    "@legion-collective/types": "*",
    "dockerode": "^5.0.1",
    "tar-stream": "^3.3.0"
  },
  "devDependencies": {
    "@types/dockerode": "^4.0.2",
    "@types/tar-stream": "^3.1.5"
  }
}
```

Create `packages/workspace-provider-docker/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": "./src",
    "outDir": "./dist"
  },
  "references": [{ "path": "../types" }, { "path": "../core" }],
  "include": ["src/**/*.ts"],
  "exclude": ["src/**/*.test.ts", "src/test-support"]
}
```

Update root `package.json` workspaces:

```json
  "workspaces": [
    "packages/types",
    "packages/core",
    "packages/workspace-provider-docker",
    "packages/runtime",
    "packages/web",
    "packages/e2e"
  ],
```

Update root `tsconfig.json` references:

```json
{
  "files": [],
  "references": [
    { "path": "packages/types" },
    { "path": "packages/core" },
    { "path": "packages/workspace-provider-docker" },
    { "path": "packages/runtime" },
    { "path": "packages/web" }
  ]
}
```

Update `packages/core/package.json` to remove `dockerode` and `tar-stream` from `dependencies` and remove the `devDependencies` block (which only contained Docker types).

Move the implementation and tests:

```sh
mkdir -p packages/workspace-provider-docker
git mv packages/core/src/workspace/providers/docker packages/workspace-provider-docker/src
```

Rewrite moved imports to use the public core package surface:

```sh
find packages/workspace-provider-docker/src -name '*.ts' -print0 | xargs -0 perl -pi -e "s#from '\.\./\.\./errors\.js'#from '@legion-collective/core'#g; s#from '\.\./\.\./\.\./process/ProcessBackend\.js'#from '@legion-collective/core'#g; s#from '\.\./\.\./\.\./process/ProcessManager\.js'#from '@legion-collective/core'#g; s#from '\.\./\.\./\.\./storage/keyed-lock\.js'#from '@legion-collective/core'#g; s#from '\.\./\.\./\.\./storage/MemoryStorage\.js'#from '@legion-collective/core'#g; s#from '\.\./\.\./createWorkspaceRegistry\.js'#from '@legion-collective/core'#g; s#from '\.\./\.\./WorkspaceRegistry\.js'#from '@legion-collective/core'#g"
```

Remove Docker exports from `packages/core/src/workspace/index.ts`:

```ts
export * from './providers/docker/DockerProviderOptions.js';
export * from './providers/docker/DockerWorkspaceProvider.js';
```

Verify no core source references the moved directory:

```sh
grep -RIn "providers/docker" packages/core/src || true
```

- [ ] **Step 2: Write the failing factory tests**

Create `packages/workspace-provider-docker/src/index.test.ts`:

```ts
import type { ProcessManager, WorkspaceProviderModuleContext } from '@legion-collective/core';
import { WorkspaceValidationError } from '@legion-collective/core';
import { createProvider, DockerWorkspaceProvider } from './index.js';

function context(
  overrides: Partial<WorkspaceProviderModuleContext> = {},
): WorkspaceProviderModuleContext {
  return {
    name: 'docker',
    kind: 'docker',
    options: {},
    collectiveRoot: '/tmp/legion',
    processManager: {} as ProcessManager,
    ...overrides,
  };
}

it('constructs a Docker provider with validated options and context wiring', () => {
  const processManager = {} as ProcessManager;
  const provider = createProvider(
    context({
      name: 'docker-custom',
      options: {
        socketPath: '/run/docker.sock',
        allowedMountRoots: ['/srv/workspaces/'],
      },
      processManager,
    }),
  );

  expect(provider).toBeInstanceOf(DockerWorkspaceProvider);
  expect(provider.name).toBe('docker-custom');
  expect(provider.kind).toBe('docker');
  const internals = provider as unknown as {
    options: { socketPath: string; allowedMountRoots: string[] };
    deps: { processManager: ProcessManager };
  };
  expect(internals.options).toEqual({
    socketPath: '/run/docker.sock',
    allowedMountRoots: ['/srv/workspaces'],
  });
  expect(internals.deps.processManager).toBe(processManager);
});

it('rejects invalid Docker provider options with WorkspaceValidationError', () => {
  expect(() => createProvider(context({ options: { socketPath: 'relative.sock' } }))).toThrow(
    WorkspaceValidationError,
  );
  expect(() => createProvider(context({ options: { socketPath: 'relative.sock' } }))).toThrow(
    /socketPath/,
  );
});
```

- [ ] **Step 3: Install workspace metadata, then run the factory tests to verify they fail**

Run:

```sh
npm install --no-audit --no-fund
npm run build --workspace=packages/core
npx vitest run packages/workspace-provider-docker/src/index.test.ts
```

Expected: `npm install` links the new workspace; the test FAILS because `src/index.ts` does not exist yet.

- [ ] **Step 4: Implement the package entry point**

Create `packages/workspace-provider-docker/src/index.ts`:

```ts
import type { WorkspaceProviderModuleContext } from '@legion-collective/core';
import { DockerodeDockerClient } from './DockerodeDockerClient.js';
import { resolveDockerProviderOptions } from './DockerProviderOptions.js';
import { DockerWorkspaceProvider } from './DockerWorkspaceProvider.js';

export { DockerodeDockerClient } from './DockerodeDockerClient.js';
export { resolveDockerProviderOptions } from './DockerProviderOptions.js';
export { DockerWorkspaceProvider } from './DockerWorkspaceProvider.js';
export type { DockerWorkspaceProviderOptions } from './DockerWorkspaceProvider.js';

export function createProvider(context: WorkspaceProviderModuleContext): DockerWorkspaceProvider {
  const options = resolveDockerProviderOptions(context.options);
  return new DockerWorkspaceProvider(context.name, options, {
    processManager: context.processManager,
    clientFactory: () => new DockerodeDockerClient(options.socketPath),
  });
}
```

- [ ] **Step 5: Run the extracted package and core tests**

Run:

```sh
npx vitest run packages/workspace-provider-docker/src packages/core/src/workspace/createWorkspaceRegistry.test.ts packages/core/src/workspace/providers/loadExternalWorkspaceProvider.test.ts packages/core/src/workspace/errors.test.ts
npm run build --workspace=packages/workspace-provider-docker
```

Expected: all unit tests PASS; package lock already includes `packages/workspace-provider-docker`; both the core build from Step 3 and the provider package build pass.

- [ ] **Step 6: Commit**

```sh
git add package.json package-lock.json tsconfig.json \
  packages/core/package.json packages/core/src/workspace/index.ts \
  packages/workspace-provider-docker
git commit -m "refactor(docker): extract Docker workspace provider package"
```

---

### Task 5: Update integration path, default image packaging, and documentation

**Files:**

- Modify: `packages/workspace-provider-docker/src/DockerWorkspaceProvider.integration.test.ts`
- Modify: `Dockerfile`
- Modify: `README.md`
- Modify: `docs/testing.md`

**Interfaces:**

- Consumes: package specifier `@legion-collective/workspace-provider-docker` resolved through external-provider loader; built package output in `packages/workspace-provider-docker/dist`.
- Produces: default Docker runtime stage with only `types`/`core`/`runtime`/`web` workspace manifests and compiled outputs, without provider package or transitive dependencies.

- [ ] **Step 1: Update the opt-in integration test to use module loading**

In `packages/workspace-provider-docker/src/DockerWorkspaceProvider.integration.test.ts`, add near the socket path setup:

```ts
const providerModule = '@legion-collective/workspace-provider-docker';
```

Add `module: providerModule` to all four provider configs:

```ts
// harness()
      {
        name: 'docker',
        kind: 'docker',
        module: providerModule,
        options: { socketPath: options.socketPath ?? socketPath, allowedMountRoots: [root] },
      },

// openRegistry() single-line config
          {
            name: 'docker',
            kind: 'docker',
            module: providerModule,
            options: { socketPath, allowedMountRoots: [h.root] },
          },

// missing daemon registry
            {
              name: 'docker',
              kind: 'docker',
              module: providerModule,
              options: { socketPath: badSocket, allowedMountRoots: [h.root] },
            },

// final registry
            {
              name: 'docker',
              kind: 'docker',
              module: providerModule,
              options: { socketPath, allowedMountRoots: [h.root] },
            },
```

Ensure the integration test imports `createWorkspaceRegistry`, `MemoryStorage`, `ProcessManager`, and `WorkspaceRegistry` from `@legion-collective/core` (the Task 4 move rewrote those imports).

- [ ] **Step 2: Update Dockerfile packaging**

In `Dockerfile`:

1. Add the provider manifest to the build stage install layer:

```dockerfile
COPY package.json package-lock.json ./
COPY packages/types/package.json packages/types/
COPY packages/core/package.json packages/core/
COPY packages/workspace-provider-docker/package.json packages/workspace-provider-docker/
COPY packages/runtime/package.json packages/runtime/
COPY packages/web/package.json packages/web/
COPY packages/e2e/package.json packages/e2e/
RUN npm ci --no-audit --no-fund
```

2. In the `deps` stage, copy only runtime workspace manifests and install only those workspaces in production mode:

```dockerfile
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/types/package.json packages/types/
COPY packages/core/package.json packages/core/
COPY packages/runtime/package.json packages/runtime/
COPY packages/web/package.json packages/web/
# Install only runtime workspaces; optional provider packages and their deps are excluded.
RUN npm ci --omit=dev --no-audit --no-fund \
    --workspace=packages/types \
    --workspace=packages/core \
    --workspace=packages/runtime \
    --workspace=packages/web
```

3. In the runtime stage, copy only the four needed workspace manifests (remove the e2e copy) and only their compiled `dist` outputs. Do **not** copy `packages/workspace-provider-docker/package.json` or its `dist`:

```dockerfile
COPY package.json package-lock.json ./
COPY packages/types/package.json packages/types/
COPY packages/core/package.json packages/core/
COPY packages/runtime/package.json packages/runtime/
COPY packages/web/package.json packages/web/

# Compiled JS from the build stage (dist/ per package + web SPA assets)
COPY --from=build /app/packages/types/dist packages/types/dist
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/runtime/dist packages/runtime/dist
COPY --from=build /app/packages/web/dist packages/web/dist
COPY packages/runtime/bin packages/runtime/bin
```

- [ ] **Step 3: Update README and testing docs**

In `README.md`:

1. Update the Docker provider config example:

```json
{
  "workspaceProviders": [
    {
      "name": "docker",
      "kind": "docker",
      "module": "@legion-collective/workspace-provider-docker",
      "options": {
        "socketPath": "/var/run/docker.sock",
        "allowedMountRoots": ["/srv/legion-workspaces"]
      }
    }
  ]
}
```

2. Add a paragraph after that example explaining required module and default-image omission:

```markdown
Non-built-in providers require a non-empty `module` field. The default Legion Docker image omits `@legion-collective/workspace-provider-docker` and its dependencies (`dockerode`, tar/gRPC packages). To enable the Docker provider, make the package resolvable by installing or linking it in the Legion workspace's `node_modules`, by pointing `module` at an absolute or relative path to its built entry point, or by building a custom image that includes it. A configured provider whose module cannot be resolved fails startup with a workspace validation error.
```

3. Add the optional package to the README architecture package list:

```text
  workspace-provider-docker/ — Optional Docker workspace provider add-on (omitted from default image)
```

In `docs/testing.md`:

1. Add a build prerequisite before the Docker integration commands:

```markdown
Build the workspace first with `npm run build` so the `@legion-collective/workspace-provider-docker` package specifier resolves to its compiled entry point.
```

2. Update the two commands to the new package path:

```sh
LEGION_DOCKER_INTEGRATION=1 npm test -- packages/workspace-provider-docker/src/DockerWorkspaceProvider.integration.test.ts
# optional fixture override
LEGION_DOCKER_INTEGRATION=1 LEGION_DOCKER_TEST_IMAGE=my-fixture:latest npx vitest run packages/workspace-provider-docker/src/DockerWorkspaceProvider.integration.test.ts
```

- [ ] **Step 4: Run opt-in integration test and packaging checks**

Run:

```sh
npm run build
LEGION_DOCKER_INTEGRATION=1 npm test -- packages/workspace-provider-docker/src/DockerWorkspaceProvider.integration.test.ts
docker build -t legion-provider-default-check .
docker run --rm --entrypoint sh legion-provider-default-check -c '
set -e
test ! -e /app/packages/workspace-provider-docker
test ! -e /app/packages/workspace-provider-docker/dist
test ! -e /app/node_modules/dockerode
test ! -e /app/node_modules/@grpc/grpc-js
test ! -e /app/node_modules/tar-stream
test -e /app/packages/runtime/dist/LegionProcess.js
'
```

Expected: integration suite passes when Docker daemon is available (or skips cleanly if unavailable); Docker image builds; all absence checks pass.

- [ ] **Step 5: Verify default-image loader failure clearly names the missing module**

Run:

```sh
tmp=$(mktemp -d /tmp/opencode/legion-default-image-config.XXXXXX)
mkdir -p "$tmp/.legion"
cat > "$tmp/.legion/config.json" <<'JSON'
{
  "workspaceProviders": [
    {
      "name": "docker",
      "kind": "docker",
      "module": "@legion-collective/workspace-provider-docker",
      "options": { "socketPath": "/var/run/docker.sock" }
    }
  ]
}
JSON
set +e
docker run --rm --user "$(id -u):$(id -g)" -v "$tmp:/data" legion-provider-default-check >"$tmp/startup.log" 2>&1
status=$?
set -e
test "$status" -ne 0
grep -F "Failed to load workspace provider 'docker' from module '@legion-collective/workspace-provider-docker'" "$tmp/startup.log"
grep -F "Cannot resolve module '@legion-collective/workspace-provider-docker'" "$tmp/startup.log"
rm -rf "$tmp"
```

Expected: container exits non-zero and logs the provider/module attribution plus the missing-module resolution detail.

- [ ] **Step 6: Commit**

```sh
git add Dockerfile README.md docs/testing.md \
  packages/workspace-provider-docker/src/DockerWorkspaceProvider.integration.test.ts
git commit -m "build: exclude Docker provider from default image"
```

---

### Task 6: Run the full verification gate and update the live Teams instance

**Files:**

- Modify: `/tmp/opencode/teams-socket-live/.legion/config.json` (add `module` field)
- Restart: locally running Teams instance on port `3013`
- Reuse: `/tmp/opencode/legion-docker-smoke-setup.mjs` and `/tmp/opencode/legion-docker-smoke.mjs`

**Interfaces:**

- Consumes: all code, package, docs, and Dockerfile changes from Tasks 1-5.
- Produces: green verification gate, live Teams config with `module: "@legion-collective/workspace-provider-docker"`, restarted process, health response, and Docker workspace smoke result `SMOKE_OK`.

- [ ] **Step 1: Run the repository verification gate**

Run:

```sh
npm run format:check
npm run typecheck
npm test
npm run test --workspace=packages/web
npm run build --workspace=packages/web
LEGION_DOCKER_INTEGRATION=1 npm test -- packages/workspace-provider-docker/src/DockerWorkspaceProvider.integration.test.ts
```

Expected: all commands pass. If formatting fails, run `npx prettier --write <changed files>`, rerun `npm run format:check`, and amend/add a formatting commit before continuing.

- [ ] **Step 2: Reconfirm the default Docker image checks**

Run:

```sh
docker build -t legion-provider-default-check .
docker run --rm --entrypoint sh legion-provider-default-check -c '
set -e
test ! -e /app/packages/workspace-provider-docker
test ! -e /app/node_modules/dockerode
test ! -e /app/node_modules/@grpc/grpc-js
test ! -e /app/node_modules/tar-stream
test -e /app/packages/runtime/dist/LegionProcess.js
'
docker run -d --rm --name legion-default-image-health -p 3014:3000 \
  -e LEGION_BOOTSTRAP_PASSWORD=local-check legion-provider-default-check
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:3014/api/health; then break; fi
  sleep 1
done
curl -fsS http://127.0.0.1:3014/api/health
docker stop legion-default-image-health
```

Expected: absence checks pass, container starts, and health returns `{"status":"ok",...}`.

- [ ] **Step 3: Back up and update the live Teams config with the required module field**

Run:

```sh
cp /tmp/opencode/teams-socket-live/.legion/config.json \
  /tmp/opencode/teams-socket-live/.legion/config.json.bak-extraction-20261216
cp /tmp/opencode/teams-socket-live/.legion/credentials.json \
  /tmp/opencode/teams-socket-live/.legion/credentials.json.bak-extraction-20261216
node --input-type=module <<'NODE'
import { readFile, writeFile } from 'node:fs/promises';
const path = '/tmp/opencode/teams-socket-live/.legion/config.json';
const config = JSON.parse(await readFile(path, 'utf8'));
const docker = config.workspaceProviders?.find((provider) => provider.name === 'docker');
if (!docker) throw new Error('docker workspace provider missing from live config');
docker.module = '@legion-collective/workspace-provider-docker';
await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
NODE
node -e "const c=require('/tmp/opencode/teams-socket-live/.legion/config.json'); console.log(JSON.stringify(c.workspaceProviders, null, 2))"
```

Expected: config shows `module: "@legion-collective/workspace-provider-docker"` on the `docker` entry.

- [ ] **Step 4: Restart the Teams instance on the new build and check health**

Run:

```sh
test -f /tmp/opencode/teams-docker-provider.pid && kill "$(cat /tmp/opencode/teams-docker-provider.pid)" || true
for i in $(seq 1 20); do
  if ! kill -0 "$(cat /tmp/opencode/teams-docker-provider.pid)" 2>/dev/null; then break; fi
  sleep 0.5
done
LEGION_WORKSPACE=/tmp/opencode/teams-socket-live \
LEGION_SECRETS_KEY="${LEGION_SECRETS_KEY:?set LEGION_SECRETS_KEY}" \
node packages/runtime/bin/legion.js >/tmp/opencode/teams-docker-provider.log 2>&1 &
echo $! >/tmp/opencode/teams-docker-provider.pid
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:3013/api/health; then break; fi
  sleep 1
done
curl -fsS http://127.0.0.1:3013/api/health
```

Expected: health returns `{"status":"ok",...}` and the log has no provider-loader failure.

- [ ] **Step 5: Smoke-test Docker workspace create/exec/delete on the live instance**

Run:

```sh
node /tmp/opencode/legion-docker-smoke-setup.mjs
node /tmp/opencode/legion-docker-smoke.mjs
```

Expected: smoke script prints `SMOKE_OK` with definition/instance IDs after listing provider, creating definition/instance, starting workspace, setup file, file/exec/process operations, restart persistence, and deleting definition.

- [ ] **Step 6: Clean temporary smoke data and restore credentials**

Run:

```sh
node --input-type=module <<'NODE'
import Database from '/home/chris/workspace/threads/2026-12-16-docker-workspace-provider/legion/node_modules/better-sqlite3/lib/index.js';
const db = new Database('/tmp/opencode/teams-socket-live/.legion/legion.sqlite3');
const rows = db
  .prepare("SELECT key FROM storage WHERE key = 'collective/participants/smoke-docker.json' OR value LIKE '%smoke-docker-%'")
  .all();
for (const row of rows) {
  const info = db.prepare('DELETE FROM storage WHERE key = ?').run(row.key);
  console.log('deleted', row.key, 'rows:', info.changes);
}
db.pragma('wal_checkpoint(TRUNCATE)');
db.close();
NODE
cp /tmp/opencode/teams-socket-live/.legion/credentials.json.bak-extraction-20261216 \
  /tmp/opencode/teams-socket-live/.legion/credentials.json
```

Expected: temporary smoke participant/workspace/process rows are gone and credentials are restored to the pre-smoke backup.

- [ ] **Step 7: Commit any verification fixes and push the branch updates**

If earlier steps required fixes, commit them with the relevant task message. Then confirm a clean status and push to the GitHub remote used by PR #36:

```sh
git status --short --branch
git push github feat/docker-workspace-provider
```

Expected: branch is clean before push; PR #36 updates with the extraction commits.

---

## Self-review checklist

- Spec §3 package boundary: Tasks 1 and 4.
- Spec §4 explicit `module` config and fail-fast loader: Tasks 2 and 3.
- Spec §5 metadata, dependency ownership, Dockerfile omission, README/docs updates: Tasks 4 and 5.
- Spec §6 factory/loader/registry tests, opt-in integration path, full verification gate, image check, live Teams update/smoke: Tasks 2-6.
- All error paths preserve `cause` and identify provider/module: Task 2 implementation/tests.
- No Docker imports/exports remain in core; Docker config types and Web UI form untouched: Task 4 plus verification.
