# Multi-Environment Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add environment-aware config and participant overlays to Legion, expose the active environment label to runtime code and the web shell, and ship `dev`/`prod` overlays for the `legion-collective` deployment.

**Architecture:** Legion resolves an optional `LEGION_ENV` label at startup, merges `.legion/config.<env>.json` over base config (name-keyed for `connectors`/`mcpServers`), merges `.legion/collective/participants/<id>.<env>.json` patches over base participants, and threads the label through process/tool/middleware/service/connector contexts. Management tools and the collective MCP `update_agent` gain an optional `environment` target. `legion-collective` gets refreshed participant templates, dev/prod overlays, parameterized compose wiring, and an inert live seed.

**Tech Stack:** TypeScript (strict, ESM, `.js` relative imports), Vitest, Vue 3, Fastify, Node `fs/promises`, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-07-multi-environment-design.md`

## Global Constraints

- Environment labels match `^[a-z][a-z0-9-]*$`, max 32 characters; `local` is reserved.
- Unset or empty `LEGION_ENV` means no environment and must preserve today's behavior.
- `environments` is read from base `.legion/config.json` only; an env overlay may not redefine it.
- Config precedence: system defaults < base `config.json` < `config.<env>.json` < `config.local.json`.
- Routing precedence: system < env overlay < local.
- Plain objects deep-merge; scalars replace; arrays replace **except** `connectors` and `mcpServers` in the env overlay, which merge by `name`.
- An empty env array means "no change"; disable an entry with `enabled: false`.
- Participant patches: top-level fields replace; `tools` merges key-by-key; `null` removes a key/tool; arrays replace.
- Participant IDs match `^[A-Za-z0-9][A-Za-z0-9_-]*$` (no dots).
- Base writes persist the base record, never the effective merged record.
- Env-targeted writes write only the supplied fields into `<id>.<env>.json`.
- `LEGION_ENV` unset performs no env file reads.
- Keep package boundaries: `types` defines shared types, `core` implements the collective, `runtime` hosts it, `web` is a client.
- Use `import type` for type-only imports and `.js` extensions for relative ESM imports.
- Do not edit generated `dist/` files.
- Secrets never enter git.

## File Structure

Legion (worktree `threads/2026-12-07-multi-environment/legion`, branch `feat/multi-environment`):

- `packages/types/src/config.ts` — `environments`, `EnvironmentConfig`, MCP `enabled`.
- `packages/types/src/events.ts` — `process:ready` payload.
- `packages/types/src/middleware.ts` — middleware context label.
- `packages/core/src/environment/environment.ts` — label validation/resolution.
- `packages/core/src/environment/config-merge.ts` — env config merge + name-keyed arrays.
- `packages/core/src/collective/participant-merge.ts` — participant patch merge + validation.
- `packages/core/src/collective/Collective.ts` — env-aware load/read/write.
- `packages/core/src/tools/Tool.ts` — `ToolContext.environment`.
- `packages/core/src/service/LegionService.ts` — `ServiceContext.environment`.
- `packages/core/src/service/ServiceContextImpl.ts` — environment plumbing.
- `packages/core/src/service/ServiceManager.ts` — environment plumbing.
- `packages/core/src/connectors/Connector.ts` — `ConnectorContext.environment`.
- `packages/core/src/middleware/MiddlewareRunner.ts` — middleware context label.
- `packages/core/src/tools/loadMCPSources.ts` — skip disabled MCP servers.
- `packages/core/src/tools/management-tools.ts` — env-targeted participant mutators.
- `packages/core/src/tools/user-tools.ts` — env-targeted user mutators.
- `packages/core/src/tools/approval-authority-tool.ts` — env-targeted authority writes.
- `packages/runtime/src/LegionProcess.ts` — startup resolution/merge/exposure.
- `packages/runtime/src/server/WebConnector.ts` — environment dep.
- `packages/runtime/src/server/routes/health.ts` — health response.
- `packages/runtime/src/server/routes/auth.ts` — `/api/auth/me` response.
- `packages/web/src/composables/useEnvironment.ts` — environment badge data.
- `packages/web/src/shell/AppShell.vue` — badge.

`legion-collective` (edited in place on `master`):

- `config/workspace/.legion/config.json` — `environments`.
- `config/workspace/.legion/config.dev.json`, `config.prod.json`.
- `config/workspace/.legion/collective/participants/*.json` — refreshed roster + patches.
- `deploy/docker-compose.yml`, `deploy/.env.example`, `deploy/README.md`.
- `scripts/provision-workspace.sh` — allow live git-root seeding.
- `src/mcp/update-agent.ts`, `src/mcp/server.ts` — env-targeted `update_agent`.

---

## Task 1: Environment types and label validation

**Files:**

- Modify: `packages/types/src/config.ts`
- Modify: `packages/types/src/events.ts`
- Create: `packages/core/src/environment/environment.ts`
- Create: `packages/core/src/environment/environment.test.ts`
- Modify: `packages/core/src/index.ts`
- Create: `packages/types/type-tests/environment-contracts.ts`
- Modify: `packages/core/src/events/EventBus.test.ts`

**Interfaces:**

- Produces: `ENVIRONMENT_LABEL_PATTERN`, `MAX_ENVIRONMENT_LABEL_LENGTH`, `RESERVED_ENVIRONMENTS`, `EnvironmentError`, `validateEnvironmentLabel(label: unknown): string`, `validateEnvironmentAllowList(value: unknown): string[] | undefined`, `resolveEnvironment(raw: string | null | undefined, allowed?: string[]): string | null`.
- Produces types: `WorkspaceConfig.environments?: string[]`, `EnvironmentConfig`, `MCPServerConfig.enabled?: boolean`, `process:ready` payload `{ workspaceRoot: string; environment: string | null }`.

- [ ] **Step 1: Add the failing environment module test**

```ts
// packages/core/src/environment/environment.test.ts
import { describe, expect, it } from 'vitest';
import {
  EnvironmentError,
  resolveEnvironment,
  validateEnvironmentAllowList,
  validateEnvironmentLabel,
} from './environment.js';

describe('validateEnvironmentLabel', () => {
  it('accepts lower-case labels', () => {
    expect(validateEnvironmentLabel('dev')).toBe('dev');
    expect(validateEnvironmentLabel('prod-2')).toBe('prod-2');
  });

  it('rejects invalid shapes and reserved labels', () => {
    expect(() => validateEnvironmentLabel('Dev')).toThrow(EnvironmentError);
    expect(() => validateEnvironmentLabel('1dev')).toThrow(EnvironmentError);
    expect(() => validateEnvironmentLabel('dev_1')).toThrow(EnvironmentError);
    expect(() => validateEnvironmentLabel('a'.repeat(33))).toThrow(/32/);
    expect(() => validateEnvironmentLabel('local')).toThrow(/reserved/);
  });
});

describe('validateEnvironmentAllowList', () => {
  it('returns undefined when absent', () => {
    expect(validateEnvironmentAllowList(undefined)).toBeUndefined();
  });

  it('accepts a valid list', () => {
    expect(validateEnvironmentAllowList(['dev', 'prod'])).toEqual(['dev', 'prod']);
  });

  it('rejects empty, duplicate, and invalid entries', () => {
    expect(() => validateEnvironmentAllowList([])).toThrow(/non-empty/);
    expect(() => validateEnvironmentAllowList(['dev', 'dev'])).toThrow(/duplicate/);
    expect(() => validateEnvironmentAllowList(['dev', 'Prod'])).toThrow(EnvironmentError);
  });
});

describe('resolveEnvironment', () => {
  it('returns null for unset or empty values', () => {
    expect(resolveEnvironment(undefined)).toBeNull();
    expect(resolveEnvironment(null)).toBeNull();
    expect(resolveEnvironment('')).toBeNull();
  });

  it('returns a valid label', () => {
    expect(resolveEnvironment('dev')).toBe('dev');
  });

  it('enforces the allow-list', () => {
    expect(resolveEnvironment('prod', ['dev', 'prod'])).toBe('prod');
    expect(() => resolveEnvironment('staging', ['dev', 'prod'])).toThrow(/allowed: dev, prod/);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/environment/environment.test.ts`
Expected: FAIL — cannot resolve `./environment.js`.

- [ ] **Step 3: Add the types**

In `packages/types/src/config.ts`:

```ts
export interface MCPServerConfig {
  /** Unique name for this MCP server; used in tool namespace: `mcp__<name>__<tool>`. */
  name: string;
  /** Set false in an environment overlay to disable this server without restating the list. */
  enabled?: boolean;
  // ...existing fields
}

export interface WorkspaceConfig {
  version: '2';
  /** Optional allow-list of valid environment labels. Read from base config only. */
  environments?: string[];
  // ...existing fields
}

/** Shape of .legion/config.<env>.json — a partial override of WorkspaceConfig. */
export interface EnvironmentConfig extends Partial<WorkspaceConfig> {
  routing?: RoutingConfig;
}
```

In `packages/types/src/events.ts`, change:

```ts
'process:ready': { workspaceRoot: string; environment: string | null };
```

- [ ] **Step 4: Implement the environment module**

```ts
// packages/core/src/environment/environment.ts
export const ENVIRONMENT_LABEL_PATTERN = /^[a-z][a-z0-9-]*$/;
export const MAX_ENVIRONMENT_LABEL_LENGTH = 32;
export const RESERVED_ENVIRONMENTS = new Set(['local']);

export class EnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentError';
  }
}

export function validateEnvironmentLabel(label: unknown): string {
  if (typeof label !== 'string' || label.length === 0) {
    throw new EnvironmentError('environment label must be a non-empty string');
  }
  if (label.length > MAX_ENVIRONMENT_LABEL_LENGTH) {
    throw new EnvironmentError(
      `environment label "${label}" exceeds ${MAX_ENVIRONMENT_LABEL_LENGTH} characters`,
    );
  }
  if (!ENVIRONMENT_LABEL_PATTERN.test(label)) {
    throw new EnvironmentError(
      `environment label "${label}" must match ${ENVIRONMENT_LABEL_PATTERN}`,
    );
  }
  if (RESERVED_ENVIRONMENTS.has(label)) {
    throw new EnvironmentError(`environment label "${label}" is reserved`);
  }
  return label;
}

export function validateEnvironmentAllowList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new EnvironmentError('config.environments must be a non-empty array');
  }
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const label = validateEnvironmentLabel(item);
    if (seen.has(label)) {
      throw new EnvironmentError(`duplicate environment label "${label}" in config.environments`);
    }
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

export function resolveEnvironment(
  raw: string | null | undefined,
  allowed?: string[],
): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const label = validateEnvironmentLabel(raw);
  if (allowed && !allowed.includes(label)) {
    throw new EnvironmentError(
      `environment "${label}" is not allowed; allowed: ${allowed.join(', ')}`,
    );
  }
  return label;
}
```

- [ ] **Step 5: Export the module and add the type test**

In `packages/core/src/index.ts`, add:

```ts
export * from './environment/environment.js';
```

```ts
// packages/types/type-tests/environment-contracts.ts
import type { EnvironmentConfig, MCPServerConfig, WorkspaceConfig } from '../src/index.js';

type Equal<TLeft, TRight> =
  (<T>() => T extends TLeft ? 1 : 2) extends <T>() => T extends TRight ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type EnvironmentsIsOptional = Expect<
  Equal<{} extends Pick<WorkspaceConfig, 'environments'> ? true : false, true>
>;
type McpEnabledIsOptional = Expect<
  Equal<{} extends Pick<MCPServerConfig, 'enabled'> ? true : false, true>
>;

const workspace = { version: '2', environments: ['dev', 'prod'] } satisfies WorkspaceConfig;
const env: EnvironmentConfig = { logging: { level: 'debug' }, routing: { models: {} } };

void [
  workspace,
  env,
  null as unknown as EnvironmentsIsOptional,
  null as unknown as McpEnabledIsOptional,
];
```

- [ ] **Step 6: Update the `process:ready` emits in the EventBus test**

Every `bus.emit('process:ready', { workspaceRoot: '/w' })` in
`packages/core/src/events/EventBus.test.ts` becomes:

```ts
bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
```

- [ ] **Step 7: Run the tests and typecheck**

Run: `npx vitest run packages/core/src/environment/environment.test.ts packages/core/src/events/EventBus.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
cd /home/chris/workspace/threads/2026-12-07-multi-environment/legion
git add packages/types/src/config.ts packages/types/src/events.ts \
  packages/types/type-tests/environment-contracts.ts \
  packages/core/src/environment/environment.ts \
  packages/core/src/environment/environment.test.ts \
  packages/core/src/index.ts packages/core/src/events/EventBus.test.ts
git commit -m "feat(environment): add environment types and label validation"
```

---

## Task 2: Environment config merge

**Files:**

- Create: `packages/core/src/environment/config-merge.ts`
- Create: `packages/core/src/environment/config-merge.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**

- Consumes: `WorkspaceConfig`, `EnvironmentConfig` from Task 1.
- Produces: `deepMerge<T extends object>(base: T, override: object): T`, `mergeEnvironmentConfig(base: WorkspaceConfig, overlay: EnvironmentConfig): WorkspaceConfig`.

- [ ] **Step 1: Write the failing merge tests**

```ts
// packages/core/src/environment/config-merge.test.ts
import { describe, expect, it } from 'vitest';
import type { WorkspaceConfig } from '@legion-collective/types';
import { deepMerge, mergeEnvironmentConfig } from './config-merge.js';

const base: WorkspaceConfig = {
  version: '2',
  environments: ['dev', 'prod'],
  logging: { level: 'info' },
  connectors: [
    { name: 'web' },
    { name: 'telegram', module: 'telegram.js', options: { a: 1, nested: { keep: true } } },
  ],
  mcpServers: [
    { name: 'collective', command: 'node' },
    { name: 'playwright', command: 'npx', enabled: true },
  ],
  middlewareModules: [{ id: 'a', module: 'a.js' }],
};

describe('mergeEnvironmentConfig', () => {
  it('merges scalars and nested objects', () => {
    const merged = mergeEnvironmentConfig(base, { logging: { level: 'debug' } });
    expect(merged.logging?.level).toBe('debug');
    expect(merged.version).toBe('2');
  });

  it('merges connectors by name and preserves other entries', () => {
    const merged = mergeEnvironmentConfig(base, {
      connectors: [{ name: 'telegram', options: { b: 2, nested: { added: 1 } } }],
    });
    expect(merged.connectors).toHaveLength(2);
    expect(merged.connectors?.[0].name).toBe('web');
    expect(merged.connectors?.[1].options).toEqual({
      a: 1,
      b: 2,
      nested: { keep: true, added: 1 },
    });
  });

  it('appends new connectors and honors enabled:false', () => {
    const merged = mergeEnvironmentConfig(base, {
      connectors: [
        { name: 'telegram', enabled: false },
        { name: 'slack', module: 'slack.js' },
      ],
    });
    expect(merged.connectors?.[1]).toMatchObject({ name: 'telegram', enabled: false });
    expect(merged.connectors?.[2]).toMatchObject({ name: 'slack' });
  });

  it('treats an empty overlay array as no change', () => {
    const merged = mergeEnvironmentConfig(base, { connectors: [] });
    expect(merged.connectors).toEqual(base.connectors);
  });

  it('merges mcpServers by name and honors enabled:false', () => {
    const merged = mergeEnvironmentConfig(base, {
      mcpServers: [{ name: 'playwright', enabled: false }],
    });
    expect(merged.mcpServers?.[1]).toMatchObject({ name: 'playwright', enabled: false });
  });

  it('replaces other arrays', () => {
    const merged = mergeEnvironmentConfig(base, {
      middlewareModules: [{ id: 'b', module: 'b.js' }],
    });
    expect(merged.middlewareModules).toEqual([{ id: 'b', module: 'b.js' }]);
  });

  it('ignores environments in the overlay', () => {
    const merged = mergeEnvironmentConfig(base, { environments: ['prod'] });
    expect(merged.environments).toEqual(['dev', 'prod']);
  });

  it('rejects duplicate connector names after merging', () => {
    expect(() =>
      mergeEnvironmentConfig({ ...base, connectors: [{ name: 'web' }, { name: 'web' }] }, {}),
    ).toThrow(/duplicate connector name/);
  });

  it('deepMerge still replaces arrays for the local overlay', () => {
    expect(deepMerge(base, { connectors: [{ name: 'web' }] }).connectors).toEqual([
      { name: 'web' },
    ]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/environment/config-merge.test.ts`
Expected: FAIL — cannot resolve `./config-merge.js`.

- [ ] **Step 3: Implement the merge module**

```ts
// packages/core/src/environment/config-merge.ts
import type {
  ConnectorConfig,
  EnvironmentConfig,
  MCPServerConfig,
  WorkspaceConfig,
} from '@legion-collective/types';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deepMerge<T extends object>(base: T, override: object): T {
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMerge(existing, value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

function mergeNamedArray<T extends { name: string }>(
  base: T[] | undefined,
  overlay: T[] | undefined,
): T[] | undefined {
  if (overlay === undefined) return base;
  if (overlay.length === 0) return base;
  const merged = new Map<string, T>();
  for (const entry of base ?? []) merged.set(entry.name, entry);
  for (const entry of overlay) {
    const existing = merged.get(entry.name);
    merged.set(entry.name, existing ? (deepMerge(existing, entry) as T) : structuredClone(entry));
  }
  return [...merged.values()];
}

function assertUniqueNames(entries: Array<{ name: string }> | undefined, kind: string): void {
  if (!entries) return;
  const names = new Set<string>();
  for (const entry of entries) {
    if (names.has(entry.name)) {
      throw new Error(`duplicate ${kind} name "${entry.name}" after environment merge`);
    }
    names.add(entry.name);
  }
}

export function mergeEnvironmentConfig(
  base: WorkspaceConfig,
  overlay: EnvironmentConfig,
): WorkspaceConfig {
  const rest = { ...overlay };
  const connectors = rest.connectors;
  const mcpServers = rest.mcpServers;
  delete rest.connectors;
  delete rest.mcpServers;
  delete rest.environments;
  delete rest.routing;
  const merged = deepMerge(base, rest) as WorkspaceConfig;
  if (connectors !== undefined) {
    merged.connectors = mergeNamedArray<ConnectorConfig>(base.connectors, connectors);
  }
  if (mcpServers !== undefined) {
    merged.mcpServers = mergeNamedArray<MCPServerConfig>(base.mcpServers, mcpServers);
  }
  // The env overlay cannot redefine the allow-list; it is read from base config.
  merged.environments = base.environments;
  assertUniqueNames(merged.connectors, 'connector');
  assertUniqueNames(merged.mcpServers, 'MCP server');
  return merged;
}
```

- [ ] **Step 4: Export and run the tests**

Add to `packages/core/src/index.ts`:

```ts
export * from './environment/config-merge.js';
```

Run: `npx vitest run packages/core/src/environment/config-merge.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/environment/config-merge.ts \
  packages/core/src/environment/config-merge.test.ts packages/core/src/index.ts
git commit -m "feat(environment): merge environment config overlays by name"
```

---

## Task 3: Participant patch merge and validation

**Files:**

- Create: `packages/core/src/collective/participant-merge.ts`
- Create: `packages/core/src/collective/participant-merge.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**

- Produces: `ParticipantPatch = Record<string, unknown>`, `mergeParticipantPatch(base: ParticipantConfig | undefined, patch: ParticipantPatch): ParticipantConfig`, `validateEffectiveParticipant(config: ParticipantConfig): string[]`.

- [ ] **Step 1: Write the failing merge tests**

```ts
// packages/core/src/collective/participant-merge.test.ts
import { describe, expect, it } from 'vitest';
import type { AgentConfig } from '@legion-collective/types';
import { mergeParticipantPatch, validateEffectiveParticipant } from './participant-merge.js';

const base: AgentConfig = {
  id: 'assistant',
  name: 'Assistant',
  type: 'agent',
  tools: { communicate: 'auto', file_write: 'auto' },
  systemPrompt: 'Base prompt',
  model: { model: 'gpt-4o', temperature: 0.2 },
  maxIterations: 20,
  status: 'active',
  groups: ['core'],
};

describe('mergeParticipantPatch', () => {
  it('replaces top-level fields and arrays', () => {
    const merged = mergeParticipantPatch(base, { name: 'Prod Assistant', groups: ['prod'] });
    expect(merged.name).toBe('Prod Assistant');
    expect(merged.groups).toEqual(['prod']);
    expect(merged.systemPrompt).toBe('Base prompt');
  });

  it('merges tools key-by-key and removes null entries', () => {
    const merged = mergeParticipantPatch(base, {
      tools: { file_write: 'requires_approval', communicate: null, new_tool: 'auto' },
    });
    expect(merged.tools).toEqual({ file_write: 'requires_approval', new_tool: 'auto' });
  });

  it('removes a key with null', () => {
    expect(mergeParticipantPatch(base, { groups: null }).groups).toBeUndefined();
  });

  it('retires via status', () => {
    expect(mergeParticipantPatch(base, { status: 'retired' }).status).toBe('retired');
  });

  it('creates an env-only participant from a complete patch', () => {
    const merged = mergeParticipantPatch(undefined, {
      id: 'dev-only',
      name: 'Dev Only',
      type: 'agent',
      tools: {},
      systemPrompt: 'dev',
      model: { model: 'gpt-4o' },
      maxIterations: 5,
      status: 'active',
    });
    expect(merged.id).toBe('dev-only');
  });

  it('bumps middleware revision when middleware is patched without a revision', () => {
    const merged = mergeParticipantPatch(
      { ...base, middleware: [], middlewareRevision: 2 },
      { middleware: [{ id: 'm', type: 't', config: {} }] },
    );
    expect(merged.middlewareRevision).toBe(3);
  });

  it('uses the max revision when the patch supplies one', () => {
    const merged = mergeParticipantPatch(
      { ...base, middlewareRevision: 2 },
      { middleware: [{ id: 'm', type: 't', config: {} }], middlewareRevision: 7 },
    );
    expect(merged.middlewareRevision).toBe(7);
  });
});

describe('validateEffectiveParticipant', () => {
  it('accepts a valid agent', () => {
    expect(validateEffectiveParticipant(base)).toEqual([]);
  });

  it('reports missing type-specific fields', () => {
    expect(validateEffectiveParticipant({ ...base, systemPrompt: '' }).join(' ')).toMatch(
      /systemPrompt/,
    );
  });

  it('reports invalid tool policies', () => {
    expect(
      validateEffectiveParticipant({ ...base, tools: { file_write: 'nope' as never } }).join(' '),
    ).toMatch(/tools\.file_write/);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/collective/participant-merge.test.ts`
Expected: FAIL — cannot resolve `./participant-merge.js`.

- [ ] **Step 3: Implement the merge and validation module**

```ts
// packages/core/src/collective/participant-merge.ts
import type { ParticipantConfig, ToolPolicy } from '@legion-collective/types';
import { validateToolPolicy } from '../auth/validateToolPolicy.js';

export type ParticipantPatch = Record<string, unknown>;

const PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const PARTICIPANT_TYPES = new Set(['agent', 'service', 'user', 'mock']);

export function mergeParticipantPatch(
  base: ParticipantConfig | undefined,
  patch: ParticipantPatch,
): ParticipantConfig {
  const result: Record<string, unknown> = base ? structuredClone(base) : {};
  const baseRevision = base?.middlewareRevision ?? 0;

  for (const [key, value] of Object.entries(patch)) {
    if (key === 'tools') {
      const merged: Record<string, ToolPolicy> = {
        ...((result.tools as Record<string, ToolPolicy>) ?? {}),
      };
      for (const [tool, policy] of Object.entries((value ?? {}) as Record<string, unknown>)) {
        if (policy === null) delete merged[tool];
        else merged[tool] = policy as ToolPolicy;
      }
      result.tools = merged;
    } else if (value === null) {
      delete result[key];
    } else {
      result[key] = structuredClone(value);
    }
  }

  if (Object.hasOwn(patch, 'middleware') || Object.hasOwn(patch, 'middlewareRevision')) {
    const patchRevision =
      typeof patch.middlewareRevision === 'number' ? patch.middlewareRevision : undefined;
    if (Object.hasOwn(patch, 'middleware') && patchRevision === undefined) {
      result.middlewareRevision = baseRevision + 1;
    } else if (patchRevision !== undefined) {
      result.middlewareRevision = Math.max(baseRevision, patchRevision);
    }
  }

  return result as ParticipantConfig;
}

export function validateEffectiveParticipant(config: ParticipantConfig): string[] {
  const errors: string[] = [];

  if (typeof config.id !== 'string' || !PARTICIPANT_ID_PATTERN.test(config.id)) {
    errors.push('id must match ^[A-Za-z0-9][A-Za-z0-9_-]*$ (letters, digits, "-", "_"; no dots)');
  }
  if (typeof config.name !== 'string' || config.name.trim() === '') {
    errors.push('name must be a non-empty string');
  }
  if (!PARTICIPANT_TYPES.has(config.type)) {
    errors.push('type must be one of agent, service, user, mock');
  }
  if (typeof config.tools !== 'object' || config.tools === null || Array.isArray(config.tools)) {
    errors.push('tools must be an object');
  } else {
    for (const [tool, policy] of Object.entries(config.tools)) {
      const result = validateToolPolicy(undefined, policy);
      if (!result.ok) errors.push(`tools.${tool}: ${result.error}`);
    }
  }
  if (config.type === 'agent') {
    if (typeof config.model?.model !== 'string' || config.model.model.trim() === '') {
      errors.push('agent.model.model is required');
    }
    if (typeof config.systemPrompt !== 'string' || config.systemPrompt.trim() === '') {
      errors.push('agent.systemPrompt is required');
    }
    if (!Number.isInteger(config.maxIterations) || config.maxIterations < 1) {
      errors.push('agent.maxIterations must be a positive integer');
    }
  }
  if (config.type === 'service') {
    if (typeof config.module !== 'string' || config.module.trim() === '') {
      errors.push('service.module is required');
    }
  }
  if (config.type === 'mock') {
    if (!Array.isArray(config.responses)) errors.push('mock.responses must be an array');
  }

  return errors;
}
```

- [ ] **Step 4: Export and run the tests**

Add to `packages/core/src/index.ts`:

```ts
export * from './collective/participant-merge.js';
```

Run: `npx vitest run packages/core/src/collective/participant-merge.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/collective/participant-merge.ts \
  packages/core/src/collective/participant-merge.test.ts packages/core/src/index.ts
git commit -m "feat(collective): merge environment participant patches"
```

---

## Task 4: Env-aware Collective load, read, and write

**Files:**

- Modify: `packages/core/src/collective/Collective.ts`
- Create: `packages/core/src/collective/Collective.environment.test.ts`

**Interfaces:**

- Consumes: `mergeParticipantPatch`, `validateEffectiveParticipant`, `ParticipantPatch` from Task 3; `ENVIRONMENT_LABEL_PATTERN` from Task 1.
- Produces:
  - `CollectiveLoadOptions { environment?: string | null }`
  - `CollectiveWriteOptions { environment?: string | null }`
  - `Collective.load(storage: Storage, options?: CollectiveLoadOptions): Promise<Collective>`
  - `collective.environment: string | null`
  - `collective.getBase(id: string): ParticipantConfig | undefined`
  - `collective.hasAnyPatch(id: string): boolean`
  - `collective.addEnv(config: ParticipantConfig, environment: string): Promise<void>`
  - `collective.update(id, patch, options?: CollectiveWriteOptions): Promise<void>`
  - `collective.replaceMiddleware(id, middleware, options?: CollectiveWriteOptions): Promise<ParticipantConfig>`
  - `collective.retire(id, options?: CollectiveWriteOptions): Promise<void>`

- [ ] **Step 1: Write the failing Collective environment tests**

```ts
// packages/core/src/collective/Collective.environment.test.ts
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from './Collective.js';
import type { AgentConfig, UserConfig } from '@legion-collective/types';

const baseAgent: AgentConfig = {
  id: 'assistant',
  name: 'Assistant',
  type: 'agent',
  status: 'active',
  tools: { communicate: 'auto', file_write: 'auto' },
  systemPrompt: 'Base prompt',
  model: { model: 'gpt-4o' },
  maxIterations: 20,
};

const baseUser: UserConfig = {
  id: 'operator',
  name: 'Operator',
  type: 'user',
  status: 'active',
  tools: {},
  operator: true,
  protected: true,
};

async function seed(): Promise<MemoryStorage> {
  const storage = new MemoryStorage();
  await storage.writeJson('collective/participants/assistant.json', baseAgent);
  await storage.writeJson('collective/participants/operator.json', baseUser);
  await storage.writeJson('collective/participants/assistant.dev.json', {
    tools: { file_write: 'requires_approval' },
  });
  await storage.writeJson('collective/participants/assistant.prod.json', {
    tools: { file_write: 'auto' },
  });
  return storage;
}

describe('Collective environment loading', () => {
  it('applies only the active environment patch', async () => {
    const storage = await seed();
    const dev = await Collective.load(storage, { environment: 'dev' });
    expect(dev.get('assistant')?.tools.file_write).toBe('requires_approval');

    const prod = await Collective.load(storage, { environment: 'prod' });
    expect(prod.get('assistant')?.tools.file_write).toBe('auto');

    const none = await Collective.load(storage);
    expect(none.get('assistant')?.tools.file_write).toBe('auto');
  });

  it('creates env-only participants from patches without a base', async () => {
    const storage = await seed();
    await storage.writeJson('collective/participants/dev-only.dev.json', {
      id: 'dev-only',
      name: 'Dev Only',
      type: 'agent',
      status: 'active',
      tools: {},
      systemPrompt: 'dev only',
      model: { model: 'gpt-4o' },
      maxIterations: 5,
    });
    const dev = await Collective.load(storage, { environment: 'dev' });
    expect(dev.get('dev-only')?.name).toBe('Dev Only');
    expect(dev.getBase('dev-only')).toBeUndefined();
    expect(dev.hasAnyPatch('dev-only')).toBe(true);
  });

  it('rejects an invalid merged participant', async () => {
    const storage = await seed();
    await storage.writeJson('collective/participants/assistant.dev.json', {
      systemPrompt: '',
    });
    await expect(Collective.load(storage, { environment: 'dev' })).rejects.toThrow(
      /Invalid participant 'assistant'/,
    );
  });
});

describe('Collective environment writes', () => {
  let storage: MemoryStorage;
  let collective: Collective;

  beforeEach(async () => {
    storage = await seed();
    collective = await Collective.load(storage, { environment: 'dev' });
  });

  it('base updates persist the base record, not the merged record', async () => {
    await collective.update('assistant', { systemPrompt: 'New base prompt' });
    const base = await storage.readJson<AgentConfig>('collective/participants/assistant.json');
    expect(base?.systemPrompt).toBe('New base prompt');
    expect(base?.tools.file_write).toBe('auto');
    expect(collective.get('assistant')?.tools.file_write).toBe('requires_approval');
  });

  it('env updates write only the supplied fields into the patch file', async () => {
    await collective.update('assistant', { tools: { file_write: 'auto' } }, { environment: 'dev' });
    const patch = await storage.readJson<Record<string, unknown>>(
      'collective/participants/assistant.dev.json',
    );
    expect(patch).toEqual({ tools: { file_write: 'auto' } });
    expect(collective.get('assistant')?.tools.file_write).toBe('auto');
  });

  it('env updates can remove a tool with null', async () => {
    await collective.update('assistant', { tools: { communicate: null } }, { environment: 'dev' });
    expect(collective.get('assistant')?.tools.communicate).toBeUndefined();
    expect(collective.get('assistant')?.tools.file_write).toBe('auto');
  });

  it('refuses a base update for an env-only participant', async () => {
    await storage.writeJson('collective/participants/dev-only.dev.json', {
      id: 'dev-only',
      name: 'Dev Only',
      type: 'agent',
      status: 'active',
      tools: {},
      systemPrompt: 'dev only',
      model: { model: 'gpt-4o' },
      maxIterations: 5,
    });
    collective = await Collective.load(storage, { environment: 'dev' });
    await expect(collective.update('dev-only', { name: 'x' })).rejects.toThrow(/no base file/);
  });

  it('addEnv conflicts when the id exists in base or any patch', async () => {
    await expect(collective.addEnv({ ...baseAgent, id: 'assistant' }, 'dev')).rejects.toThrow(
      /already exists/,
    );
    await expect(
      collective.addEnv({ ...baseAgent, id: 'new-agent' }, 'dev'),
    ).resolves.toBeUndefined();
    await expect(collective.addEnv({ ...baseAgent, id: 'new-agent' }, 'prod')).rejects.toThrow(
      /already exists/,
    );
  });

  it('env retire writes a status patch and does not change the base', async () => {
    await collective.retire('assistant', { environment: 'dev' });
    const base = await storage.readJson<AgentConfig>('collective/participants/assistant.json');
    const patch = await storage.readJson<Record<string, unknown>>(
      'collective/participants/assistant.dev.json',
    );
    expect(base?.status).toBe('active');
    expect(patch?.status).toBe('retired');
    expect(collective.get('assistant')?.status).toBe('retired');
  });

  it('env middleware writes middleware and an incremented revision', async () => {
    const updated = await collective.replaceMiddleware(
      'assistant',
      [{ id: 'm1', type: 'test', config: {} }],
      { environment: 'dev' },
    );
    expect(updated.middlewareRevision).toBe(1);
    const patch = await storage.readJson<Record<string, unknown>>(
      'collective/participants/assistant.dev.json',
    );
    expect(patch?.middleware).toEqual([{ id: 'm1', type: 'test', config: {} }]);
    expect(patch?.middlewareRevision).toBe(1);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/collective/Collective.environment.test.ts`
Expected: FAIL — `Collective.load` ignores the options and `getBase` is missing.

- [ ] **Step 3: Add the load/write model to `Collective.ts`**

Replace the existing `load` static and add the fields and helpers. The final file should contain these pieces:

```ts
import type {
  MiddlewareInstanceConfig,
  ParticipantConfig,
  ToolPolicy,
} from '@legion-collective/types';
import {
  mergeParticipantPatch,
  validateEffectiveParticipant,
  type ParticipantPatch,
} from './participant-merge.js';
import {
  ENVIRONMENT_LABEL_PATTERN,
  RESERVED_ENVIRONMENTS,
} from '../environment/environment.js';

const PARTICIPANTS_PREFIX = 'collective/participants';
const PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface CollectiveLoadOptions {
  environment?: string | null;
}

export interface CollectiveWriteOptions {
  environment?: string | null;
}

export class Collective {
  private participants = new Map<string, ParticipantConfig>();
  private baseParticipants = new Map<string, ParticipantConfig>();
  private envPatches = new Map<string, ParticipantPatch>();
  private allPatchIds = new Set<string>();
  private _environment: string | null = null;
  private participantMutationTails = new Map<string, Promise<void>>();
  private participantCreationTail = Promise.resolve();

  get environment(): string | null {
    return this._environment;
  }

  constructor(eventBus: EventBus);
  constructor(storage: Storage, participants: ParticipantConfig[]);
  constructor(storageOrEventBus: Storage | EventBus, participants?: ParticipantConfig[]) {
    if (storageOrEventBus instanceof EventBus) {
      this._eventBus = storageOrEventBus;
    } else {
      this.storage = storageOrEventBus;
      for (const p of participants!) {
        this.participants.set(p.id, p);
        this.baseParticipants.set(p.id, p);
      }
    }
  }

  static async load(
    storage: Storage,
    options: CollectiveLoadOptions = {},
  ): Promise<Collective> {
    const environment = options.environment ?? null;
    const files = await storage.list(PARTICIPANTS_PREFIX);
    const base = new Map<string, ParticipantConfig>();
    const patches = new Map<string, ParticipantPatch>();
    const patchIds = new Set<string>();

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const stem = file.slice(0, -'.json'.length);
      const parts = stem.split('.');
      if (parts.length === 1) {
        const id = parts[0];
        if (!PARTICIPANT_ID_PATTERN.test(id)) {
          console.warn(`[legion] ignoring participant file with invalid id: ${file}`);
          continue;
        }
        const config = await storage.readJson<ParticipantConfig>(
          `${PARTICIPANTS_PREFIX}/${file}`,
        );
        if (config) base.set(id, config);
      } else if (parts.length === 2) {
        const [id, patchEnvironment] = parts;
        if (
          !PARTICIPANT_ID_PATTERN.test(id) ||
          !ENVIRONMENT_LABEL_PATTERN.test(patchEnvironment) ||
          RESERVED_ENVIRONMENTS.has(patchEnvironment)
        ) {
          console.warn(`[legion] ignoring participant file with invalid patch shape: ${file}`);
          continue;
        }
        patchIds.add(id);
        if (environment === patchEnvironment) {
          const patch = await storage.readJson<ParticipantPatch>(
            `${PARTICIPANTS_PREFIX}/${file}`,
          );
          if (patch) patches.set(id, patch);
        }
      } else {
        console.warn(`[legion] ignoring participant file with unexpected name: ${file}`);
      }
    }

    const participants = new Map<string, ParticipantConfig>();
    for (const id of new Set([...base.keys(), ...patches.keys()])) {
      const baseConfig = base.get(id);
      const patch = patches.get(id);
      const effective = patch ? mergeParticipantPatch(baseConfig, patch) : baseConfig!;
      if (patch) {
        const errors = validateEffectiveParticipant(effective);
        if (errors.length > 0) {
          const paths = [
            baseConfig ? `${PARTICIPANTS_PREFIX}/${id}.json` : undefined,
            `${PARTICIPANTS_PREFIX}/${id}.${environment}.json`,
          ]
            .filter(Boolean)
            .join(' + ');
          throw new Error(
            `Invalid participant '${id}' after applying environment '${environment}' (${paths}): ${errors.join('; ')}`,
          );
        }
      }
      participants.set(id, effective);
    }

    const collective = new Collective(storage, [...participants.values()]);
    collective._environment = environment;
    collective.baseParticipants = base;
    collective.envPatches = patches;
    collective.allPatchIds = patchIds;
    return collective;
  }

  getBase(id: string): ParticipantConfig | undefined {
    const participant = this.baseParticipants.get(id);
    return participant ? structuredClone(participant) : undefined;
  }

  hasAnyPatch(id: string): boolean {
    return this.allPatchIds.has(id);
  }
```

- [ ] **Step 4: Replace the persistence and mutation helpers**

```ts
  private async persistBase(config: ParticipantConfig): Promise<void> {
    if (!this.storage) return;
    await this.storage.writeJson(`${PARTICIPANTS_PREFIX}/${config.id}.json`, config);
  }

  private async persistPatch(
    id: string,
    environment: string,
    patch: ParticipantPatch,
  ): Promise<void> {
    if (!this.storage) return;
    await this.storage.writeJson(`${PARTICIPANTS_PREFIX}/${id}.${environment}.json`, patch);
  }

  private async readPatch(
    id: string,
    environment: string,
  ): Promise<ParticipantPatch | null> {
    if (!this.storage) return null;
    return this.storage.readJson<ParticipantPatch>(
      `${PARTICIPANTS_PREFIX}/${id}.${environment}.json`,
    );
  }

  private recompute(id: string): void {
    const base = this.baseParticipants.get(id);
    const patch = this.envPatches.get(id);
    if (!base && !patch) {
      this.participants.delete(id);
      return;
    }
    if (!patch) {
      this.participants.set(id, base!);
      return;
    }
    const effective = mergeParticipantPatch(base, patch);
    const errors = validateEffectiveParticipant(effective);
    if (errors.length > 0) {
      throw new Error(
        `Invalid participant '${id}' after applying environment '${this._environment}': ${errors.join('; ')}`,
      );
    }
    this.participants.set(id, effective);
  }

  private async persistAndPublish(config: ParticipantConfig): Promise<void> {
    await this.persistBase(config);
    this.baseParticipants.set(config.id, config);
    this.recompute(config.id);
  }
```

- [ ] **Step 5: Replace `update`, `replaceMiddleware`, and `retire`**

```ts
  async update(
    id: string,
    patch: Partial<ParticipantConfig> | ParticipantPatch,
    options: CollectiveWriteOptions = {},
  ): Promise<void> {
    const environment = options.environment ?? null;
    await this.withParticipantMutation(id, async () => {
      if (environment === null) {
        const existing = this.baseParticipants.get(id);
        if (!existing) {
          throw new InvariantError(
            `Participant '${id}' has no base file; pass environment to edit an environment overlay`,
          );
        }
        const basePatch = patch as Partial<ParticipantConfig>;
        const updated = { ...existing, ...basePatch } as ParticipantConfig;
        for (const key of Object.keys(updated) as (keyof ParticipantConfig)[]) {
          if (updated[key] === undefined) delete updated[key];
        }
        if (Object.hasOwn(basePatch, 'middleware')) {
          updated.middleware =
            basePatch.middleware === undefined
              ? undefined
              : structuredClone(basePatch.middleware);
          updated.middlewareRevision = (existing.middlewareRevision ?? 0) + 1;
        } else if (basePatch.middlewareRevision !== undefined) {
          updated.middlewareRevision = Math.max(
            existing.middlewareRevision ?? 0,
            basePatch.middlewareRevision,
          );
        }
        if (existing.operator === true && updated.operator === false) {
          const otherOperators = this.operatorsStored().filter(
            (participant) => participant.id !== id,
          );
          if (otherOperators.length === 0) {
            throw new InvariantError('Cannot strip operator authority from the last operator');
          }
        }
        await this.persistAndPublish(updated);
        return;
      }

      const existingPatch = (await this.readPatch(id, environment)) ?? {};
      const nextPatch = applyPatchToEnvPatch(existingPatch, patch as ParticipantPatch);
      await this.persistPatch(id, environment, nextPatch);
      this.allPatchIds.add(id);
      if (environment === this._environment) {
        this.envPatches.set(id, nextPatch);
        this.recompute(id);
      }
    });
  }

  async replaceMiddleware(
    participantId: string,
    middleware: MiddlewareInstanceConfig[],
    options: CollectiveWriteOptions = {},
  ): Promise<ParticipantConfig> {
    const environment = options.environment ?? null;
    const detachedMiddleware = structuredClone(middleware);
    return this.withParticipantMutation(participantId, async () => {
      if (environment === null) {
        const existing = this.baseParticipants.get(participantId);
        if (!existing) {
          throw new InvariantError(
            `Participant '${participantId}' has no base file; pass environment to edit an environment overlay`,
          );
        }
        const updated = {
          ...existing,
          middleware: detachedMiddleware,
          middlewareRevision: (existing.middlewareRevision ?? 0) + 1,
        } as ParticipantConfig;
        await this.persistAndPublish(updated);
        return structuredClone(this.participants.get(participantId)!);
      }

      const effective =
        this.participants.get(participantId) ?? this.baseParticipants.get(participantId);
      const revision = (effective?.middlewareRevision ?? 0) + 1;
      const existingPatch = (await this.readPatch(participantId, environment)) ?? {};
      const nextPatch = {
        ...existingPatch,
        middleware: detachedMiddleware,
        middlewareRevision: revision,
      };
      await this.persistPatch(participantId, environment, nextPatch);
      this.allPatchIds.add(participantId);
      if (environment === this._environment) {
        this.envPatches.set(participantId, nextPatch);
        this.recompute(participantId);
      }
      const base = this.baseParticipants.get(participantId);
      return structuredClone(
        environment === this._environment
          ? this.participants.get(participantId)!
          : mergeParticipantPatch(base, nextPatch),
      );
    });
  }

  async retire(id: string, options: CollectiveWriteOptions = {}): Promise<void> {
    const environment = options.environment ?? null;
    await this.withParticipantMutation(id, async () => {
      const existing = this.getStoredOrThrow(id);
      if (existing.protected) {
        throw new InvariantError(`Cannot retire protected participant: ${id}`);
      }
      if (existing.operator === true) {
        const otherActiveOperators = this.operatorsStored().filter(
          (participant) => participant.id !== id,
        );
        if (otherActiveOperators.length === 0) {
          throw new InvariantError('Cannot retire the last active operator');
        }
      }

      if (environment === null) {
        const base = this.baseParticipants.get(id);
        if (!base) {
          throw new InvariantError(
            `Participant '${id}' has no base file; pass environment to edit an environment overlay`,
          );
        }
        await this.persistAndPublish({ ...base, status: 'retired' as const });
      } else {
        const existingPatch = (await this.readPatch(id, environment)) ?? {};
        const nextPatch = { ...existingPatch, status: 'retired' as const };
        await this.persistPatch(id, environment, nextPatch);
        this.allPatchIds.add(id);
        if (environment === this._environment) {
          this.envPatches.set(id, nextPatch);
          this.recompute(id);
        }
      }
      this.eventBus?.emit('participant:retired', { participantId: id });
    });
  }
```

- [ ] **Step 6: Add `addEnv` and the env patch helper**

```ts
  async addEnv(config: ParticipantConfig, environment: string): Promise<void> {
    const detached = structuredClone(config);
    await this.withParticipantCreation(() =>
      this.addEnvWithoutCreationLock(detached, environment),
    );
  }

  private async addEnvWithoutCreationLock(
    config: ParticipantConfig,
    environment: string,
  ): Promise<void> {
    await this.withParticipantMutation(config.id, async () => {
      if (this.baseParticipants.has(config.id) || this.allPatchIds.has(config.id)) {
        throw new ConflictError(`Participant already exists: ${config.id}`);
      }
      const withStatus: ParticipantConfig = { status: 'active', ...config };
      const errors = validateEffectiveParticipant(withStatus);
      if (errors.length > 0) {
        throw new InvariantError(`Invalid participant '${config.id}': ${errors.join('; ')}`);
      }
      const patch = structuredClone(withStatus) as ParticipantPatch;
      await this.persistPatch(config.id, environment, patch);
      this.allPatchIds.add(config.id);
      if (environment === this._environment) {
        this.envPatches.set(config.id, patch);
        this.recompute(config.id);
      }
    });
  }
```

Add this module-level helper at the bottom of `Collective.ts`:

```ts
function applyPatchToEnvPatch(
  existing: ParticipantPatch,
  patch: ParticipantPatch,
): ParticipantPatch {
  const next = structuredClone(existing);
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'tools') {
      const tools = { ...((next.tools as Record<string, unknown>) ?? {}) };
      for (const [tool, policy] of Object.entries((value ?? {}) as Record<string, unknown>)) {
        if (policy === undefined) continue;
        tools[tool] = policy;
      }
      next.tools = tools;
    } else if (value === undefined) {
      delete next[key];
    } else {
      next[key] = structuredClone(value);
    }
  }
  return next;
}
```

- [ ] **Step 7: Run the Collective tests and typecheck**

Run: `npx vitest run packages/core/src/collective/Collective.environment.test.ts packages/core/src/collective/Collective.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add packages/core/src/collective/Collective.ts \
  packages/core/src/collective/Collective.environment.test.ts
git commit -m "feat(collective): load and write environment participant overlays"
```

---

## Task 5: Expose the environment label in core contexts

**Files:**

- Modify: `packages/core/src/tools/Tool.ts`
- Modify: `packages/types/src/middleware.ts`
- Modify: `packages/core/src/service/LegionService.ts`
- Modify: `packages/core/src/service/ServiceContextImpl.ts`
- Modify: `packages/core/src/service/ServiceManager.ts`
- Modify: `packages/core/src/connectors/Connector.ts`
- Modify: `packages/core/src/middleware/MiddlewareRunner.ts`
- Test: `packages/core/src/service/ServiceContextImpl.test.ts`
- Test: `packages/core/src/middleware/MiddlewareRunner.test.ts`

**Interfaces:**

- Produces: optional `environment?: string | null` on `ToolContext`, `MiddlewareHookContext`, `ServiceContext`, `ConnectorContext`.
- Produces: `ServiceContextDeps.environment?: string | null`, `ServiceManagerDeps.environment?: string | null`, `MiddlewareRunnerDependencies.environment?: string | null`.

- [ ] **Step 1: Add the fields**

In `packages/core/src/tools/Tool.ts`, add to `ToolContext`:

```ts
  /** Active environment label, or null when no environment is selected. */
  environment?: string | null;
```

In `packages/types/src/middleware.ts`, add to `MiddlewareHookContext<TConfig>`:

```ts
  /** Active environment label, or null when no environment is selected. */
  environment?: string | null;
```

In `packages/core/src/service/LegionService.ts`, add to `ServiceContext`:

```ts
  /** Active environment label, or null when no environment is selected. */
  environment?: string | null;
```

In `packages/core/src/connectors/Connector.ts`, add to `ConnectorContext`:

```ts
  /** Active environment label, or null when no environment is selected. */
  environment?: string | null;
```

- [ ] **Step 2: Thread it through the service and middleware implementations**

In `packages/core/src/service/ServiceContextImpl.ts`:

```ts
export interface ServiceContextDeps {
  // ...existing fields
  environment?: string | null;
}
```

Add the getter:

```ts
  get environment(): string | null {
    return this.deps.environment ?? null;
  }
```

Add to the `buildToolContext()` return object:

```ts
      environment: this.deps.environment ?? null,
```

In `packages/core/src/service/ServiceManager.ts`:

```ts
export interface ServiceManagerDeps {
  // ...existing fields
  environment?: string | null;
}
```

In `makeContext`:

```ts
        environment: manager.deps.environment ?? null,
```

In `buildBaseToolContext()`:

```ts
      environment: this.deps.environment ?? null,
```

In `packages/core/src/middleware/MiddlewareRunner.ts`:

```ts
export interface MiddlewareRunnerDependencies {
  // ...existing fields
  environment?: string | null;
}
```

In `buildBaseContext()`:

```ts
      environment: this.dependencies.environment ?? null,
```

- [ ] **Step 3: Add the ServiceContextImpl test**

In `packages/core/src/service/ServiceContextImpl.test.ts`, inside
`describe('ServiceContextImpl')`, add:

```ts
it('exposes the active environment label', async () => {
  const { deps } = await setup();
  const ctx = new ServiceContextImpl({ ...deps, environment: 'dev' });
  expect(ctx.environment).toBe('dev');
});
```

- [ ] **Step 4: Add the MiddlewareRunner test**

In `packages/core/src/middleware/MiddlewareRunner.test.ts`, add `environment: 'dev'`
to the `runnerDependencies` fixture in `fixture()`:

```ts
const runnerDependencies: MiddlewareRunnerDependencies = {
  // ...existing fields
  workspaceRoot: '/workspace',
  environment: 'dev',
  // ...existing fields
};
```

Then add this test inside `describe('MiddlewareRunner')`:

```ts
it('threads the environment label into middleware hook contexts', async () => {
  const f = await fixture([instance('env')]);
  let seen: string | null | undefined;
  f.registry.register(
    middlewareDefinition({
      buildSystemPrompt: (context) => {
        seen = context.environment;
        return { kind: 'continue' };
      },
    }),
    'test:runner',
  );
  const promptMessage = await f.persistMessage({ id: 'env-prompt-message' });
  await f.runner.runSystemPrompt({
    operationId: 'operation-env',
    participant: agentParticipant(f.participant),
    thread: f.thread,
    prompt: 'x',
    actions: [],
    persistedMessageId: promptMessage.id,
  });
  expect(seen).toBe('dev');
});
```

- [ ] **Step 5: Run the tests and typecheck**

Run: `npx vitest run packages/core/src/service/ServiceContextImpl.test.ts packages/core/src/middleware/MiddlewareRunner.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/tools/Tool.ts packages/types/src/middleware.ts \
  packages/core/src/service/LegionService.ts \
  packages/core/src/service/ServiceContextImpl.ts \
  packages/core/src/service/ServiceManager.ts \
  packages/core/src/connectors/Connector.ts \
  packages/core/src/middleware/MiddlewareRunner.ts \
  packages/core/src/service/ServiceContextImpl.test.ts \
  packages/core/src/middleware/MiddlewareRunner.test.ts
git commit -m "feat(core): expose environment label in tool, middleware, service, and connector contexts"
```

---

## Task 6: Environment-aware LegionProcess startup

**Files:**

- Modify: `packages/runtime/src/LegionProcess.ts`
- Modify: `packages/core/src/tools/loadMCPSources.ts`
- Modify: `packages/core/src/tools/loadMCPSources.test.ts`
- Create: `packages/runtime/src/LegionProcess.environment.test.ts`

**Interfaces:**

- Consumes: `resolveEnvironment`, `validateEnvironmentAllowList`, `mergeEnvironmentConfig`, `deepMerge` from Tasks 1–2; `Collective.load(storage, { environment })` from Task 4; core context fields from Task 5.
- Produces: `StartOptions.environment?: string | null`, `LegionProcess.environment: string | null`, `LegionProcess.config: WorkspaceConfig`.

- [ ] **Step 1: Write the failing runtime environment tests**

```ts
// packages/runtime/src/LegionProcess.environment.test.ts
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '@legion-collective/core';
import { LegionProcess } from './LegionProcess.js';

describe('LegionProcess environment resolution', () => {
  let workspaceRoot: string;
  let homeRoot: string;
  let process_: LegionProcess | undefined;
  let originalHome: string | undefined;
  let originalBootstrapPassword: string | undefined;
  let originalLegionEnv: string | undefined;

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'legion-env-workspace-'));
    homeRoot = await mkdtemp(join(tmpdir(), 'legion-env-home-'));
    originalHome = process.env['HOME'];
    originalBootstrapPassword = process.env['LEGION_BOOTSTRAP_PASSWORD'];
    originalLegionEnv = process.env['LEGION_ENV'];
    process.env['HOME'] = homeRoot;
    process.env['LEGION_BOOTSTRAP_PASSWORD'] = 'test-password';
    delete process.env['LEGION_ENV'];

    await mkdir(join(workspaceRoot, '.legion', 'collective', 'participants'), {
      recursive: true,
    });
    await writeFile(
      join(workspaceRoot, '.legion', 'config.json'),
      JSON.stringify({
        version: '2',
        server: { port: 0, host: '127.0.0.1' },
        environments: ['dev', 'prod'],
        logging: { level: 'info' },
        connectors: [{ name: 'web' }],
        mcpServers: [],
      }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'config.dev.json'),
      JSON.stringify({
        logging: { level: 'debug' },
        mcpServers: [{ name: 'playwright', command: 'npx', enabled: false }],
      }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'assistant.json'),
      JSON.stringify({
        id: 'assistant',
        name: 'Assistant',
        type: 'agent',
        status: 'active',
        tools: { communicate: 'auto', file_write: 'auto' },
        systemPrompt: 'Base',
        model: { model: 'gpt-4o' },
        maxIterations: 5,
      }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'assistant.dev.json'),
      JSON.stringify({ tools: { file_write: 'requires_approval' } }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'caretaker-agent.json'),
      JSON.stringify({
        id: 'caretaker-agent',
        name: 'Caretaker',
        type: 'agent',
        status: 'active',
        tools: {},
        systemPrompt: 'Care',
        model: { model: 'gpt-4o' },
        maxIterations: 5,
      }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'caretaker-agent.prod.json'),
      JSON.stringify({ status: 'retired' }),
    );
  });

  afterEach(async () => {
    await process_?.stop();
    process_ = undefined;
    if (originalHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = originalHome;
    if (originalBootstrapPassword === undefined) delete process.env['LEGION_BOOTSTRAP_PASSWORD'];
    else process.env['LEGION_BOOTSTRAP_PASSWORD'] = originalBootstrapPassword;
    if (originalLegionEnv === undefined) delete process.env['LEGION_ENV'];
    else process.env['LEGION_ENV'] = originalLegionEnv;
    vi.restoreAllMocks();
    await rm(workspaceRoot, { recursive: true, force: true });
    await rm(homeRoot, { recursive: true, force: true });
  });

  it('resolves the environment and merges config and participants', async () => {
    const emit = vi.spyOn(EventBus.prototype, 'emit');
    process_ = await LegionProcess.start(workspaceRoot, { environment: 'dev' });

    expect(process_.environment).toBe('dev');
    expect(process_.config.logging?.level).toBe('debug');
    expect(process_.config.mcpServers).toEqual([
      { name: 'playwright', command: 'npx', enabled: false },
    ]);
    expect(process_.collective.get('assistant')?.tools.file_write).toBe('requires_approval');
    expect(process_.collective.get('caretaker-agent')?.status).toBe('active');
    expect(process_.connectorContext.environment).toBe('dev');
    expect(emit).toHaveBeenCalledWith('process:ready', {
      workspaceRoot,
      environment: 'dev',
    });
  });

  it('ignores overlays when no environment is selected', async () => {
    process_ = await LegionProcess.start(workspaceRoot);

    expect(process_.environment).toBeNull();
    expect(process_.config.logging?.level).toBe('info');
    expect(process_.collective.get('assistant')?.tools.file_write).toBe('auto');
    expect(process_.collective.get('caretaker-agent')?.status).toBe('active');
    expect(process_.connectorContext.environment).toBeNull();
  });

  it('uses LEGION_ENV when the option is omitted', async () => {
    process.env['LEGION_ENV'] = 'prod';
    process_ = await LegionProcess.start(workspaceRoot);

    expect(process_.environment).toBe('prod');
    expect(process_.collective.get('caretaker-agent')?.status).toBe('retired');
  });

  it('fails closed for a label outside the allow-list', async () => {
    await expect(LegionProcess.start(workspaceRoot, { environment: 'staging' })).rejects.toThrow(
      /allowed: dev, prod/,
    );
  });

  it('fails with the path for a malformed environment config', async () => {
    await writeFile(join(workspaceRoot, '.legion', 'config.dev.json'), '{ not json');
    await expect(LegionProcess.start(workspaceRoot, { environment: 'dev' })).rejects.toThrow(
      /config\.dev\.json/,
    );
  });
});
```

- [ ] **Step 2: Add the MCP disabled test**

In `packages/core/src/tools/loadMCPSources.test.ts`, add:

```ts
it('skips disabled MCP servers', async () => {
  const configs = [{ ...makeServerConfig('brave'), enabled: false }, makeServerConfig('github')];
  await loadMCPSources(configs, registry);
  expect(MockMCPToolSource).toHaveBeenCalledTimes(1);
});
```

- [ ] **Step 3: Skip disabled MCP servers**

In `packages/core/src/tools/loadMCPSources.ts`:

```ts
for (const config of configs) {
  if (config.enabled === false) continue;
  const source = new MCPToolSource(config);
  // ...existing body
}
```

- [ ] **Step 4: Resolve the environment and merge config in `LegionProcess.start`**

In `packages/runtime/src/LegionProcess.ts`, add to the core import block:

```ts
  deepMerge,
  mergeEnvironmentConfig,
  resolveEnvironment,
  validateEnvironmentAllowList,
```

Add to the types import block:

```ts
  EnvironmentConfig,
```

Replace the Step 1 block:

```ts
// ── Step 1: Read system, workspace, and workspace-local config ───────────
const systemConfigDir = join(homedir(), '.config', 'legion');
const systemConfig = await loadSystemConfig();
const workspaceConfig = await loadWorkspaceConfig(workspaceRoot);
const allowedEnvironments = validateEnvironmentAllowList(workspaceConfig.environments);
const environment = resolveEnvironment(
  options.environment === undefined ? process.env.LEGION_ENV : options.environment,
  allowedEnvironments,
);
const localConfig = await loadLocalConfig(workspaceRoot);
const { routing: localRouting, ...localWorkspaceConfig } = localConfig;
const envConfig = environment ? await loadEnvironmentConfig(workspaceRoot, environment) : undefined;
const baseWithEnv = envConfig
  ? mergeEnvironmentConfig(workspaceConfig, envConfig)
  : workspaceConfig;
const mergedConfig = deepMerge(baseWithEnv, localWorkspaceConfig) as WorkspaceConfig;
const workspaceRouting = deepMerge(envConfig?.routing ?? {}, localRouting ?? {}) as RoutingConfig;
const legionRoot = join(workspaceRoot, '.legion');
await ensureGitignored(legionRoot, 'config.local.json');
```

In Step 2, load the collective with the environment:

```ts
const collective = await Collective.load(storage, { environment });
```

In Step 5, add `environment` to the `MiddlewareRunner` dependencies:

```ts
const middlewareRunner = new MiddlewareRunner({
  // ...existing fields
  environment,
  // ...existing fields
});
```

In Step 5b, remove the duplicate `workspaceRouting` line; keep only:

```ts
const systemRouting = deepMerge({}, systemConfig.routing ?? {}) as RoutingConfig;
```

In Step 6, change `getMCPServers` to read the effective config:

```ts
      getMCPServers: async () => {
        const { config } = await loadEffectiveWorkspaceConfig(workspaceRoot, environment);
        return config.mcpServers ?? [];
      },
```

In Step 8, add `environment` to the `ServiceManager` dependencies:

```ts
const serviceManager = new ServiceManager({
  // ...existing fields
  environment,
  // ...existing fields
});
```

In Step 9, add `environment` to the `WebConnector` options:

```ts
const webConnector = new WebConnector({
  // ...existing fields
  environment,
  // ...existing fields
});
```

In `buildConnectorContext`, add `environment` to the destructuring, the deps interface, and the returned context:

```ts
interface ConnectorContextDeps {
  // ...existing fields
  environment: string | null;
}
```

```ts
return {
  // ...existing fields
  environment,
  // ...existing fields
};
```

In Step 11:

```ts
eventBus.emit('process:ready', { workspaceRoot, environment });
```

Add the new constructor parameters and pass them at the return:

```ts
  private constructor(
    // ...existing params
    readonly environment: string | null,
    readonly config: WorkspaceConfig,
  ) {}
```

```ts
return new LegionProcess(
  // ...existing args
  environment,
  mergedConfig,
);
```

Add `environment` to the `buildMiddlewareToolContext` deps interface and return, and pass
`environment` in the `buildMiddlewareToolContext({ ... })` call inside the
`MiddlewareRunner` dependencies:

```ts
interface MiddlewareToolContextDeps {
  // ...existing fields
  environment: string | null;
}
```

```ts
return {
  // ...existing fields
  environment: deps.environment,
  // ...existing fields
};
```

- [ ] **Step 5: Add the environment/config loaders**

Add these functions near `loadWorkspaceConfig`:

```ts
async function loadEnvironmentConfig(
  workspaceRoot: string,
  environment: string,
): Promise<EnvironmentConfig | undefined> {
  const configPath = join(workspaceRoot, '.legion', `config.${environment}.json`);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(
      `Failed to read environment config ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    return JSON.parse(raw) as EnvironmentConfig;
  } catch (err) {
    throw new Error(
      `Failed to parse environment config ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function loadEffectiveWorkspaceConfig(
  workspaceRoot: string,
  environment: string | null,
): Promise<{ config: WorkspaceConfig; routing: RoutingConfig }> {
  const base = await loadWorkspaceConfig(workspaceRoot);
  const local = await loadLocalConfig(workspaceRoot);
  const { routing: localRouting, ...localWorkspaceConfig } = local;
  const envConfig = environment
    ? await loadEnvironmentConfig(workspaceRoot, environment)
    : undefined;
  const baseWithEnv = envConfig ? mergeEnvironmentConfig(base, envConfig) : base;
  const config = deepMerge(baseWithEnv, localWorkspaceConfig) as WorkspaceConfig;
  const routing = deepMerge(envConfig?.routing ?? {}, localRouting ?? {}) as RoutingConfig;
  return { config, routing };
}
```

Remove the now-unused private `deepMerge` and `isPlainObject` functions from the bottom of
`LegionProcess.ts`; the core exports are used instead.

- [ ] **Step 6: Run the tests and typecheck**

Run: `npx vitest run packages/runtime/src/LegionProcess.environment.test.ts packages/core/src/tools/loadMCPSources.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/runtime/src/LegionProcess.ts \
  packages/runtime/src/LegionProcess.environment.test.ts \
  packages/core/src/tools/loadMCPSources.ts \
  packages/core/src/tools/loadMCPSources.test.ts
git commit -m "feat(runtime): resolve environment config and participant overlays at startup"
```

---

## Task 7: Health, auth/me, and the web environment badge

**Files:**

- Modify: `packages/runtime/src/server/routes/health.ts`
- Modify: `packages/runtime/src/server/routes/auth.ts`
- Modify: `packages/runtime/src/server/WebConnector.ts`
- Test: `packages/runtime/src/server/WebConnector.test.ts`
- Create: `packages/web/src/composables/useEnvironment.ts`
- Create: `packages/web/src/composables/useEnvironment.test.ts`
- Modify: `packages/web/src/shell/AppShell.vue`
- Test: `packages/web/src/shell/AppShell.test.ts`
- Modify: `packages/e2e/helpers/api.ts`

**Interfaces:**

- Consumes: `LegionProcess.environment` from Task 6.
- Produces: `GET /api/health` → `{ status: 'ok', environment: string | null }`; `GET /api/auth/me` includes `environment`; `useEnvironment()` returns `{ environment, load }`.

- [ ] **Step 1: Update the health route**

```ts
// packages/runtime/src/server/routes/health.ts
import type { FastifyInstance } from 'fastify';

export async function registerHealthRoute(
  app: FastifyInstance,
  deps: { environment: string | null },
): Promise<void> {
  app.get('/api/health', async (_req, reply) => {
    return reply.send({ status: 'ok', environment: deps.environment });
  });
}
```

- [ ] **Step 2: Update the auth route**

In `packages/runtime/src/server/routes/auth.ts`, add `environment?: string | null` to the
`deps` type and include it in the `/api/auth/me` response:

```ts
return reply.send({
  id: participant.id,
  name: participant.name,
  type: participant.type,
  operator: participant.operator ?? false,
  tools: Object.keys(participant.tools),
  approvalAuthority: participant.approvalAuthority ?? null,
  environment: deps.environment ?? null,
});
```

- [ ] **Step 3: Pass the environment through WebConnector**

In `packages/runtime/src/server/WebConnector.ts`, add to `WebConnectorDeps`:

```ts
  /** Active environment label, or null when no environment is selected. */
  environment?: string | null;
```

Pass it to both route registrations:

```ts
await registerHealthRoute(app, {
  environment: this.deps.environment ?? null,
});
await registerAuthRoutes(app, {
  collective: this.deps.collective,
  credentials: this.deps.credentials,
  jwtSecret: this.jwtSecret,
  environment: this.deps.environment ?? null,
});
```

- [ ] **Step 4: Update the WebConnector tests**

In `packages/runtime/src/server/WebConnector.test.ts`, extend `makeConnector`:

```ts
async function makeConnector(
  opts: { toolResult?: ToolResult; webDistPath?: string; environment?: string | null } = {},
) {
  // ...existing setup
  const connector = new WebConnector({
    collective,
    credentials,
    eventBus,
    serverConfig: { port: 0 },
    webDistPath: opts.webDistPath,
    environment: opts.environment ?? null,
  });
  // ...existing body
}
```

Add these tests:

```ts
describe('WebConnector: environment exposure', () => {
  it('returns the environment from /api/health', async () => {
    const { connector } = await makeConnector({ environment: 'dev' });
    const res = await inject(connector, { method: 'GET', url: '/api/health' });
    expect(JSON.parse(res.body)).toEqual({ status: 'ok', environment: 'dev' });
    await connector.stop();
  });

  it('returns null when no environment is selected', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, { method: 'GET', url: '/api/health' });
    expect(JSON.parse(res.body)).toEqual({ status: 'ok', environment: null });
    await connector.stop();
  });

  it('returns the environment from /api/auth/me', async () => {
    const { connector } = await makeConnector({ environment: 'prod' });
    const loginRes = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    const { token } = JSON.parse(loginRes.body) as { token: string };
    const meRes = await inject(connector, {
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(JSON.parse(meRes.body).environment).toBe('prod');
    await connector.stop();
  });
});
```

- [ ] **Step 5: Add the web environment composable**

```ts
// packages/web/src/composables/useEnvironment.ts
import { ref } from 'vue';
import { useAuth } from './useAuth.js';

const environment = ref<string | null>(null);

export function useEnvironment() {
  const { getToken } = useAuth();

  async function load(): Promise<void> {
    const token = getToken();
    if (!token) {
      environment.value = null;
      return;
    }
    const res = await fetch('/api/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      environment.value = null;
      return;
    }
    const data = (await res.json()) as { environment?: unknown };
    environment.value = typeof data.environment === 'string' ? data.environment : null;
  }

  return { environment, load };
}
```

- [ ] **Step 6: Add the composable tests**

```ts
// packages/web/src/composables/useEnvironment.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from './useAuth.js';
import { useEnvironment } from './useEnvironment.js';

beforeEach(async () => {
  const mod = await import('./useAuth.js');
  mod.useAuth().logout();
  useEnvironment().environment.value = null;
  vi.restoreAllMocks();
});

describe('useEnvironment', () => {
  it('loads the environment from /api/auth/me', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ token: 'tok-1', participantId: 'p1', expiresAt: 9999999999 }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ environment: 'prod' }),
      } as Response);
    await useAuth().login('admin', 'secret');
    const { environment, load } = useEnvironment();
    await load();
    expect(environment.value).toBe('prod');
  });

  it('clears when there is no token', async () => {
    const { environment, load } = useEnvironment();
    environment.value = 'prod';
    await load();
    expect(environment.value).toBeNull();
  });

  it('clears when /api/auth/me fails', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ token: 'tok-1', participantId: 'p1', expiresAt: 9999999999 }),
      } as Response)
      .mockResolvedValueOnce({ ok: false, json: async () => ({}) } as Response);
    await useAuth().login('admin', 'secret');
    const { environment, load } = useEnvironment();
    await load();
    expect(environment.value).toBeNull();
  });
});
```

- [ ] **Step 7: Wire the badge into AppShell**

In `packages/web/src/shell/AppShell.vue`:

```ts
import { useEnvironment } from '../composables/useEnvironment.js';
```

```ts
const { environment, load: loadEnvironment } = useEnvironment();
```

In the existing `watch(isAuthenticated, ...)`:

```ts
if (authed) {
  void approvals.refresh().catch(() => {});
  void loadEnvironment();
} else {
  stopApprovalsFallback();
  environment.value = null;
}
```

In the nav template, after `<NavBadge ... />`:

```html
<span
  v-if="environment"
  data-test="env-badge"
  class="ml-2 rounded-md border border-line px-2 py-1 text-xs text-ink"
>
  env: {{ environment }}
</span>
```

- [ ] **Step 8: Update the AppShell tests**

In `packages/web/src/shell/AppShell.test.ts`, import `useEnvironment`:

```ts
import { useEnvironment } from '../composables/useEnvironment.js';
```

Change `installExecuteFetch` and `mountShellAt`:

```ts
function installExecuteFetch(environment: string | null = null): ReturnType<typeof vi.fn> {
  executeFetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/me') {
      return new Response(JSON.stringify({ environment }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { tool?: string };
    // ...existing tool handling
  });
  vi.stubGlobal('fetch', executeFetch);
  return executeFetch;
}

async function mountShellAt(path: string, environment: string | null = null) {
  await router.push(path);
  await router.isReady();
  installExecuteFetch(environment);
  return mount(AppShell, { global: { plugins: [router] } });
}
```

In `beforeEach`, reset the environment ref:

```ts
useEnvironment().environment.value = null;
```

Add the badge tests:

```ts
it('renders the environment badge when authenticated', async () => {
  await seedAuth();
  const wrapper = await mountShellAt('/', 'prod');
  await flushPromises();
  expect(wrapper.find('[data-test="env-badge"]').text()).toContain('prod');
});

it('hides the environment badge when no environment is set', async () => {
  await seedAuth();
  const wrapper = await mountShellAt('/');
  await flushPromises();
  expect(wrapper.find('[data-test="env-badge"]').exists()).toBe(false);
});
```

- [ ] **Step 9: Update the e2e API types**

In `packages/e2e/helpers/api.ts`:

```ts
export interface MeResult {
  // ...existing fields
  environment: string | null;
}

export interface HealthResult {
  status: string;
  environment: string | null;
}
```

- [ ] **Step 10: Run the tests and typecheck**

Run: `npx vitest run packages/runtime/src/server/WebConnector.test.ts`
Expected: PASS.

Run: `npm run test --workspace=packages/web`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 11: Commit**

```bash
git add packages/runtime/src/server/routes/health.ts \
  packages/runtime/src/server/routes/auth.ts \
  packages/runtime/src/server/WebConnector.ts \
  packages/runtime/src/server/WebConnector.test.ts \
  packages/web/src/composables/useEnvironment.ts \
  packages/web/src/composables/useEnvironment.test.ts \
  packages/web/src/shell/AppShell.vue packages/web/src/shell/AppShell.test.ts \
  packages/e2e/helpers/api.ts
git commit -m "feat(web): expose environment in health, auth/me, and the shell badge"
```

---

## Task 8: Environment-targeted management tools

**Files:**

- Modify: `packages/core/src/tools/management-tools.ts`
- Modify: `packages/core/src/tools/user-tools.ts`
- Modify: `packages/core/src/tools/approval-authority-tool.ts`
- Create: `packages/core/src/tools/management-tools.environment.test.ts`

**Interfaces:**

- Consumes: `Collective.getBase`, `Collective.addEnv`, `Collective.update(id, patch, { environment })`, `Collective.replaceMiddleware(id, middleware, { environment })`, `Collective.retire(id, { environment })` from Task 4; `resolveEnvironment` from Task 1.
- Produces: optional `environment: string` argument on `create_agent`, `modify_agent`, `retire_agent`, `set_tool_policy`, `remove_tool_policy`, `set_participant_groups`, `set_participant_contacts`, `set_participant_middleware`, `set_approval_authority`, `create_user`, `modify_user`.

- [ ] **Step 1: Add the shared helper and schema property**

At the top of `packages/core/src/tools/management-tools.ts`, import:

```ts
import { resolveEnvironment } from '../environment/environment.js';
```

Add near `middlewareSchema`:

```ts
const environmentSchema = {
  type: 'string',
  description: 'Target environment overlay; omit to edit the base participant.',
} as const;

function targetEnvironment(context: ToolContext, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('environment must be a string');
  return resolveEnvironment(value, context.config?.environments);
}
```

Add `environment: environmentSchema` to the `properties` object of every participant mutator
schema in this file.

- [ ] **Step 2: Update `create_agent` and `retire_agent`**

In `createAgentTool.execute`, after `const collective = requireCollective(context);`:

```ts
const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
```

Replace the final add:

```ts
if (environment === null) await collective.add(config);
else await collective.addEnv(config, environment);
```

In `retireAgentTool.execute`:

```ts
const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
await requireCollective(context).retire(id, { environment });
```

- [ ] **Step 3: Update the tool-policy mutators**

In `setToolPolicyTool.execute`, after computing `next`:

```ts
const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
if (environment === null) {
  const base = collective.getBase(participantId) ?? participant;
  const tools = { ...base.tools, [tool]: next };
  await collective.update(participantId, { tools }, { environment });
} else {
  await collective.update(participantId, { tools: { [tool]: next } }, { environment });
}
```

In `removeToolPolicyTool.execute`:

```ts
const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
if (environment === null) {
  const base = collective.getBase(participantId) ?? participant;
  const tools = { ...base.tools };
  delete tools[tool];
  await collective.update(participantId, { tools }, { environment });
} else {
  await collective.update(participantId, { tools: { [tool]: null } }, { environment });
}
```

- [ ] **Step 4: Update groups, contacts, and middleware**

In `setParticipantGroupsTool.execute`:

```ts
const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
await requireCollective(context).update(participantId, { groups: normalized }, { environment });
```

In `setParticipantContactsTool.execute`, change the patch type to `Record<string, unknown>`
and use `null` for env clears:

```ts
const environment = targetEnvironment(context, raw.environment);
const patch: Record<string, unknown> = {};
if (Object.hasOwn(raw, 'contacts')) {
  patch.contacts =
    raw.contacts === null
      ? environment === null
        ? undefined
        : null
      : parseContacts(raw.contacts, 'contacts');
}
if (Object.hasOwn(raw, 'contactGroups')) {
  patch.contactGroups =
    raw.contactGroups === null
      ? environment === null
        ? undefined
        : null
      : parseGroups(raw.contactGroups, 'contactGroups');
}
if (Array.isArray(patch.contacts)) validateContactIds(collective, patch.contacts);
await collective.update(participantId, patch, { environment });
```

In `setParticipantMiddlewareTool.execute`:

```ts
const environment = targetEnvironment(context, input.environment);
const participant = await requireCollective(context).replaceMiddleware(
  input.participantId,
  middleware,
  { environment },
);
```

- [ ] **Step 5: Update `modify_agent`**

Replace the `execute` body with a base/env split:

```ts
  async execute(args, context: ToolContext): Promise<ToolResult> {
    const { id, name, model, systemPrompt, maxIterations, tools, workspaceRoot } = args as {
      id: string;
      name?: string;
      model?: ModelConfig | string;
      systemPrompt?: string;
      maxIterations?: number;
      tools?: Record<string, ToolPolicy>;
      workspaceRoot?: string | null;
    };
    try {
      const raw = args as Record<string, unknown>;
      const environment = targetEnvironment(context, raw.environment);
      if (tools !== undefined) {
        const validated = validateToolsMap(context.toolRegistry, tools);
        if (!validated.ok) throw new Error(validated.error);
      }
      const collective = requireCollective(context);
      const existing = requireVisibleParticipant(context, id);
      if (existing.type !== 'agent') {
        return { status: 'error', error: `Participant ${id} is not an agent` };
      }

      const source = (collective.getBase(id) ?? existing) as AgentConfig;
      const updatedModel: ModelConfig =
        typeof model === 'string'
          ? sanitizeModelConfig({
              model,
              temperature: source.model.temperature,
              maxTokens: source.model.maxTokens,
            })
          : sanitizeModelConfig(model ?? source.model);

      if (environment === null) {
        const patch: Partial<AgentConfig> = {
          name: name ?? source.name,
          model: updatedModel,
          systemPrompt: systemPrompt ?? source.systemPrompt,
          maxIterations: maxIterations ?? source.maxIterations,
          tools: tools ?? source.tools,
        };
        if (workspaceRoot !== undefined) {
          if (workspaceRoot === null || workspaceRoot.trim() === '') {
            patch.workspaceRoot = undefined;
          } else {
            const problem = await workspaceRootError(
              workspaceRoot.trim(),
              context.collectiveWorkspaceRoot ?? context.workspaceRoot,
            );
            if (problem) throw new Error(problem);
            patch.workspaceRoot = workspaceRoot.trim();
          }
        }
        if (Object.hasOwn(raw, 'groups')) {
          patch.groups = raw.groups === null ? undefined : parseGroups(raw.groups);
        }
        if (Object.hasOwn(raw, 'contacts')) {
          patch.contacts =
            raw.contacts === null ? undefined : parseContacts(raw.contacts);
        }
        if (Object.hasOwn(raw, 'contactGroups')) {
          patch.contactGroups =
            raw.contactGroups === null
              ? undefined
              : parseGroups(raw.contactGroups, 'contactGroups');
        }
        if (patch.contacts !== undefined) validateContactIds(collective, patch.contacts);
        await collective.update(id, patch);
      } else {
        const patch: Record<string, unknown> = {};
        if (name !== undefined) patch.name = name;
        if (model !== undefined) patch.model = updatedModel;
        if (systemPrompt !== undefined) patch.systemPrompt = systemPrompt;
        if (maxIterations !== undefined) patch.maxIterations = maxIterations;
        if (tools !== undefined) patch.tools = tools;
        if (workspaceRoot !== undefined) {
          if (workspaceRoot === null || workspaceRoot.trim() === '') {
            patch.workspaceRoot = null;
          } else {
            const problem = await workspaceRootError(
              workspaceRoot.trim(),
              context.collectiveWorkspaceRoot ?? context.workspaceRoot,
            );
            if (problem) throw new Error(problem);
            patch.workspaceRoot = workspaceRoot.trim();
          }
        }
        if (Object.hasOwn(raw, 'groups')) {
          patch.groups = raw.groups === null ? null : parseGroups(raw.groups);
        }
        if (Object.hasOwn(raw, 'contacts')) {
          patch.contacts = raw.contacts === null ? null : parseContacts(raw.contacts);
        }
        if (Object.hasOwn(raw, 'contactGroups')) {
          patch.contactGroups =
            raw.contactGroups === null
              ? null
              : parseGroups(raw.contactGroups, 'contactGroups');
        }
        if (Array.isArray(patch.contacts)) validateContactIds(collective, patch.contacts);
        await collective.update(id, patch, { environment });
      }

      return { status: 'success', data: collective.getOrThrow(id) };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
```

- [ ] **Step 6: Update `set_approval_authority`**

In `packages/core/src/tools/approval-authority-tool.ts`, add the import:

```ts
import { resolveEnvironment } from '../environment/environment.js';
```

Add `environment` to the schema properties:

```ts
      environment: {
        type: 'string',
        description: 'Target environment overlay; omit to edit the base participant.',
      },
```

Replace the write block:

```ts
const environment =
  typeof (args as Record<string, unknown>).environment === 'string'
    ? resolveEnvironment(
        (args as Record<string, unknown>).environment as string,
        context.config?.environments,
      )
    : null;
if (validated === null) {
  await collective.update(
    participantId,
    { approvalAuthority: environment === null ? undefined : null },
    { environment },
  );
} else {
  await collective.update(participantId, { approvalAuthority: validated }, { environment });
}
```

- [ ] **Step 7: Update `create_user` and `modify_user`**

In `packages/core/src/tools/user-tools.ts`, import:

```ts
import { resolveEnvironment } from '../environment/environment.js';
```

Add the same `environment` schema property to both user tool schemas.

In `createUserTool.execute`, after `const collective = requireCollective(context);`:

```ts
const environment =
  typeof (args as Record<string, unknown>).environment === 'string'
    ? resolveEnvironment(
        (args as Record<string, unknown>).environment as string,
        context.config?.environments,
      )
    : null;
```

Replace the final add:

```ts
if (environment === null) await collective.add(config);
else await collective.addEnv(config, environment);
```

In `modifyUserTool.execute`, replace the write block:

```ts
const environment =
  typeof (args as Record<string, unknown>).environment === 'string'
    ? resolveEnvironment(
        (args as Record<string, unknown>).environment as string,
        context.config?.environments,
      )
    : null;

if (environment === null) {
  const patch: Partial<UserConfig> = {};
  if (name !== undefined) patch.name = name;
  if (operator !== undefined) patch.operator = operator;
  if (tools !== undefined) patch.tools = tools;
  if (workspaceRoot !== undefined) {
    if (workspaceRoot === null || workspaceRoot.trim() === '') {
      patch.workspaceRoot = undefined;
    } else {
      const problem = await workspaceRootError(
        workspaceRoot.trim(),
        context.collectiveWorkspaceRoot ?? context.workspaceRoot,
      );
      if (problem) return { status: 'error', error: problem };
      patch.workspaceRoot = workspaceRoot.trim();
    }
  }
  if (Object.hasOwn(raw, 'groups')) {
    patch.groups = raw.groups === null ? undefined : parseGroups(raw.groups);
  }
  if (Object.hasOwn(raw, 'contacts')) {
    patch.contacts = raw.contacts === null ? undefined : parseContacts(raw.contacts);
  }
  if (Object.hasOwn(raw, 'contactGroups')) {
    patch.contactGroups =
      raw.contactGroups === null ? undefined : parseGroups(raw.contactGroups, 'contactGroups');
  }
  if (patch.contacts !== undefined) validateContactIds(collective, patch.contacts);
  await collective.update(id, patch);
} else {
  const patch: Record<string, unknown> = {};
  if (name !== undefined) patch.name = name;
  if (operator !== undefined) patch.operator = operator;
  if (tools !== undefined) patch.tools = tools;
  if (workspaceRoot !== undefined) {
    if (workspaceRoot === null || workspaceRoot.trim() === '') {
      patch.workspaceRoot = null;
    } else {
      const problem = await workspaceRootError(
        workspaceRoot.trim(),
        context.collectiveWorkspaceRoot ?? context.workspaceRoot,
      );
      if (problem) return { status: 'error', error: problem };
      patch.workspaceRoot = workspaceRoot.trim();
    }
  }
  if (Object.hasOwn(raw, 'groups')) {
    patch.groups = raw.groups === null ? null : parseGroups(raw.groups);
  }
  if (Object.hasOwn(raw, 'contacts')) {
    patch.contacts = raw.contacts === null ? null : parseContacts(raw.contacts);
  }
  if (Object.hasOwn(raw, 'contactGroups')) {
    patch.contactGroups =
      raw.contactGroups === null ? null : parseGroups(raw.contactGroups, 'contactGroups');
  }
  if (Array.isArray(patch.contacts)) validateContactIds(collective, patch.contacts);
  await collective.update(id, patch, { environment });
}
return { status: 'success', data: collective.getOrThrow(id) };
```

- [ ] **Step 8: Add the management-tools environment tests**

```ts
// packages/core/src/tools/management-tools.environment.test.ts
import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import { ToolRegistry } from './ToolRegistry.js';
import type { ToolContext } from './Tool.js';
import {
  createAgentTool,
  modifyAgentTool,
  retireAgentTool,
  setParticipantGroupsTool,
  setParticipantContactsTool,
  setToolPolicyTool,
  removeToolPolicyTool,
} from './management-tools.js';
import { setApprovalAuthorityTool } from './approval-authority-tool.js';
import { createUserTool, modifyUserTool } from './user-tools.js';

async function makeContext() {
  const storage = new MemoryStorage();
  const collective = await Collective.load(storage);
  await collective.seedDefaultsIfEmpty();
  const toolRegistry = new ToolRegistry();
  for (const name of ['communicate', 'file_write', 'file_read', 'list_participants']) {
    toolRegistry.register({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ status: 'success', data: null }),
    });
  }
  const context = {
    participant: collective.getOrThrow('operator'),
    collective,
    storage,
    toolRegistry,
    config: { version: '2', environments: ['dev', 'prod'] },
    workspaceRoot: '/tmp',
    collectiveWorkspaceRoot: '/tmp',
  } as unknown as ToolContext;
  return { context, collective, storage };
}

describe('management tools: environment targets', () => {
  it('create_agent writes an env-only participant', async () => {
    const { context, storage } = await makeContext();
    const result = await createAgentTool.execute(
      {
        id: 'dev-only',
        name: 'Dev Only',
        systemPrompt: 'dev',
        model: { model: 'gpt-4o' },
        environment: 'dev',
      },
      context,
    );
    expect(result.status).toBe('success');
    const patch = await storage.readJson<Record<string, unknown>>(
      'collective/participants/dev-only.dev.json',
    );
    expect(patch?.id).toBe('dev-only');
    expect(await storage.exists('collective/participants/dev-only.json')).toBe(false);
  });

  it('set_tool_policy writes only the changed tool', async () => {
    const { context, storage } = await makeContext();
    const result = await setToolPolicyTool.execute(
      {
        participantId: 'operator',
        tool: 'file_write',
        policy: 'requires_approval',
        environment: 'dev',
      },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      tools: { file_write: 'requires_approval' },
    });
  });

  it('remove_tool_policy writes a null removal marker', async () => {
    const { context, storage } = await makeContext();
    const result = await removeToolPolicyTool.execute(
      { participantId: 'operator', tool: 'file_write', environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      tools: { file_write: null },
    });
  });

  it('retire_agent writes a status patch', async () => {
    const { context, storage } = await makeContext();
    await createAgentTool.execute(
      { id: 'agent', name: 'Agent', systemPrompt: 'x', model: { model: 'gpt-4o' } },
      context,
    );
    const result = await retireAgentTool.execute({ id: 'agent', environment: 'dev' }, context);
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/agent.dev.json')).toEqual({
      status: 'retired',
    });
  });

  it('groups and contacts write only their field', async () => {
    const { context, storage } = await makeContext();
    await setParticipantGroupsTool.execute(
      { participantId: 'operator', groups: ['dev'], environment: 'dev' },
      context,
    );
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      groups: ['dev'],
    });

    await setParticipantContactsTool.execute(
      { participantId: 'operator', contacts: null, environment: 'dev' },
      context,
    );
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      groups: ['dev'],
      contacts: null,
    });
  });

  it('set_approval_authority writes the authority patch', async () => {
    const { context, storage } = await makeContext();
    const result = await setApprovalAuthorityTool.execute(
      { participantId: 'operator', authority: { tools: '*' }, environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      approvalAuthority: { tools: '*' },
    });
  });

  it('modify_agent writes only the supplied fields', async () => {
    const { context, storage } = await makeContext();
    await createAgentTool.execute(
      { id: 'agent', name: 'Agent', systemPrompt: 'base', model: { model: 'gpt-4o' } },
      context,
    );
    const result = await modifyAgentTool.execute(
      { id: 'agent', systemPrompt: 'dev prompt', environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/agent.dev.json')).toEqual({
      systemPrompt: 'dev prompt',
    });
  });

  it('create_user and modify_user support environment targets', async () => {
    const { context, storage } = await makeContext();
    await createUserTool.execute({ id: 'user1', name: 'User', environment: 'dev' }, context);
    expect(await storage.exists('collective/participants/user1.dev.json')).toBe(true);

    await createUserTool.execute({ id: 'user2', name: 'User 2' }, context);
    const result = await modifyUserTool.execute(
      { id: 'user2', name: 'Dev User', environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/user2.dev.json')).toEqual({
      name: 'Dev User',
    });
  });

  it('rejects a label outside the allow-list', async () => {
    const { context } = await makeContext();
    const result = await setToolPolicyTool.execute(
      {
        participantId: 'operator',
        tool: 'file_write',
        policy: 'auto',
        environment: 'staging',
      },
      context,
    );
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/allowed: dev, prod/);
  });

  it('base writes still persist the base record', async () => {
    const { context, storage } = await makeContext();
    const result = await setToolPolicyTool.execute(
      { participantId: 'operator', tool: 'file_write', policy: 'requires_approval' },
      context,
    );
    expect(result.status).toBe('success');
    const base = await storage.readJson<Record<string, any>>(
      'collective/participants/operator.json',
    );
    expect(base?.tools.file_write).toBe('requires_approval');
  });
});
```

- [ ] **Step 9: Run the tests and typecheck**

Run: `npx vitest run packages/core/src/tools/management-tools.environment.test.ts packages/core/src/tools/management-tools.test.ts packages/core/src/tools/user-tools.test.ts packages/core/src/tools/approval-authority-tool.test.ts`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add packages/core/src/tools/management-tools.ts \
  packages/core/src/tools/user-tools.ts \
  packages/core/src/tools/approval-authority-tool.ts \
  packages/core/src/tools/management-tools.environment.test.ts
git commit -m "feat(tools): target environment overlays from management tools"
```

---

## Task 9: Environment-targeted `update_agent` in collective-mcp

**Files:**

- Modify: `/home/chris/workspace/repos/legion-collective/src/mcp/update-agent.ts`
- Modify: `/home/chris/workspace/repos/legion-collective/src/mcp/server.ts`
- Test: `/home/chris/workspace/repos/legion-collective/src/mcp/update-agent.test.ts`

**Interfaces:**

- Produces: `UpdateAgentInput.environment?: string`; `tools?: Record<string, string | null>`; `updateAgent` writes `<id>.<env>.json` when `environment` is set.

- [ ] **Step 1: Add the failing tests**

Append to `src/mcp/update-agent.test.ts`:

```ts
it('writes an environment patch without touching the base', async () => {
  const { changed, path } = await updateAgent(dir, {
    participantId: 'assistant',
    environment: 'dev',
    systemPrompt: 'Dev prompt',
  });
  expect(changed).toEqual(['systemPrompt']);
  expect(path).toBe(join(dir, 'assistant.dev.json'));
  const patch = JSON.parse(await readFile(join(dir, 'assistant.dev.json'), 'utf8'));
  expect(patch).toEqual({ systemPrompt: 'Dev prompt' });
  const base = await readParticipant('assistant');
  expect(base.systemPrompt).toBe('You are an assistant.');
});

it('merges tools into an existing environment patch and supports null removal', async () => {
  await writeFile(
    join(dir, 'assistant.dev.json'),
    JSON.stringify({ tools: { file_read: 'auto' } }),
  );
  const { changed } = await updateAgent(dir, {
    participantId: 'assistant',
    environment: 'dev',
    tools: { file_read: null, file_write: 'requires_approval' },
  });
  expect(changed).toEqual(['tools']);
  const patch = JSON.parse(await readFile(join(dir, 'assistant.dev.json'), 'utf8'));
  expect(patch.tools).toEqual({ file_write: 'requires_approval' });
});

it('preserves base model fields in an environment patch', async () => {
  await writeParticipant('assistant', {
    ...agentConfig,
    model: { model: 'GLM-5.3-Flash-EXL3', temperature: 0.2 },
  });
  await updateAgent(dir, {
    participantId: 'assistant',
    environment: 'dev',
    model: 'gpt-4o',
  });
  const patch = JSON.parse(await readFile(join(dir, 'assistant.dev.json'), 'utf8'));
  expect(patch.model).toEqual({ model: 'gpt-4o', temperature: 0.2 });
});

it('rejects invalid environment labels', async () => {
  await expect(
    updateAgent(dir, { participantId: 'assistant', environment: 'Dev', systemPrompt: 'x' }),
  ).rejects.toMatchObject({ code: 'VALIDATION' });
  await expect(
    updateAgent(dir, { participantId: 'assistant', environment: 'local', systemPrompt: 'x' }),
  ).rejects.toMatchObject({ code: 'VALIDATION' });
});

it('uses an existing env patch when there is no base', async () => {
  await writeFile(
    join(dir, 'env-only.dev.json'),
    JSON.stringify({
      id: 'env-only',
      name: 'Env Only',
      type: 'agent',
      tools: {},
      systemPrompt: 'x',
      model: { model: 'gpt-4o' },
      maxIterations: 5,
    }),
  );
  const { changed } = await updateAgent(dir, {
    participantId: 'env-only',
    environment: 'dev',
    systemPrompt: 'y',
  });
  expect(changed).toEqual(['systemPrompt']);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd /home/chris/workspace/repos/legion-collective && npx vitest run src/mcp/update-agent.test.ts`
Expected: FAIL — `environment` is ignored and `assistant.dev.json` is missing.

- [ ] **Step 3: Implement the environment-aware update**

In `src/mcp/update-agent.ts`, change the input type:

```ts
export interface UpdateAgentInput {
  participantId: string;
  environment?: string;
  systemPrompt?: string;
  tools?: Record<string, string | null>;
  model?: string;
  maxIterations?: number;
}
```

Add the label validator near the constants:

```ts
const ENVIRONMENT_LABEL_PATTERN = /^[a-z][a-z0-9-]*$/;
const MAX_ENVIRONMENT_LABEL_LENGTH = 32;

function validateEnvironment(value: string): string {
  if (value.length > MAX_ENVIRONMENT_LABEL_LENGTH) {
    throw new UpdateAgentError(
      'VALIDATION',
      `environment must be at most ${MAX_ENVIRONMENT_LABEL_LENGTH} characters`,
    );
  }
  if (!ENVIRONMENT_LABEL_PATTERN.test(value)) {
    throw new UpdateAgentError(
      'VALIDATION',
      `environment must match ${ENVIRONMENT_LABEL_PATTERN}: ${value}`,
    );
  }
  if (value === 'local') {
    throw new UpdateAgentError('VALIDATION', 'environment "local" is reserved');
  }
  return value;
}
```

Replace the body of `updateAgent` with:

```ts
export async function updateAgent(
  collectiveDir: string,
  input: UpdateAgentInput,
): Promise<{ path: string; changed: string[] }> {
  if (PROTECTED.has(input.participantId)) {
    throw new UpdateAgentError(
      'PROTECTED_TARGET',
      `Refusing to modify protected participant: ${input.participantId}. ` +
        'The caretaker improves others; humans improve the caretaker.',
    );
  }
  const id = input.participantId;
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id) ||
    id.includes('..') ||
    id !== id.trim()
  ) {
    throw new UpdateAgentError(
      'VALIDATION',
      `participantId must be a plain identifier (letters, digits, '-', '_'): ${String(id)}`,
    );
  }
  const environment =
    input.environment === undefined ? undefined : validateEnvironment(input.environment);

  const root = resolve(collectiveDir);
  const basePath = join(root, `${id}.json`);
  const patchPath = environment ? join(root, `${id}.${environment}.json`) : basePath;
  const targetPath = environment ? patchPath : basePath;
  if (!targetPath.startsWith(root + sep)) {
    throw new UpdateAgentError('VALIDATION', `participantId escapes collective dir: ${id}`);
  }

  const readJson = async (path: string): Promise<Record<string, unknown> | undefined> => {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  };

  const baseConfig = await readJson(basePath);
  const existingPatch = environment ? await readJson(patchPath) : undefined;
  const source = baseConfig ?? existingPatch;
  if (!source) {
    throw new UpdateAgentError('NOT_FOUND', `Unknown participant: ${id}`);
  }
  if (source.type !== 'agent') {
    throw new UpdateAgentError('VALIDATION', `Participant ${id} is not an agent`);
  }

  const changed: string[] = [];
  const target: Record<string, unknown> = environment
    ? structuredClone(existingPatch ?? {})
    : structuredClone(source);

  if (input.systemPrompt !== undefined) {
    if (typeof input.systemPrompt !== 'string' || input.systemPrompt.trim() === '') {
      throw new UpdateAgentError('VALIDATION', 'systemPrompt must be a non-empty string');
    }
    target.systemPrompt = input.systemPrompt;
    changed.push('systemPrompt');
  }

  if (input.tools !== undefined) {
    const tools: Record<string, unknown> = {
      ...((target.tools as Record<string, unknown>) ?? {}),
    };
    for (const [tool, policy] of Object.entries(input.tools)) {
      if (policy === null) {
        delete tools[tool];
        continue;
      }
      if (FORBIDDEN_TOOLS.has(tool)) {
        throw new UpdateAgentError(
          'VALIDATION',
          `Tool ${tool} may not be granted via update_agent`,
        );
      }
      if (!ALLOWED_POLICIES.has(policy)) {
        throw new UpdateAgentError(
          'VALIDATION',
          `Policy for ${tool} must be 'auto' or 'requires_approval' (got '${policy}')`,
        );
      }
      if (APPROVAL_GATED_ONLY.has(tool) && policy !== 'requires_approval') {
        throw new UpdateAgentError(
          'VALIDATION',
          `Tool ${tool} may only be granted as 'requires_approval' (the operator must stay in the loop)`,
        );
      }
      tools[tool] = policy;
    }
    target.tools = tools;
    changed.push('tools');
  }

  if (input.model !== undefined) {
    if (typeof input.model !== 'string' || input.model.trim() === '') {
      throw new UpdateAgentError('VALIDATION', 'model must be a non-empty string');
    }
    target.model = {
      ...((source.model as Record<string, unknown>) ?? {}),
      model: input.model,
    };
    changed.push('model');
  }

  if (input.maxIterations !== undefined) {
    if (
      !Number.isInteger(input.maxIterations) ||
      input.maxIterations < 1 ||
      input.maxIterations > 100
    ) {
      throw new UpdateAgentError('VALIDATION', 'maxIterations must be an integer in [1, 100]');
    }
    target.maxIterations = input.maxIterations;
    changed.push('maxIterations');
  }

  if (changed.length === 0) {
    throw new UpdateAgentError('NO_CHANGES', 'Provide at least one field to change');
  }

  await writeFile(targetPath, JSON.stringify(target, null, 2) + '\n');
  return { path: targetPath, changed };
}
```

- [ ] **Step 4: Update the MCP tool schema**

In `src/mcp/server.ts`:

```ts
  {
    participantId: z.string(),
    environment: z.string().optional(),
    systemPrompt: z.string().optional(),
    tools: z.record(z.string(), z.union([z.string(), z.null()])).optional(),
    model: z.string().optional(),
    maxIterations: z.number().int().min(1).max(100).optional(),
  },
```

Update the description:

```ts
  "Update an existing agent participant's systemPrompt, tools policy, model or maxIterations. " +
    'Pass environment to write only the changed fields into <id>.<env>.json. ' +
    'Refuses protected targets (operator, caretaker-agent).',
```

- [ ] **Step 5: Run the tests and typecheck**

Run: `cd /home/chris/workspace/repos/legion-collective && npm test`
Expected: PASS.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
cd /home/chris/workspace/repos/legion-collective
git add src/mcp/update-agent.ts src/mcp/update-agent.test.ts src/mcp/server.ts
git commit -m "feat(mcp): target environment participant patches from update_agent"
```

---

## Task 10: Refresh `legion-collective` templates and add dev/prod deployment

**Files (all under `/home/chris/workspace/repos/legion-collective`):**

- Replace: `config/workspace/.legion/collective/participants/*.json`
- Modify: `config/workspace/.legion/config.json`
- Create: `config/workspace/.legion/config.dev.json`, `config.prod.json`
- Create: participant patches (below)
- Modify: `deploy/docker-compose.yml`
- Create: `deploy/.env.example`
- Modify: `deploy/README.md`
- Modify: `scripts/provision-workspace.sh`

**Interfaces:**

- Produces: base templates matching the live operational roster, `dev`/`prod` overlays, and compose profiles selected by `LEGION_ENV`, `LEGION_HOST_PORT`, `LEGION_WORKSPACE_HOST`, `LEGION_ENV_FILE`, `LEGION_CONTAINER_NAME`.

- [ ] **Step 1: Refresh the participant templates from the live roster**

```bash
cd /home/chris/workspace/repos/legion-collective
for id in assistant caretaker-agent caretaker operator chris-web coding compaction-agent implementer researcher reviewer; do
  cp "/home/chris/workspace/.legion/collective/participants/${id}.json" \
    "config/workspace/.legion/collective/participants/${id}.json"
done
ls config/workspace/.legion/collective/participants
```

Expected: the ten ids above; `compaction-smoke` and `limited-tester` are absent.

- [ ] **Step 2: Add the environment allow-list to base config**

In `config/workspace/.legion/config.json`, add:

```json
  "environments": ["dev", "prod"],
```

Keep the existing `server`, `mcpServers`, and `connectors` entries.

- [ ] **Step 3: Add the environment config overlays**

```json
// config/workspace/.legion/config.dev.json
{
  "logging": { "level": "debug" }
}
```

```json
// config/workspace/.legion/config.prod.json
{
  "logging": { "level": "info" }
}
```

- [ ] **Step 4: Add the participant patches**

`config/workspace/.legion/collective/participants/caretaker-agent.dev.json`:

```json
{
  "status": "active"
}
```

`config/workspace/.legion/collective/participants/caretaker-agent.prod.json`:

```json
{
  "status": "retired"
}
```

`config/workspace/.legion/collective/participants/assistant.dev.json`:

```json
{
  "tools": {
    "file_write": "auto",
    "create_agent": "auto",
    "modify_agent": "auto",
    "retire_agent": "auto",
    "set_tool_policy": "auto",
    "remove_tool_policy": "auto",
    "set_participant_middleware": "auto",
    "set_participant_groups": "auto",
    "set_participant_contacts": "auto",
    "set_approval_authority": "auto",
    "save_provider": "auto",
    "delete_provider": "auto",
    "save_routing": "auto",
    "set_credential": "auto",
    "mcp__collective__skill_write": "auto",
    "mcp__collective__update_agent": "auto"
  }
}
```

`config/workspace/.legion/collective/participants/assistant.prod.json`:

```json
{
  "tools": {
    "file_write": "requires_approval",
    "create_agent": "requires_approval",
    "modify_agent": "requires_approval",
    "retire_agent": "requires_approval",
    "set_tool_policy": "requires_approval",
    "remove_tool_policy": "requires_approval",
    "set_participant_middleware": "requires_approval",
    "set_participant_groups": "requires_approval",
    "set_participant_contacts": "requires_approval",
    "set_approval_authority": "requires_approval",
    "save_provider": "requires_approval",
    "delete_provider": "requires_approval",
    "save_routing": "requires_approval",
    "set_credential": "requires_approval",
    "mcp__collective__skill_write": "requires_approval",
    "mcp__collective__update_agent": "requires_approval"
  }
}
```

`config/workspace/.legion/collective/participants/coding.dev.json`:

```json
{
  "tools": {
    "file_write": "auto"
  }
}
```

`config/workspace/.legion/collective/participants/coding.prod.json`:

```json
{
  "tools": {
    "file_write": "requires_approval"
  }
}
```

- [ ] **Step 5: Parameterize the compose file**

Replace `deploy/docker-compose.yml` with:

```yaml
services:
  legion:
    image: legion:collective-v2
    container_name: ${LEGION_CONTAINER_NAME:-legion-collective}
    restart: unless-stopped
    ports:
      - '${LEGION_HOST_PORT:-3000}:3000'
    env_file: ${LEGION_ENV_FILE:-/opt/data/secrets/legion-collective.env}
    environment:
      - HOST=0.0.0.0
      - LEGION_WORKSPACE=/workspace
      - LEGION_ENV=${LEGION_ENV:-}
    volumes:
      # Workspace state (config, participants, conversations, secrets).
      - ${LEGION_WORKSPACE_HOST:-/home/chris/workspace}:/workspace
      # Asset mounts are deployment code, not workspace state.
      - /home/chris/hermes-next-workspace/legion-collective/dist/connector-telegram-v2:/app/legion-connector-telegram:ro
      - /home/chris/hermes-next-workspace/legion-collective/dist/mcp:/app/collective-mcp:ro
      - /home/chris/hermes-next-workspace/legion-collective/services/caretaker/dist:/app/collective-services/caretaker:ro
      - /home/chris/hermes-next-workspace/legion-collective/config/providers:/home/node/.config/legion/providers
    healthcheck:
      test:
        [
          'CMD',
          'node',
          '-e',
          "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
        ]
      interval: 30s
      timeout: 5s
      retries: 3
```

- [ ] **Step 6: Add the compose profile example**

Create `deploy/.env.example`:

```dotenv
# Copy to deploy/.env and choose one profile.

# Dev profile
LEGION_ENV=dev
LEGION_HOST_PORT=3001
LEGION_WORKSPACE_HOST=/home/chris/legion-dev-workspace
LEGION_ENV_FILE=/opt/data/secrets/legion-dev.env
LEGION_CONTAINER_NAME=legion-collective-dev

# Prod profile
# LEGION_ENV=prod
# LEGION_HOST_PORT=3000
# LEGION_WORKSPACE_HOST=/home/chris/workspace
# LEGION_ENV_FILE=/opt/data/secrets/legion-collective.env
# LEGION_CONTAINER_NAME=legion-collective
```

- [ ] **Step 7: Document the environment profiles**

Append to `deploy/README.md`:

````markdown
## Environments

`LEGION_ENV` selects an environment overlay. Unset means base config only.

- `.legion/config.dev.json` / `.legion/config.prod.json` override workspace config.
- `.legion/collective/participants/<id>.<env>.json` patches a participant.
- `config.local.json` still wins over both and stays machine-local/gitignored.

Each environment is a separate process, workspace, secret store, and host port:

| Profile | `LEGION_ENV` | Workspace                          | Port | Container               | Secrets                                   |
| ------- | ------------ | ---------------------------------- | ---- | ----------------------- | ----------------------------------------- |
| dev     | `dev`        | `/home/chris/legion-dev-workspace` | 3001 | `legion-collective-dev` | `/opt/data/secrets/legion-dev.env`        |
| prod    | `prod`       | `/home/chris/workspace`            | 3000 | `legion-collective`     | `/opt/data/secrets/legion-collective.env` |

Bring up a profile:

```bash
cd deploy
cp .env.example .env
# edit .env to keep only the profile you want
docker compose up -d
```
````

The dev workspace needs its own `LEGION_SECRETS_KEY`, bot tokens, provider keys,
and connector state. Provision it once:

```bash
LEGION_WORKSPACE_ROOT=/home/chris/legion-dev-workspace \
  /home/chris/workspace/repos/legion-collective/scripts/provision-workspace.sh
```

For the live `/home/chris/workspace` (a git repo), set `LEGION_ALLOW_GIT_ROOT=1`.

The base participant templates are dev-friendly. The `prod` overlays retire
`caretaker-agent` and approval-gate the mutating tools on `assistant`; `coding`
keeps `execute_command` and the process family `auto` (accepted residual risk
until path-scoped tool policy exists).

````

- [ ] **Step 8: Allow provisioning a git-root workspace**

In `scripts/provision-workspace.sh`, replace the git check:

```bash
if [ -d "$ROOT/.git" ] && [ "${LEGION_ALLOW_GIT_ROOT:-0}" != "1" ]; then
  echo "ERROR: $ROOT is a git repo — set LEGION_ALLOW_GIT_ROOT=1 to seed it anyway" >&2
  exit 1
fi
````

- [ ] **Step 9: Validate the JSON templates and run the collective tests**

```bash
cd /home/chris/workspace/repos/legion-collective
for f in $(find config/workspace/.legion -name '*.json'); do
  node -e "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'))" "$f"
done
npm test
```

Expected: no JSON errors; tests PASS.

- [ ] **Step 10: Commit**

```bash
git add config/workspace/.legion deploy/docker-compose.yml deploy/.env.example \
  deploy/README.md scripts/provision-workspace.sh
git commit -m "feat(deploy): add dev/prod environment overlays and compose profiles"
```

---

## Task 11: Inert live seed

**Files:**

- Seed only: `/home/chris/workspace/.legion/config.dev.json`, `config.prod.json`, and participant patches.
- Do not overwrite: `/home/chris/workspace/.legion/config.json` or existing base participant files.

- [ ] **Step 1: Seed the overlay files without overwriting live base files**

```bash
cd /home/chris/workspace/repos/legion-collective
LEGION_ALLOW_GIT_ROOT=1 LEGION_WORKSPACE_ROOT=/home/chris/workspace \
  scripts/provision-workspace.sh
```

Expected: `skip (exists)` for the live base config and participants; `seeded` for
`config.dev.json`, `config.prod.json`, and the new `*.dev.json` / `*.prod.json` patches.

- [ ] **Step 2: Verify the seed and that base files were not replaced**

```bash
ls -1 /home/chris/workspace/.legion/config.dev.json \
  /home/chris/workspace/.legion/config.prod.json \
  /home/chris/workspace/.legion/collective/participants/assistant.prod.json \
  /home/chris/workspace/.legion/collective/participants/caretaker-agent.prod.json \
  /home/chris/workspace/.legion/collective/participants/coding.prod.json
```

- [ ] **Step 3: Confirm the running process has no environment selected**

```bash
docker exec legion-collective printenv LEGION_ENV || true
```

Expected: no output (or empty). Do not restart the container in this thread.

- [ ] **Step 4: Record the operator handoff**

In the thread notes, state:

- Live base config still lacks `environments`; the operator adds
  `"environments": ["dev", "prod"]` to `/home/chris/workspace/.legion/config.json`.
- The operator restarts with `LEGION_ENV=prod` when ready.
- Until then, behavior is unchanged.

---

## Task 12: Full verification gates

**Files:** none (verification only).

- [ ] **Step 1: Run the Legion gates**

```bash
cd /home/chris/workspace/threads/2026-12-07-multi-environment/legion
npm run format:check
npm run typecheck
npm test
npm run test --workspace=packages/web
```

Expected: all PASS. If `format:check` fails, run `npm run format`, then re-run
`format:check` and commit the formatting changes.

- [ ] **Step 2: Run the legion-collective gates**

```bash
cd /home/chris/workspace/repos/legion-collective
npm test
npm run typecheck
```

Expected: all PASS.

- [ ] **Step 3: Request code review**

Use `superpowers:requesting-code-review` against the two branches:

- Legion: `feat/multi-environment` in the worktree.
- legion-collective: `master` in `/home/chris/workspace/repos/legion-collective`.

Address review findings, then re-run the gates.

- [ ] **Step 4: Commit any verification fixes**

```bash
cd /home/chris/workspace/threads/2026-12-07-multi-environment/legion
git status --short
git add -A
git commit -m "chore: apply verification fixes for multi-environment support"
```

Only commit if there are changes.

---

## Spec coverage self-check

| Spec section                                    | Task(s)                    |
| ----------------------------------------------- | -------------------------- |
| §5 selection/validation                         | 1, 6                       |
| §6 config overlay + merge                       | 2, 6                       |
| §7 participant overlays + merge                 | 3, 4                       |
| §8 write semantics                              | 4, 8, 9                    |
| §9 runtime exposure (contexts/health/events/UI) | 5, 6, 7                    |
| §10 connector identities                        | 2, 10                      |
| §11 legion-collective deployment                | 10, 11                     |
| §12 error handling                              | 1, 2, 4, 8, 9              |
| §13 compatibility                               | 6 (unset-environment test) |
| §14 testing                                     | 1–9                        |
| §15 decisions                                   | All tasks                  |

## Type-consistency check

- `Collective.load(storage, { environment })` is used by Task 6; Task 4 defines the options.
- `Collective.update(id, patch, { environment })`, `replaceMiddleware(id, middleware, { environment })`,
  and `retire(id, { environment })` are defined in Task 4 and consumed in Task 8.
- `resolveEnvironment(value, allowed)` is defined in Task 1 and used in Tasks 6, 8, and 9.
- `mergeEnvironmentConfig(base, overlay)` is defined in Task 2 and used in Task 6.
- `mergeParticipantPatch(base, patch)` and `validateEffectiveParticipant(config)` are defined
  in Task 3 and used in Tasks 4 and 9.
- `environment?: string | null` is added to `ToolContext`, `MiddlewareHookContext`,
  `ServiceContext`, and `ConnectorContext` in Task 5; Task 6 populates them.
- `process:ready` is `{ workspaceRoot, environment }` from Task 1; Task 6 emits it.
- `WebConnectorDeps.environment` is added in Task 7; Task 6 passes it.
