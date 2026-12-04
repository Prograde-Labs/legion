# Participant Contacts and Groups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-participant outbound contact lists and group tags, enforce them in `communicate` and the participant directory tools, and expose them through management tools and the web UI.

**Architecture:** Three optional fields on `BaseParticipant` (`groups`, `contacts`, `contactGroups`) drive a pure resolver in `packages/core/src/collective/directory.ts`. The resolver computes the set of participants a viewer may see/reach; the four participant-facing tools apply it, and management tools validate and persist the fields. Internal `MessageRouter` routing is untouched.

**Tech Stack:** TypeScript (ESM, NodeNext), Vitest, Vue 3 + Vite, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-03-participant-contacts-design.md`

## Global Constraints

- Node >= 20; all relative imports use `.js` extensions; type-only imports use `import type`.
- Prettier: single quotes, semicolons, trailing commas, 100 columns, 2-space indent.
- A participant is restricted iff `contacts` or `contactGroups` is present; both absent = open.
- Group membership resolves to **active** participants only, everywhere.
- Non-contacts are hidden = absent; failures use the exact message `Participant not found: <id>`.
- `list_participants` and `watch_participants` default to `status: 'active'`.
- No new operator special-casing. Contacts apply uniformly to every participant.
- System routing (approval bubbling, `replyTo` delivery, service `errorNotify`, connector delivery) is not filtered.
- Verification order before completion: `npm run format:check` → `npm run typecheck` → `npm test`; add `npm run test --workspace=packages/web` when touching `packages/web`.

---

### Task 1: Participant fields, resolver, and validation helpers

**Files:**

- Modify: `packages/types/src/participant.ts`
- Create: `packages/core/src/collective/directory.ts`
- Test: `packages/core/src/collective/directory.test.ts`

**Interfaces:**

- Consumes: `Collective` (`get`, `list`, `listActive`), `BaseParticipant`.
- Produces:
  - `isRestricted(participant: BaseParticipant): boolean`
  - `visibleIds(collective: Collective, viewerId: string): Set<string>`
  - `canCommunicate(collective: Collective, senderId: string, targetId: string): boolean`
  - `parseStatusFilter(value: unknown): 'active' | 'retired' | 'all'`
  - `parseGroups(value: unknown, field?: string): string[]`
  - `parseContacts(value: unknown, field?: string): string[]`
  - `validateContactIds(collective: Collective, contacts: string[], extraAllowed?: string[]): void`

- [ ] **Step 1: Add the three optional fields to `BaseParticipant`**

In `packages/types/src/participant.ts`, inside `BaseParticipant` after `workspaceRoot`:

```ts
  /** Group tags this participant belongs to. */
  groups?: string[];
  /** Participant IDs this participant may reach. */
  contacts?: string[];
  /** Group names this participant may reach. */
  contactGroups?: string[];
```

- [ ] **Step 2: Write the failing resolver test**

Create `packages/core/src/collective/directory.test.ts`:

```ts
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from './Collective.js';
import {
  canCommunicate,
  isRestricted,
  parseContacts,
  parseGroups,
  parseStatusFilter,
  validateContactIds,
  visibleIds,
} from './directory.js';
import type { BaseParticipant, ParticipantConfig } from '@legion-collective/types';

function user(id: string, extra: Partial<BaseParticipant> = {}): ParticipantConfig {
  return {
    id,
    name: id,
    type: 'user',
    tools: {},
    status: 'active',
    ...extra,
  } as ParticipantConfig;
}

function collectiveWith(participants: ParticipantConfig[]): Collective {
  return new Collective(new MemoryStorage(), participants);
}

describe('isRestricted', () => {
  it('is open when both contact lists are absent', () => {
    expect(isRestricted(user('a'))).toBe(false);
  });

  it('is restricted when either contact list is present', () => {
    expect(isRestricted(user('a', { contacts: [] }))).toBe(true);
    expect(isRestricted(user('a', { contactGroups: ['eng'] }))).toBe(true);
  });
});

describe('visibleIds', () => {
  it('an open viewer sees every participant, including retired ones', () => {
    const collective = collectiveWith([
      user('viewer'),
      user('active'),
      user('retired', { status: 'retired' }),
    ]);
    expect([...visibleIds(collective, 'viewer')].sort()).toEqual(['active', 'retired', 'viewer']);
  });

  it('a restricted viewer sees self, direct contacts, and active group members', () => {
    const collective = collectiveWith([
      user('viewer', { contacts: ['retired-contact'], contactGroups: ['eng'] }),
      user('retired-contact', { status: 'retired' }),
      user('eng-active', { groups: ['eng'] }),
      user('eng-retired', { groups: ['eng'], status: 'retired' }),
      user('stranger'),
    ]);
    expect([...visibleIds(collective, 'viewer')].sort()).toEqual([
      'eng-active',
      'retired-contact',
      'viewer',
    ]);
  });

  it('empty contacts means nobody but self', () => {
    const collective = collectiveWith([user('viewer', { contacts: [] }), user('other')]);
    expect([...visibleIds(collective, 'viewer')]).toEqual(['viewer']);
  });

  it('unions direct contacts with group members', () => {
    const collective = collectiveWith([
      user('viewer', { contacts: ['direct'], contactGroups: ['eng'] }),
      user('direct'),
      user('member', { groups: ['eng'] }),
      user('other'),
    ]);
    expect([...visibleIds(collective, 'viewer')].sort()).toEqual(['direct', 'member', 'viewer']);
  });
});

describe('canCommunicate', () => {
  it('allows self and active visible contacts', () => {
    const collective = collectiveWith([user('viewer', { contacts: ['friend'] }), user('friend')]);
    expect(canCommunicate(collective, 'viewer', 'viewer')).toBe(true);
    expect(canCommunicate(collective, 'viewer', 'friend')).toBe(true);
  });

  it('rejects retired direct contacts, non-contacts, and unknown ids', () => {
    const collective = collectiveWith([
      user('viewer', { contacts: ['retired', 'missing'] }),
      user('retired', { status: 'retired' }),
      user('stranger'),
    ]);
    expect(canCommunicate(collective, 'viewer', 'retired')).toBe(false);
    expect(canCommunicate(collective, 'viewer', 'stranger')).toBe(false);
    expect(canCommunicate(collective, 'viewer', 'nobody')).toBe(false);
  });
});

describe('validation helpers', () => {
  it('parses status filters', () => {
    expect(parseStatusFilter(undefined)).toBe('active');
    expect(parseStatusFilter('all')).toBe('all');
    expect(() => parseStatusFilter('nope')).toThrow("status must be 'active', 'retired', or 'all'");
  });

  it('trims, dedupes, and rejects empty group names', () => {
    expect(parseGroups([' eng ', 'eng', 'ops'])).toEqual(['eng', 'ops']);
    expect(() => parseGroups([''])).toThrow('groups entries must be non-empty');
  });

  it('rejects empty contact ids and unknown ids', () => {
    expect(parseContacts([' alice ', 'alice'])).toEqual(['alice']);
    expect(() => parseContacts([''])).toThrow('contacts entries must be non-empty');
    const collective = collectiveWith([user('alice'), user('bob')]);
    expect(() => validateContactIds(collective, ['nobody'])).toThrow(
      'Unknown participant id in contacts: nobody',
    );
    expect(() => validateContactIds(collective, ['self'], ['self'])).not.toThrow();
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/collective/directory.test.ts`
Expected: FAIL — cannot resolve `./directory.js`.

- [ ] **Step 4: Create `packages/core/src/collective/directory.ts`**

```ts
import type { BaseParticipant } from '@legion-collective/types';
import type { Collective } from './Collective.js';

export type ParticipantStatusFilter = 'active' | 'retired' | 'all';

export function isRestricted(participant: BaseParticipant): boolean {
  return participant.contacts !== undefined || participant.contactGroups !== undefined;
}

export function parseStatusFilter(value: unknown): ParticipantStatusFilter {
  if (value === undefined) return 'active';
  if (value === 'active' || value === 'retired' || value === 'all') return value;
  throw new Error("status must be 'active', 'retired', or 'all'");
}

export function parseGroups(value: unknown, field = 'groups'): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  const groups: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error(`${field} entries must be strings`);
    const trimmed = item.trim();
    if (trimmed === '') throw new Error(`${field} entries must be non-empty`);
    if (!groups.includes(trimmed)) groups.push(trimmed);
  }
  return groups;
}

export function parseContacts(value: unknown, field = 'contacts'): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  const contacts: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error(`${field} entries must be strings`);
    const trimmed = item.trim();
    if (trimmed === '') throw new Error(`${field} entries must be non-empty`);
    if (!contacts.includes(trimmed)) contacts.push(trimmed);
  }
  return contacts;
}

export function validateContactIds(
  collective: Collective,
  contacts: string[],
  extraAllowed: string[] = [],
): void {
  const allowed = new Set(collective.list().map((participant) => participant.id));
  for (const id of extraAllowed) allowed.add(id);
  for (const id of contacts) {
    if (!allowed.has(id)) throw new Error(`Unknown participant id in contacts: ${id}`);
  }
}

function statusOf(participant: BaseParticipant): 'active' | 'retired' {
  return participant.status ?? 'active';
}

export function visibleIds(collective: Collective, viewerId: string): Set<string> {
  const viewer = collective.get(viewerId);
  const ids = new Set<string>([viewerId]);
  if (!viewer) return ids;
  if (!isRestricted(viewer)) {
    for (const participant of collective.list()) ids.add(participant.id);
    return ids;
  }
  for (const id of viewer.contacts ?? []) {
    if (collective.get(id)) ids.add(id);
  }
  const groups = new Set(viewer.contactGroups ?? []);
  if (groups.size > 0) {
    for (const participant of collective.listActive()) {
      if ((participant.groups ?? []).some((group) => groups.has(group))) {
        ids.add(participant.id);
      }
    }
  }
  return ids;
}

export function canCommunicate(
  collective: Collective,
  senderId: string,
  targetId: string,
): boolean {
  const target = collective.get(targetId);
  if (!target || statusOf(target) !== 'active') return false;
  return visibleIds(collective, senderId).has(targetId);
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `npx vitest run packages/core/src/collective/directory.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/types/src/participant.ts packages/core/src/collective/directory.ts packages/core/src/collective/directory.test.ts
git commit -m "feat(core): add participant contact resolver"
```

---

### Task 2: Filter `list_participants` and `get_participant`

**Files:**

- Modify: `packages/core/src/tools/management-tools.ts` (`listParticipantsTool`, `getParticipantTool`)
- Test: `packages/core/src/tools/management-tools.test.ts`

**Interfaces:**

- Consumes: `isRestricted`, `parseGroups`, `parseStatusFilter`, `visibleIds` from `../collective/directory.js`.
- Produces: `list_participants` accepts `{ status?: 'active' | 'retired' | 'all'; groups?: string[] }` and returns rows with `groups: string[]` and `restricted: boolean`. `get_participant` returns only visible participants.

- [ ] **Step 1: Add the failing tests**

In `packages/core/src/tools/management-tools.test.ts`, add `import { ... }` unchanged and append these tests inside the existing `describe` block that contains the `list_participants` tests:

```ts
it('list_participants defaults to active participants', async () => {
  const { context, collective } = await makeContext();
  await collective.add({
    id: 'retired-x',
    name: 'Retired X',
    type: 'user',
    tools: {},
    status: 'retired',
  });
  const result = await listParticipantsTool.execute({}, context);
  const ids = (result.data as Array<{ id: string }>).map((p) => p.id);
  expect(ids).toContain('operator');
  expect(ids).not.toContain('retired-x');
});

it('list_participants can include retired participants', async () => {
  const { context, collective } = await makeContext();
  await collective.add({
    id: 'retired-x',
    name: 'Retired X',
    type: 'user',
    tools: {},
    status: 'retired',
  });
  const retired = await listParticipantsTool.execute({ status: 'retired' }, context);
  expect((retired.data as Array<{ id: string }>).map((p) => p.id)).toEqual(['retired-x']);
  const all = await listParticipantsTool.execute({ status: 'all' }, context);
  expect((all.data as Array<{ id: string }>).map((p) => p.id)).toContain('retired-x');
});

it('list_participants applies an OR group filter and exposes groups/restricted', async () => {
  const { context, collective } = await makeContext();
  await collective.add({
    id: 'eng-agent',
    name: 'Eng',
    type: 'user',
    tools: {},
    groups: ['eng'],
  });
  await collective.add({
    id: 'ops-agent',
    name: 'Ops',
    type: 'user',
    tools: {},
    groups: ['ops'],
  });
  const result = await listParticipantsTool.execute({ groups: ['eng', 'ops'] }, context);
  const rows = result.data as Array<{ id: string; groups: string[]; restricted: boolean }>;
  expect(rows.map((p) => p.id).sort()).toEqual(['eng-agent', 'ops-agent']);
  expect(rows.find((p) => p.id === 'eng-agent')?.groups).toEqual(['eng']);
  expect(rows.find((p) => p.id === 'eng-agent')?.restricted).toBe(false);
});

it('list_participants filters a restricted caller to its contacts', async () => {
  const { context, collective } = await makeContext();
  await collective.add({
    id: 'viewer',
    name: 'Viewer',
    type: 'user',
    tools: {},
    contacts: ['friend'],
  });
  await collective.add({ id: 'friend', name: 'Friend', type: 'user', tools: {} });
  await collective.add({ id: 'stranger', name: 'Stranger', type: 'user', tools: {} });
  const viewer = collective.getOrThrow('viewer');
  const result = await listParticipantsTool.execute({}, {
    ...context,
    participant: viewer,
  } as ToolContext);
  const ids = (result.data as Array<{ id: string }>).map((p) => p.id).sort();
  expect(ids).toEqual(['friend', 'viewer']);
});

it('get_participant hides a non-contact from a restricted caller', async () => {
  const { context, collective } = await makeContext();
  await collective.add({
    id: 'viewer',
    name: 'Viewer',
    type: 'user',
    tools: {},
    contacts: ['friend'],
  });
  await collective.add({ id: 'friend', name: 'Friend', type: 'user', tools: {} });
  await collective.add({ id: 'stranger', name: 'Stranger', type: 'user', tools: {} });
  const viewer = collective.getOrThrow('viewer');
  const restrictedContext = { ...context, participant: viewer } as ToolContext;

  const hidden = await getParticipantTool.execute({ id: 'stranger' }, restrictedContext);
  expect(hidden).toEqual({ status: 'error', error: 'Participant not found: stranger' });

  const visible = await getParticipantTool.execute({ id: 'friend' }, restrictedContext);
  expect(visible.status).toBe('success');
});

it('get_participant allows a retired direct contact but not a retired group member', async () => {
  const { context, collective } = await makeContext();
  await collective.add({
    id: 'viewer',
    name: 'Viewer',
    type: 'user',
    tools: {},
    contacts: ['retired-friend'],
    contactGroups: ['eng'],
  });
  await collective.add({
    id: 'retired-friend',
    name: 'Retired Friend',
    type: 'user',
    tools: {},
    status: 'retired',
  });
  await collective.add({
    id: 'retired-member',
    name: 'Retired Member',
    type: 'user',
    tools: {},
    groups: ['eng'],
    status: 'retired',
  });
  const viewer = collective.getOrThrow('viewer');
  const restrictedContext = { ...context, participant: viewer } as ToolContext;

  const direct = await getParticipantTool.execute({ id: 'retired-friend' }, restrictedContext);
  expect(direct.status).toBe('success');

  const member = await getParticipantTool.execute({ id: 'retired-member' }, restrictedContext);
  expect(member).toEqual({ status: 'error', error: 'Participant not found: retired-member' });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run packages/core/src/tools/management-tools.test.ts -t "list_participants defaults"`
Expected: FAIL — retired participant still returned / unknown args ignored.

- [ ] **Step 3: Implement the filtering**

At the top of `packages/core/src/tools/management-tools.ts`, add:

```ts
import {
  isRestricted,
  parseGroups,
  parseStatusFilter,
  visibleIds,
} from '../collective/directory.js';
```

Replace `listParticipantsTool` with:

```ts
export const listParticipantsTool: Tool = {
  name: 'list_participants',
  description: 'List participants visible to the caller, optionally filtered by status and groups.',
  parameters: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['active', 'retired', 'all'],
        description: "Status filter (default 'active').",
      },
      groups: {
        type: 'array',
        items: { type: 'string' },
        description: 'Only participants tagged with at least one of these groups (OR).',
      },
    },
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    try {
      const raw = (args ?? {}) as { status?: unknown; groups?: unknown };
      const status = parseStatusFilter(raw.status);
      const groupFilter = raw.groups === undefined ? undefined : parseGroups(raw.groups, 'groups');
      const collective = requireCollective(context);
      const visible = visibleIds(collective, context.participant.id);
      const list = collective
        .list()
        .filter((p) => visible.has(p.id))
        .filter((p) => status === 'all' || (p.status ?? 'active') === status)
        .filter(
          (p) =>
            groupFilter === undefined ||
            (p.groups ?? []).some((group) => groupFilter.includes(group)),
        )
        .map((p) => ({
          id: p.id,
          name: p.name,
          type: p.type,
          status: p.status ?? 'active',
          middleware: structuredClone(p.middleware ?? []),
          middlewareRevision: p.middlewareRevision ?? 0,
          groups: [...(p.groups ?? [])],
          restricted: isRestricted(p),
          // Only user participants carry the operator flag; the roster is used by
          // the web UI to gate operator-only controls and last-operator checks.
          ...(p.type === 'user' ? { operator: p.operator === true } : {}),
        }));
      return { status: 'success', data: list };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};
```

Replace the body of `getParticipantTool.execute` with:

```ts
  async execute(args, context): Promise<ToolResult> {
    const { id } = args as { id: string };
    try {
      const collective = requireCollective(context);
      if (!visibleIds(collective, context.participant.id).has(id)) {
        return { status: 'error', error: `Participant not found: ${id}` };
      }
      const participant = collective.get(id);
      if (!participant) {
        return { status: 'error', error: `Participant not found: ${id}` };
      }
      return { status: 'success', data: participant };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run packages/core/src/tools/management-tools.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/tools/management-tools.ts packages/core/src/tools/management-tools.test.ts
git commit -m "feat(core): filter participant directory by contacts"
```

---

### Task 3: Filter `watch_participants`

**Files:**

- Modify: `packages/core/src/tools/watch-participants-tool.ts`
- Test: `packages/core/src/tools/watch-participants-tool.test.ts`

**Interfaces:**

- Consumes: `isRestricted`, `parseGroups`, `parseStatusFilter`, `visibleIds`.
- Produces: `watch_participants` accepts `{ status?: 'active' | 'retired' | 'all'; groups?: string[] }`.

- [ ] **Step 1: Replace the test fixture and add filtering tests**

Replace `packages/core/src/tools/watch-participants-tool.test.ts` with:

```ts
import { watchParticipantsTool } from './watch-participants-tool.js';
import { EventBus } from '../events/EventBus.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import type { ToolContext } from './Tool.js';
import type { BaseParticipant, ParticipantConfig, StreamChunk } from '@legion-collective/types';

function user(id: string, extra: Partial<BaseParticipant> = {}): ParticipantConfig {
  return { id, name: id, type: 'user', tools: {}, status: 'active', ...extra } as ParticipantConfig;
}

function fakeCtx(
  eventBus: EventBus,
  collective: Collective,
  participantId: string,
  signal?: AbortSignal,
): ToolContext {
  return {
    participant: collective.getOrThrow(participantId),
    conversationId: '',
    collective,
    eventBus,
    signal,
  } as unknown as ToolContext;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('watch_participants tool', () => {
  it('yields participant:active and participant:retired chunks', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [user('p'), user('u1'), user('u2')]);
    const controller = new AbortController();
    const gen = watchParticipantsTool.stream({}, fakeCtx(bus, collective, 'p', controller.signal));

    const chunks: StreamChunk[] = [];
    const consumer = (async () => {
      for await (const chunk of gen) chunks.push(chunk);
    })();

    await tick();
    bus.emit('participant:active', { participantId: 'u1' });
    await tick();
    bus.emit('participant:retired', { participantId: 'u2' });
    await tick();
    controller.abort();

    await consumer;

    expect(chunks).toContainEqual({ type: 'participant:active', data: { participantId: 'u1' } });
    expect(chunks).toContainEqual({ type: 'participant:retired', data: { participantId: 'u2' } });
  });

  it('drops events for participants outside a restricted viewer contacts', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [
      user('viewer', { contacts: ['friend'] }),
      user('friend'),
      user('stranger'),
    ]);
    const controller = new AbortController();
    const chunks: StreamChunk[] = [];
    const consumer = (async () => {
      for await (const chunk of watchParticipantsTool.stream(
        {},
        fakeCtx(bus, collective, 'viewer', controller.signal),
      )) {
        chunks.push(chunk);
      }
    })();

    await tick();
    bus.emit('participant:active', { participantId: 'stranger' });
    await tick();
    bus.emit('participant:active', { participantId: 'friend' });
    await tick();
    controller.abort();
    await consumer;

    expect(chunks).toEqual([{ type: 'participant:active', data: { participantId: 'friend' } }]);
  });

  it('emits retirement for a direct contact even with status active', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [
      user('viewer', { contacts: ['friend'] }),
      user('friend'),
    ]);
    const controller = new AbortController();
    const chunks: StreamChunk[] = [];
    const consumer = (async () => {
      for await (const chunk of watchParticipantsTool.stream(
        { status: 'active' },
        fakeCtx(bus, collective, 'viewer', controller.signal),
      )) {
        chunks.push(chunk);
      }
    })();

    await tick();
    bus.emit('participant:retired', { participantId: 'friend' });
    await tick();
    controller.abort();
    await consumer;

    expect(chunks).toEqual([{ type: 'participant:retired', data: { participantId: 'friend' } }]);
  });

  it('applies the group filter to active and retirement events', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [
      user('viewer', { contactGroups: ['eng'] }),
      user('eng-active', { groups: ['eng'] }),
      user('eng-retired', { groups: ['eng'], status: 'retired' }),
      user('ops-active', { groups: ['ops'] }),
    ]);
    const controller = new AbortController();
    const chunks: StreamChunk[] = [];
    const consumer = (async () => {
      for await (const chunk of watchParticipantsTool.stream(
        { groups: ['eng'] },
        fakeCtx(bus, collective, 'viewer', controller.signal),
      )) {
        chunks.push(chunk);
      }
    })();

    await tick();
    bus.emit('participant:active', { participantId: 'ops-active' });
    await tick();
    bus.emit('participant:active', { participantId: 'eng-active' });
    await tick();
    bus.emit('participant:retired', { participantId: 'eng-retired' });
    await tick();
    controller.abort();
    await consumer;

    expect(chunks).toEqual([
      { type: 'participant:active', data: { participantId: 'eng-active' } },
      { type: 'participant:retired', data: { participantId: 'eng-retired' } },
    ]);
  });

  it('terminates cleanly when signal is aborted immediately', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [user('p')]);
    const controller = new AbortController();
    controller.abort();
    const chunks: StreamChunk[] = [];
    for await (const chunk of watchParticipantsTool.stream(
      {},
      fakeCtx(bus, collective, 'p', controller.signal),
    )) {
      chunks.push(chunk);
    }
    expect(chunks).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run packages/core/src/tools/watch-participants-tool.test.ts`
Expected: FAIL — events for strangers still emitted.

- [ ] **Step 3: Implement filtering in `watch-participants-tool.ts`**

```ts
import type { StreamChunk } from '@legion-collective/types';
import { AsyncQueue } from '../streaming/AsyncQueue.js';
import type { StreamingTool, ToolContext } from './Tool.js';
import {
  isRestricted,
  parseGroups,
  parseStatusFilter,
  visibleIds,
} from '../collective/directory.js';

export const watchParticipantsTool: StreamingTool = {
  name: 'watch_participants',
  description:
    'Stream real-time participant:active and participant:retired events for visible participants.',
  parameters: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['active', 'retired', 'all'],
        description: "Status filter for active events (default 'active').",
      },
      groups: {
        type: 'array',
        items: { type: 'string' },
        description: 'Only participants tagged with at least one of these groups (OR).',
      },
    },
    required: [],
  },
  async *stream(args: unknown, context: ToolContext): AsyncGenerator<StreamChunk, void> {
    const raw = (args ?? {}) as { status?: unknown; groups?: unknown };
    const status = parseStatusFilter(raw.status);
    const groupFilter = raw.groups === undefined ? undefined : parseGroups(raw.groups, 'groups');
    const collective = context.collective;
    const viewerId = context.participant.id;

    const matchesGroups = (participantId: string): boolean => {
      if (groupFilter === undefined) return true;
      const participant = collective.get(participantId);
      return (
        participant !== undefined &&
        (participant.groups ?? []).some((group) => groupFilter.includes(group))
      );
    };

    const visibleNow = (participantId: string): boolean =>
      visibleIds(collective, viewerId).has(participantId);

    const wasVisible = (participantId: string): boolean => {
      const viewer = collective.get(viewerId);
      if (!viewer) return participantId === viewerId;
      if (!isRestricted(viewer)) return true;
      if (participantId === viewerId) return true;
      if ((viewer.contacts ?? []).includes(participantId)) return true;
      const participant = collective.get(participantId);
      return (
        participant !== undefined &&
        (viewer.contactGroups ?? []).some((group) => (participant.groups ?? []).includes(group))
      );
    };

    const queue = new AsyncQueue<StreamChunk>();
    const unsubs = [
      context.eventBus.on('participant:active', (data) => {
        const id = data.participantId;
        if (status === 'retired') return;
        if (!visibleNow(id) || !matchesGroups(id)) return;
        queue.push({ type: 'participant:active', data });
      }),
      context.eventBus.on('participant:retired', (data) => {
        const id = data.participantId;
        if (!wasVisible(id) || !matchesGroups(id)) return;
        queue.push({ type: 'participant:retired', data });
      }),
    ];
    try {
      while (true) {
        const chunk = await queue.next(context.signal);
        if (chunk === null) break; // signal aborted
        yield chunk;
      }
    } finally {
      for (const unsub of unsubs) unsub();
    }
  },
};
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run packages/core/src/tools/watch-participants-tool.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/tools/watch-participants-tool.ts packages/core/src/tools/watch-participants-tool.test.ts
git commit -m "feat(core): filter participant watch by contacts"
```

---

### Task 4: Enforce contacts in `communicate`

**Files:**

- Modify: `packages/core/src/tools/communicate-tool.ts`
- Test: `packages/core/src/tools/communicate-tool.test.ts`

**Interfaces:**

- Consumes: `canCommunicate` from `../collective/directory.js`.
- Produces: `communicate` rejects non-contacts for both `to` and `replyTo` with `Participant not found: <id>`.

- [ ] **Step 1: Extend the test setup and add denial tests**

In `packages/core/src/tools/communicate-tool.test.ts`, change the `setup` signature and add `agent-c`:

```ts
async function setup(
  dir: string,
  agentA: Record<string, unknown> = {},
  agentB: Record<string, unknown> = {},
) {
  const storage = new FileStorage(dir);
  await storage.writeJson('collective/participants/agent-a.json', {
    id: 'agent-a',
    name: 'A',
    type: 'mock',
    tools: { communicate: 'auto' },
    responses: [],
    status: 'active',
    ...agentA,
  });
  await storage.writeJson('collective/participants/agent-b.json', {
    id: 'agent-b',
    name: 'B',
    type: 'mock',
    tools: {},
    responses: ['B replies'],
    status: 'active',
    ...agentB,
  });
  await storage.writeJson('collective/participants/agent-c.json', {
    id: 'agent-c',
    name: 'C',
    type: 'mock',
    tools: {},
    responses: ['C replies'],
    status: 'active',
  });
  // ...rest of the existing setup body unchanged
}
```

Then append these tests inside `describe('communicate tool')`:

```ts
it('allows an open sender to reach any participant', async () => {
  const { context } = await setup(dir);
  const registry = new ToolRegistry();
  registry.register(communicateTool);
  const result = await registry.execute('communicate', { to: 'agent-c', message: 'hi C' }, context);
  expect(result.status).toBe('success');
  expect((result.data as { response: string }).response).toBe('C replies');
});

it('denies a target outside the sender contact list', async () => {
  const { context } = await setup(dir, { contacts: ['agent-b'] });
  const registry = new ToolRegistry();
  registry.register(communicateTool);
  const result = await registry.execute('communicate', { to: 'agent-c', message: 'hi C' }, context);
  expect(result).toEqual({ status: 'error', error: 'Participant not found: agent-c' });
});

it('denies a replyTo outside the sender contact list', async () => {
  const { context } = await setup(dir, { contacts: ['agent-b'] });
  const registry = new ToolRegistry();
  registry.register(communicateTool);
  const result = await registry.execute(
    'communicate',
    { to: 'agent-b', message: 'hi', replyTo: 'agent-c' },
    context,
  );
  expect(result).toEqual({ status: 'error', error: 'Participant not found: agent-c' });
});

it('denies a retired direct contact', async () => {
  const { context } = await setup(dir, { contacts: ['agent-b'] }, { status: 'retired' });
  const registry = new ToolRegistry();
  registry.register(communicateTool);
  const result = await registry.execute('communicate', { to: 'agent-b', message: 'hi' }, context);
  expect(result).toEqual({ status: 'error', error: 'Participant not found: agent-b' });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run packages/core/src/tools/communicate-tool.test.ts -t "denies a target"`
Expected: FAIL — message is delivered.

- [ ] **Step 3: Add the pre-send check**

At the top of `communicate-tool.ts`:

```ts
import { canCommunicate } from '../collective/directory.js';
```

Inside `stream`, after the `parseModel` check and before the `messageRouter` check, add:

```ts
if (context.collective) {
  const senderId = context.participant.id;
  if (!canCommunicate(context.collective, senderId, to)) {
    return { status: 'error', error: `Participant not found: ${to}` };
  }
  if (replyTo !== undefined && !canCommunicate(context.collective, senderId, replyTo)) {
    return { status: 'error', error: `Participant not found: ${replyTo}` };
  }
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run packages/core/src/tools/communicate-tool.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/tools/communicate-tool.ts packages/core/src/tools/communicate-tool.test.ts
git commit -m "feat(core): enforce participant contacts in communicate"
```

---

### Task 5: Management getters and setters for groups and contacts

**Files:**

- Modify: `packages/core/src/tools/management-tools.ts`
- Test: `packages/core/src/tools/management-tools.test.ts`

**Interfaces:**

- Consumes: `isRestricted`, `parseContacts`, `parseGroups`, `validateContactIds`, `visibleIds`.
- Produces:
  - `get_participant_groups` → `{ participantId, groups: string[] }`
  - `set_participant_groups` → `{ participantId, groups: string[] }`
  - `get_participant_contacts` → `{ participantId, restricted: boolean, contacts: string[], contactGroups: string[] }`
  - `set_participant_contacts` → same shape; omitted field keeps, `null` clears, array replaces.

- [ ] **Step 1: Add the failing tests**

Add these imports to `packages/core/src/tools/management-tools.test.ts`:

```ts
  getParticipantGroupsTool,
  setParticipantGroupsTool,
  getParticipantContactsTool,
  setParticipantContactsTool,
```

Then append:

```ts
describe('participant directory management tools', () => {
  it('sets and gets group tags with full replacement', async () => {
    const { context, collective } = await makeContext();
    await collective.add({ id: 'alice', name: 'Alice', type: 'user', tools: {} });

    const set = await setParticipantGroupsTool.execute(
      { participantId: 'alice', groups: [' eng ', 'eng', 'ops'] },
      context,
    );
    expect(set).toEqual({
      status: 'success',
      data: { participantId: 'alice', groups: ['eng', 'ops'] },
    });
    expect(collective.get('alice')?.groups).toEqual(['eng', 'ops']);

    const got = await getParticipantGroupsTool.execute({ participantId: 'alice' }, context);
    expect(got).toEqual({
      status: 'success',
      data: { participantId: 'alice', groups: ['eng', 'ops'] },
    });
  });

  it('sets contacts and clears them back to open', async () => {
    const { context, collective } = await makeContext();
    await collective.add({ id: 'alice', name: 'Alice', type: 'user', tools: {} });

    const set = await setParticipantContactsTool.execute(
      { participantId: 'alice', contacts: ['operator'], contactGroups: ['eng'] },
      context,
    );
    expect(set.status).toBe('success');
    expect(collective.get('alice')?.contacts).toEqual(['operator']);
    expect(collective.get('alice')?.contactGroups).toEqual(['eng']);

    const cleared = await setParticipantContactsTool.execute(
      { participantId: 'alice', contacts: null, contactGroups: null },
      context,
    );
    expect(cleared.status).toBe('success');
    expect(collective.get('alice')?.contacts).toBeUndefined();
    expect(collective.get('alice')?.contactGroups).toBeUndefined();

    const got = await getParticipantContactsTool.execute({ participantId: 'alice' }, context);
    expect(got).toEqual({
      status: 'success',
      data: { participantId: 'alice', restricted: false, contacts: [], contactGroups: [] },
    });
  });

  it('omitting a field keeps the existing value', async () => {
    const { context, collective } = await makeContext();
    await collective.add({
      id: 'alice',
      name: 'Alice',
      type: 'user',
      tools: {},
      contacts: ['operator'],
    });
    await setParticipantContactsTool.execute(
      { participantId: 'alice', contactGroups: ['eng'] },
      context,
    );
    expect(collective.get('alice')?.contacts).toEqual(['operator']);
    expect(collective.get('alice')?.contactGroups).toEqual(['eng']);
  });

  it('rejects an unknown contact id', async () => {
    const { context, collective } = await makeContext();
    await collective.add({ id: 'alice', name: 'Alice', type: 'user', tools: {} });
    const result = await setParticipantContactsTool.execute(
      { participantId: 'alice', contacts: ['nobody'] },
      context,
    );
    expect(result.status).toBe('error');
    expect(result.error).toContain('Unknown participant id in contacts: nobody');
    expect(collective.get('alice')?.contacts).toBeUndefined();
  });

  it('hides a target outside the caller contacts', async () => {
    const { context, collective } = await makeContext();
    await collective.add({
      id: 'viewer',
      name: 'Viewer',
      type: 'user',
      tools: {},
      contacts: ['friend'],
    });
    await collective.add({ id: 'friend', name: 'Friend', type: 'user', tools: {} });
    await collective.add({ id: 'stranger', name: 'Stranger', type: 'user', tools: {} });
    const viewer = collective.getOrThrow('viewer');
    const restrictedContext = { ...context, participant: viewer } as ToolContext;

    const result = await setParticipantGroupsTool.execute(
      { participantId: 'stranger', groups: ['eng'] },
      restrictedContext,
    );
    expect(result).toEqual({ status: 'error', error: 'Participant not found: stranger' });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run packages/core/src/tools/management-tools.test.ts -t "sets and gets group tags"`
Expected: FAIL — tools not exported.

- [ ] **Step 3: Add the helper and the four tools**

After the `requireCollective` helper in `management-tools.ts`, add:

```ts
function requireVisibleParticipant(context: ToolContext, participantId: string): ParticipantConfig {
  const collective = requireCollective(context);
  if (!visibleIds(collective, context.participant.id).has(participantId)) {
    throw new Error(`Participant not found: ${participantId}`);
  }
  return collective.getOrThrow(participantId);
}
```

Add `ParticipantConfig` to the existing type import from `@legion-collective/types`.

Add these tools after `getParticipantTool`:

```ts
export const getParticipantGroupsTool: Tool = {
  name: 'get_participant_groups',
  description: "Get a participant's group tags.",
  parameters: {
    type: 'object',
    properties: { participantId: { type: 'string' } },
    required: ['participantId'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const { participantId } = args as { participantId: string };
    try {
      const participant = requireVisibleParticipant(context, participantId);
      return {
        status: 'success',
        data: { participantId, groups: [...(participant.groups ?? [])] },
      };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const setParticipantGroupsTool: Tool = {
  name: 'set_participant_groups',
  description: "Replace a participant's group tags.",
  parameters: {
    type: 'object',
    properties: {
      participantId: { type: 'string' },
      groups: { type: 'array', items: { type: 'string' } },
    },
    required: ['participantId', 'groups'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const { participantId, groups } = args as { participantId: string; groups: unknown };
    try {
      requireVisibleParticipant(context, participantId);
      const normalized = parseGroups(groups);
      await requireCollective(context).update(participantId, { groups: normalized });
      return { status: 'success', data: { participantId, groups: normalized } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const getParticipantContactsTool: Tool = {
  name: 'get_participant_contacts',
  description: "Get a participant's outbound contacts and contact groups.",
  parameters: {
    type: 'object',
    properties: { participantId: { type: 'string' } },
    required: ['participantId'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const { participantId } = args as { participantId: string };
    try {
      const participant = requireVisibleParticipant(context, participantId);
      return {
        status: 'success',
        data: {
          participantId,
          restricted: isRestricted(participant),
          contacts: [...(participant.contacts ?? [])],
          contactGroups: [...(participant.contactGroups ?? [])],
        },
      };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const setParticipantContactsTool: Tool = {
  name: 'set_participant_contacts',
  description:
    "Replace a participant's outbound contacts. Omit a field to keep it, pass null to clear it, " +
    'or pass an array to replace it. Clearing both makes the participant open.',
  parameters: {
    type: 'object',
    properties: {
      participantId: { type: 'string' },
      contacts: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description: 'Participant IDs this participant may reach; null clears.',
      },
      contactGroups: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description: 'Group names this participant may reach; null clears.',
      },
    },
    required: ['participantId'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const raw = args as Record<string, unknown>;
    const participantId = raw.participantId;
    if (typeof participantId !== 'string') {
      return { status: 'error', error: 'participantId must be a string' };
    }
    try {
      requireVisibleParticipant(context, participantId);
      const collective = requireCollective(context);
      const patch: Partial<ParticipantConfig> = {};
      if (Object.hasOwn(raw, 'contacts')) {
        patch.contacts =
          raw.contacts === null ? undefined : parseContacts(raw.contacts, 'contacts');
      }
      if (Object.hasOwn(raw, 'contactGroups')) {
        patch.contactGroups =
          raw.contactGroups === null ? undefined : parseGroups(raw.contactGroups, 'contactGroups');
      }
      if (patch.contacts !== undefined) validateContactIds(collective, patch.contacts);
      await collective.update(participantId, patch);
      const updated = collective.getOrThrow(participantId);
      return {
        status: 'success',
        data: {
          participantId,
          restricted: isRestricted(updated),
          contacts: [...(updated.contacts ?? [])],
          contactGroups: [...(updated.contactGroups ?? [])],
        },
      };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};
```

Add the four tools to the `managementTools` array:

```ts
  getParticipantGroupsTool,
  setParticipantGroupsTool,
  getParticipantContactsTool,
  setParticipantContactsTool,
```

Also import `parseContacts` and `validateContactIds` from `../collective/directory.js` (extend the Task 2 import).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run packages/core/src/tools/management-tools.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/tools/management-tools.ts packages/core/src/tools/management-tools.test.ts
git commit -m "feat(core): add participant contacts and groups management tools"
```

---

### Task 6: Accept directory fields on create/modify tools

**Files:**

- Modify: `packages/core/src/tools/management-tools.ts` (`createAgentTool`, `modifyAgentTool`)
- Modify: `packages/core/src/tools/user-tools.ts` (`createUserTool`, `modifyUserTool`)
- Test: `packages/core/src/tools/management-tools.test.ts`, `packages/core/src/tools/user-tools.test.ts`

**Interfaces:**

- Consumes: `parseContacts`, `parseGroups`, `validateContactIds`.
- Produces: create/modify tools accept `groups`, `contacts`, `contactGroups`. Omitted keeps (modify), `null` clears (modify), array replaces.

- [ ] **Step 1: Add failing tests**

In `management-tools.test.ts`:

```ts
it('create_agent accepts groups, contacts, and contactGroups', async () => {
  const { context, collective } = await makeContext();
  const result = await createAgentTool.execute(
    {
      id: 'agent-dir',
      name: 'Dir',
      systemPrompt: '',
      model: { model: 'm' },
      tools: {},
      groups: ['eng'],
      contacts: ['agent-dir'],
      contactGroups: ['ops'],
    },
    context,
  );
  expect(result.status).toBe('success');
  expect(collective.get('agent-dir')?.groups).toEqual(['eng']);
  expect(collective.get('agent-dir')?.contacts).toEqual(['agent-dir']);
  expect(collective.get('agent-dir')?.contactGroups).toEqual(['ops']);
});

it('create_agent rejects an unknown contact id', async () => {
  const { context, collective } = await makeContext();
  const result = await createAgentTool.execute(
    {
      id: 'agent-bad',
      name: 'Bad',
      systemPrompt: '',
      model: { model: 'm' },
      tools: {},
      contacts: ['nobody'],
    },
    context,
  );
  expect(result.status).toBe('error');
  expect(result.error).toContain('Unknown participant id in contacts: nobody');
  expect(collective.get('agent-bad')).toBeUndefined();
});

it('modify_agent clears directory fields with null and keeps omitted ones', async () => {
  const { context, collective } = await makeContext();
  await collective.add({
    id: 'agent-dir',
    name: 'Dir',
    type: 'agent',
    tools: {},
    systemPrompt: '',
    model: { model: 'm' },
    maxIterations: 20,
    groups: ['eng'],
    contacts: ['operator'],
    contactGroups: ['ops'],
  });
  const result = await modifyAgentTool.execute(
    { id: 'agent-dir', contacts: null, groups: ['ops'] },
    context,
  );
  expect(result.status).toBe('success');
  expect(collective.get('agent-dir')?.groups).toEqual(['ops']);
  expect(collective.get('agent-dir')?.contacts).toBeUndefined();
  expect(collective.get('agent-dir')?.contactGroups).toEqual(['ops']);
});
```

In `user-tools.test.ts`:

```ts
it('create_user accepts directory fields', async () => {
  const { context, collective } = await makeContext();
  const result = await createUserTool.execute(
    {
      id: 'dir-user',
      name: 'Dir User',
      groups: ['eng'],
      contacts: ['dir-user'],
      contactGroups: ['ops'],
    },
    context,
  );
  expect(result.status).toBe('success');
  expect(collective.get('dir-user')?.groups).toEqual(['eng']);
  expect(collective.get('dir-user')?.contacts).toEqual(['dir-user']);
  expect(collective.get('dir-user')?.contactGroups).toEqual(['ops']);
});

it('modify_user clears directory fields with null', async () => {
  const { context, collective } = await makeContext();
  await collective.add({
    id: 'dir-user',
    name: 'Dir User',
    type: 'user',
    tools: {},
    groups: ['eng'],
    contacts: ['operator'],
    contactGroups: ['ops'],
  });
  const result = await modifyUserTool.execute(
    { id: 'dir-user', contacts: null, contactGroups: null },
    context,
  );
  expect(result.status).toBe('success');
  expect(collective.get('dir-user')?.contacts).toBeUndefined();
  expect(collective.get('dir-user')?.contactGroups).toBeUndefined();
  expect(collective.get('dir-user')?.groups).toEqual(['eng']);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run packages/core/src/tools/management-tools.test.ts -t "create_agent accepts groups"` and `npx vitest run packages/core/src/tools/user-tools.test.ts -t "create_user accepts directory"`
Expected: FAIL — fields ignored.

- [ ] **Step 3: Extend `create_agent`**

Add `groups`, `contacts`, `contactGroups` to the `parameters.properties` as arrays of strings. In `execute`, after `const collective = requireCollective(context);` and before building `config`:

```ts
const raw = args as Record<string, unknown>;
const groups =
  raw.groups === undefined || raw.groups === null ? undefined : parseGroups(raw.groups);
const contacts =
  raw.contacts === undefined || raw.contacts === null ? undefined : parseContacts(raw.contacts);
const contactGroups =
  raw.contactGroups === undefined || raw.contactGroups === null
    ? undefined
    : parseGroups(raw.contactGroups, 'contactGroups');
if (contacts !== undefined) validateContactIds(collective, contacts, [id]);
```

Then add to the `config` object:

```ts
        ...(groups === undefined ? {} : { groups }),
        ...(contacts === undefined ? {} : { contacts }),
        ...(contactGroups === undefined ? {} : { contactGroups }),
```

- [ ] **Step 4: Extend `modify_agent`**

Add the same properties to `parameters.properties`. In `execute`, after `const existing = ...` and before `const patch`:

```ts
const raw = args as Record<string, unknown>;
```

After the `patch` object is created, add:

```ts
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
```

- [ ] **Step 5: Extend `create_user` and `modify_user`**

Import the helpers in `user-tools.ts`:

```ts
import { parseContacts, parseGroups, validateContactIds } from '../collective/directory.js';
```

Add the same three properties to both tools' `parameters.properties`. In `createUserTool.execute`, after `try {` and before `const config`:

```ts
const raw = args as Record<string, unknown>;
const collective = requireCollective(context);
const groups =
  raw.groups === undefined || raw.groups === null ? undefined : parseGroups(raw.groups);
const contacts =
  raw.contacts === undefined || raw.contacts === null ? undefined : parseContacts(raw.contacts);
const contactGroups =
  raw.contactGroups === undefined || raw.contactGroups === null
    ? undefined
    : parseGroups(raw.contactGroups, 'contactGroups');
if (contacts !== undefined) validateContactIds(collective, contacts, [id]);
```

Add to the `UserConfig`:

```ts
        ...(groups === undefined ? {} : { groups }),
        ...(contacts === undefined ? {} : { contacts }),
        ...(contactGroups === undefined ? {} : { contactGroups }),
```

Remove the later duplicate `const collective = requireCollective(context);` if present (the existing code calls `requireCollective(context).add(config)` directly; change it to `collective.add(config)`).

In `modifyUserTool.execute`, after `const existing = ...` and `if (existing.type !== 'user') ...`, add:

```ts
const raw = args as Record<string, unknown>;
```

After the `patch` is created and before `await collective.update`:

```ts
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
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run packages/core/src/tools/management-tools.test.ts packages/core/src/tools/user-tools.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/tools/management-tools.ts packages/core/src/tools/user-tools.ts packages/core/src/tools/management-tools.test.ts packages/core/src/tools/user-tools.test.ts
git commit -m "feat(core): accept directory fields on participant create/modify"
```

---

### Task 7: Web roster filters, badges, and composable arguments

**Files:**

- Modify: `packages/web/src/composables/useParticipants.ts`
- Modify: `packages/web/src/composables/useParticipants.test.ts`
- Modify: `packages/web/src/views/ParticipantsList.vue`
- Modify: `packages/web/src/views/ParticipantsList.test.ts`
- Modify: `packages/web/src/views/ParticipantsView.vue`
- Test: `packages/web/src/views/ParticipantsView.test.ts`

**Interfaces:**

- Consumes: `list_participants` `status`/`groups` args.
- Produces:
  - `useParticipants().load(filters?: { status?: 'active' | 'retired' | 'all'; groups?: string[] })`
  - `ParticipantsList` shows `groups` and `restricted` badges.
  - `ParticipantsView` has status and group filters that reload the roster.

- [ ] **Step 1: Add the failing composable test**

Append to `packages/web/src/composables/useParticipants.test.ts`:

```ts
it('passes status and group filters to list_participants', async () => {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ result: { status: 'success', data: PARTICIPANTS } }), {
      status: 200,
    }),
  );
  vi.stubGlobal('fetch', fetchMock);
  await useParticipants().load({ status: 'all', groups: ['eng'] });
  const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
  expect(body.args).toEqual({ status: 'all', groups: ['eng'] });
});
```

- [ ] **Step 2: Implement the composable filter arguments**

In `useParticipants.ts`:

```ts
export interface ParticipantFilters {
  status?: 'active' | 'retired' | 'all';
  groups?: string[];
}
```

Change `load`:

```ts
async function load(filters: ParticipantFilters = {}): Promise<void> {
  const requestGeneration = generation;
  loading.value = true;
  try {
    const { execute } = useLegionApi();
    const args: Record<string, unknown> = {};
    if (filters.status !== undefined) args.status = filters.status;
    if (filters.groups !== undefined && filters.groups.length > 0) args.groups = filters.groups;
    const result = await execute<BaseParticipant[]>('list_participants', args);
    if (requestGeneration !== generation) return; // reset while in flight — stale identity
    participants.value = result;
  } finally {
    if (requestGeneration === generation) loading.value = false;
  }
}
```

- [ ] **Step 3: Add list badge tests**

Append to `ParticipantsList.test.ts`:

```ts
it('shows group tags and a restricted badge', () => {
  useParticipants().__setParticipantsForTests([
    {
      id: 'agent-a',
      name: 'Agent A',
      type: 'agent',
      status: 'active',
      tools: {},
      groups: ['eng', 'ops'],
      restricted: true,
      model: { model: 'gpt-4o' },
      systemPrompt: 'x',
      maxIterations: 20,
    },
  ] as never);
  const wrapper = mount(ParticipantsList);
  expect(wrapper.find('[data-test="restricted-badge"]').exists()).toBe(true);
  expect(wrapper.findAll('[data-test="group-badge"]').map((n) => n.text())).toEqual(['eng', 'ops']);
});
```

- [ ] **Step 4: Render badges in `ParticipantsList.vue`**

Add helpers in the script:

```ts
function groupsOf(p: BaseParticipant): string[] {
  return (p as BaseParticipant & { groups?: string[] }).groups ?? [];
}

function isRestricted(p: BaseParticipant): boolean {
  return (p as BaseParticipant & { restricted?: boolean }).restricted === true;
}
```

Import `BaseParticipant` from `@legion-collective/types`. In the row, after the type badge:

```html
<span
  v-if="isRestricted(p)"
  data-test="restricted-badge"
  class="rounded bg-warn-soft px-1.5 py-0.5 text-[10px] text-warn"
>
  restricted
</span>
<span
  v-for="group in groupsOf(p)"
  :key="group"
  data-test="group-badge"
  class="rounded bg-surface px-1.5 py-0.5 text-[10px] text-muted"
>
  {{ group }}
</span>
```

- [ ] **Step 5: Add the view filter controls**

In `ParticipantsView.vue` script, after `const loadAttempted = ref(false);`:

```ts
const statusFilter = ref<'active' | 'retired' | 'all'>('active');
const groupFilterText = ref('');
const groupFilters = computed(() =>
  groupFilterText.value
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
);
```

Change `requestLoad`:

```ts
function requestLoad(): void {
  loadAttempted.value = true;
  void load({ status: statusFilter.value, groups: groupFilters.value }).catch(() => {});
}
```

Add after the existing `watch(toolAccess.access, ...)`:

```ts
watch([statusFilter, groupFilters], () => {
  if (loadAttempted.value) requestLoad();
});
```

In the template, replace the `v-else` `<ParticipantsList ... />` with:

```html
<div v-else class="flex min-h-0 flex-1 flex-col">
  <div class="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2 text-xs">
    <label class="flex items-center gap-1">
      Status
      <select
        v-model="statusFilter"
        data-test="participant-status-filter"
        class="rounded border border-line bg-surface px-1 py-0.5"
      >
        <option value="active">Active</option>
        <option value="retired">Retired</option>
        <option value="all">All</option>
      </select>
    </label>
    <input
      v-model="groupFilterText"
      data-test="participant-group-filter"
      placeholder="Groups (comma-separated)"
      class="rounded border border-line bg-surface px-2 py-0.5"
    />
  </div>
  <ParticipantsList class="min-h-0 flex-1" @select="select" />
</div>
```

- [ ] **Step 6: Run web tests**

Run: `npm run test --workspace=packages/web -- useParticipants ParticipantsList ParticipantsView`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/web/src/composables/useParticipants.ts packages/web/src/composables/useParticipants.test.ts packages/web/src/views/ParticipantsList.vue packages/web/src/views/ParticipantsList.test.ts packages/web/src/views/ParticipantsView.vue packages/web/src/views/ParticipantsView.test.ts
git commit -m "feat(web): add participant directory filters and badges"
```

---

### Task 8: Shared directory editor component

**Files:**

- Create: `packages/web/src/components/participants/ParticipantDirectoryFields.vue`
- Test: `packages/web/src/components/participants/ParticipantDirectoryFields.test.ts`

**Interfaces:**

- Produces:
  - Props: `groups: string[]`, `contacts: string[]`, `contactGroups: string[]`, `restricted: boolean`, `roster: BaseParticipant[]`
  - Emits: `update:groups`, `update:contacts`, `update:contactGroups`, `update:restricted`

- [ ] **Step 1: Write the failing component test**

```ts
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ParticipantDirectoryFields from './ParticipantDirectoryFields.vue';

const ROSTER = [
  { id: 'alice', name: 'Alice', type: 'user', tools: {} },
  { id: 'bob', name: 'Bob', type: 'user', tools: {} },
] as never;

function mountFields(overrides: Record<string, unknown> = {}) {
  return mount(ParticipantDirectoryFields, {
    props: {
      groups: [],
      contacts: [],
      contactGroups: [],
      restricted: false,
      roster: ROSTER,
      ...overrides,
    },
  });
}

describe('ParticipantDirectoryFields', () => {
  it('shows contacts only when restricted', async () => {
    const wrapper = mountFields();
    expect(wrapper.find('[data-test="contact-id-input"]').exists()).toBe(false);
    await wrapper.find('[data-test="restrict-toggle"]').setValue(true);
    expect(wrapper.emitted('update:restricted')?.[0]).toEqual([true]);
    const restricted = mountFields({ restricted: true });
    expect(restricted.find('[data-test="contact-id-input"]').exists()).toBe(true);
  });

  it('toggles roster contacts', async () => {
    const wrapper = mountFields({ restricted: true });
    const checkbox = wrapper.find('[data-test="contact-alice"]');
    await checkbox.setValue(true);
    expect(wrapper.emitted('update:contacts')?.[0]).toEqual([['alice']]);
  });

  it('adds a free-text participant id', async () => {
    const wrapper = mountFields({ restricted: true });
    await wrapper.find('[data-test="contact-id-input"]').setValue('outside');
    await wrapper.find('[data-test="add-contact"]').trigger('click');
    expect(wrapper.emitted('update:contacts')?.[0]).toEqual([['outside']]);
  });

  it('emits comma-separated groups and contact groups', async () => {
    const wrapper = mountFields();
    await wrapper.find('[data-test="groups-input"]').setValue('eng, ops, eng');
    expect(wrapper.emitted('update:groups')?.[0]).toEqual([['eng', 'ops']]);
    const restricted = mountFields({ restricted: true });
    await restricted.find('[data-test="contact-groups-input"]').setValue('eng');
    expect(restricted.emitted('update:contactGroups')?.[0]).toEqual([['eng']]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm run test --workspace=packages/web -- ParticipantDirectoryFields`
Expected: FAIL — component missing.

- [ ] **Step 3: Create the component**

```vue
<script setup lang="ts">
import { computed, ref } from 'vue';
import type { BaseParticipant } from '@legion-collective/types';

const props = defineProps<{
  groups: string[];
  contacts: string[];
  contactGroups: string[];
  restricted: boolean;
  roster: BaseParticipant[];
}>();

const emit = defineEmits<{
  'update:groups': [value: string[]];
  'update:contacts': [value: string[]];
  'update:contactGroups': [value: string[]];
  'update:restricted': [value: boolean];
}>();

function splitList(value: string): string[] {
  const seen = new Set<string>();
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (trimmed) seen.add(trimmed);
  }
  return [...seen];
}

const groupsText = computed({
  get: () => props.groups.join(', '),
  set: (value: string) => emit('update:groups', splitList(value)),
});

const contactGroupsText = computed({
  get: () => props.contactGroups.join(', '),
  set: (value: string) => emit('update:contactGroups', splitList(value)),
});

const rosterIds = computed(() => new Set(props.roster.map((p) => p.id)));
const manualContact = ref('');

function onRestrictChange(event: Event): void {
  emit('update:restricted', (event.target as HTMLInputElement).checked);
}

function onContactChange(id: string, event: Event): void {
  const next = new Set(props.contacts);
  if ((event.target as HTMLInputElement).checked) next.add(id);
  else next.delete(id);
  emit('update:contacts', [...next]);
}

function addManualContact(): void {
  const id = manualContact.value.trim();
  if (!id) return;
  emit('update:contacts', [...new Set([...props.contacts, id])]);
  manualContact.value = '';
}

function removeContact(id: string): void {
  emit(
    'update:contacts',
    props.contacts.filter((contact) => contact !== id),
  );
}

const manualContacts = computed(() => props.contacts.filter((id) => !rosterIds.value.has(id)));
</script>

<template>
  <div class="flex flex-col gap-2 rounded-md border border-line p-2">
    <label class="flex items-center gap-2 text-xs">
      <input
        type="checkbox"
        data-test="restrict-toggle"
        :checked="restricted"
        @change="onRestrictChange"
      />
      Restrict outbound contacts
    </label>
    <label class="flex flex-col gap-1">
      <span class="text-xs text-faint">Groups (comma-separated)</span>
      <input
        v-model="groupsText"
        data-test="groups-input"
        class="rounded border border-line bg-surface px-2 py-1"
      />
    </label>
    <template v-if="restricted">
      <div class="flex flex-col gap-1">
        <span class="text-xs text-faint">Contacts</span>
        <label v-for="p in roster" :key="p.id" class="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            :data-test="`contact-${p.id}`"
            :checked="contacts.includes(p.id)"
            @change="onContactChange(p.id, $event)"
          />
          {{ p.name }} <span class="text-faint">({{ p.id }})</span>
        </label>
        <div class="flex gap-1">
          <input
            v-model="manualContact"
            data-test="contact-id-input"
            placeholder="Participant id"
            class="min-w-0 flex-1 rounded border border-line bg-surface px-2 py-1"
          />
          <button
            type="button"
            data-test="add-contact"
            class="rounded border border-line px-2 py-1 text-xs"
            @click="addManualContact"
          >
            Add
          </button>
        </div>
        <div v-if="manualContacts.length" class="flex flex-wrap gap-1">
          <button
            v-for="id in manualContacts"
            :key="id"
            type="button"
            data-test="manual-contact"
            class="rounded bg-surface px-1.5 py-0.5 text-[10px] text-muted"
            @click="removeContact(id)"
          >
            {{ id }} ×
          </button>
        </div>
      </div>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Contact groups (comma-separated)</span>
        <input
          v-model="contactGroupsText"
          data-test="contact-groups-input"
          class="rounded border border-line bg-surface px-2 py-1"
        />
      </label>
    </template>
  </div>
</template>
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm run test --workspace=packages/web -- ParticipantDirectoryFields`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/components/participants/ParticipantDirectoryFields.vue packages/web/src/components/participants/ParticipantDirectoryFields.test.ts
git commit -m "feat(web): add participant directory fields editor"
```

---

### Task 9: Integrate directory fields into `AgentEditor`

**Files:**

- Modify: `packages/web/src/views/AgentEditor.vue`
- Test: `packages/web/src/views/AgentEditor.test.ts`

**Interfaces:**

- Consumes: `ParticipantDirectoryFields`, `useParticipants`.
- Produces: `create_agent` / `modify_agent` calls include `groups` and either `contacts`/`contactGroups` arrays or `null` to clear.

- [ ] **Step 1: Add the failing test**

In `AgentEditor.test.ts`, add:

```ts
it('loads and saves participant directory fields', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.tool === 'get_participant')
        return toolResponse('get_participant', {
          ...AGENT,
          groups: ['eng'],
          contacts: ['operator'],
          contactGroups: ['ops'],
        });
      if (body.tool === 'list_tools')
        return toolResponse('list_tools', {
          tools: ['communicate'],
          callerPolicy: {},
          parameters: {},
        });
      if (body.tool === 'list_models')
        return toolResponse('list_models', [
          { provider: 'openai', model: { id: 'gpt-4o', name: 'GPT-4o' } },
        ]);
      if (body.tool === 'list_middleware')
        return toolResponse('list_middleware', { definitions: [] });
      if (body.tool === 'modify_agent') return toolResponse('modify_agent', { id: 'agent-a' });
      return toolResponse(body.tool, {});
    }),
  );
  mockCan(() => 'auto');
  useParticipants().__setParticipantsForTests([
    { id: 'agent-a', name: 'Agent A', type: 'agent', tools: {} },
  ] as never);
  const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
  await flushPromises();

  expect((wrapper.find('[data-test="groups-input"]').element as HTMLInputElement).value).toBe(
    'eng',
  );
  expect(
    (wrapper.find('[data-test="contact-groups-input"]').element as HTMLInputElement).value,
  ).toBe('ops');

  await wrapper.find('[data-test="agent-save"]').trigger('click');
  await flushPromises();
  const call = (vi.mocked(fetch).mock.calls as Array<[string, RequestInit]>).find(
    ([, init]) => JSON.parse(String(init.body)).tool === 'modify_agent',
  );
  const args = JSON.parse(String(call?.[1].body)).args;
  expect(args.groups).toEqual(['eng']);
  expect(args.contacts).toEqual(['operator']);
  expect(args.contactGroups).toEqual(['ops']);
});

it('clears directory fields to open when the restriction toggle is off', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.tool === 'get_participant')
        return toolResponse('get_participant', {
          ...AGENT,
          contacts: ['operator'],
          contactGroups: ['ops'],
        });
      if (body.tool === 'list_tools')
        return toolResponse('list_tools', {
          tools: ['communicate'],
          callerPolicy: {},
          parameters: {},
        });
      if (body.tool === 'list_models')
        return toolResponse('list_models', [
          { provider: 'openai', model: { id: 'gpt-4o', name: 'GPT-4o' } },
        ]);
      if (body.tool === 'list_middleware')
        return toolResponse('list_middleware', { definitions: [] });
      return toolResponse(body.tool, {});
    }),
  );
  mockCan(() => 'auto');
  useParticipants().__setParticipantsForTests([]);
  const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
  await flushPromises();

  await wrapper.find('[data-test="restrict-toggle"]').setValue(false);
  await wrapper.find('[data-test="agent-save"]').trigger('click');
  await flushPromises();
  const call = (vi.mocked(fetch).mock.calls as Array<[string, RequestInit]>).find(
    ([, init]) => JSON.parse(String(init.body)).tool === 'modify_agent',
  );
  const args = JSON.parse(String(call?.[1].body)).args;
  expect(args.contacts).toBeNull();
  expect(args.contactGroups).toBeNull();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm run test --workspace=packages/web -- AgentEditor -t "directory"`
Expected: FAIL — fields not rendered.

- [ ] **Step 3: Wire the component into `AgentEditor.vue`**

Add imports:

```ts
import ParticipantDirectoryFields from '../components/participants/ParticipantDirectoryFields.vue';
import { useParticipants } from '../composables/useParticipants.js';
```

After `const availableTools = ref<string[]>([]);`:

```ts
const { participants } = useParticipants();
const groups = ref<string[]>([]);
const contacts = ref<string[]>([]);
const contactGroups = ref<string[]>([]);
const restricted = ref(false);
```

In `load()`, in the reset block add:

```ts
groups.value = [];
contacts.value = [];
contactGroups.value = [];
restricted.value = false;
```

In the existing-participant branch after `workspaceRoot.value = ...`:

```ts
groups.value = Array.isArray(p['groups']) ? (p['groups'] as string[]) : [];
contacts.value = Array.isArray(p['contacts']) ? (p['contacts'] as string[]) : [];
contactGroups.value = Array.isArray(p['contactGroups']) ? (p['contactGroups'] as string[]) : [];
restricted.value = p['contacts'] !== undefined || p['contactGroups'] !== undefined;
```

In `save()`, before the create/modify branch:

```ts
const directory = restricted.value
  ? { contacts: contacts.value, contactGroups: contactGroups.value }
  : props.participantId === 'new'
    ? {}
    : { contacts: null, contactGroups: null };
```

Add `groups: groups.value, ...directory` to both the `create_agent` and `modify_agent` payloads.

In the template after the workspace-root label:

```html
<ParticipantDirectoryFields
  :groups="groups"
  :contacts="contacts"
  :contact-groups="contactGroups"
  :restricted="restricted"
  :roster="participants"
  @update:groups="groups = $event"
  @update:contacts="contacts = $event"
  @update:contact-groups="contactGroups = $event"
  @update:restricted="restricted = $event"
/>
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm run test --workspace=packages/web -- AgentEditor`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/views/AgentEditor.vue packages/web/src/views/AgentEditor.test.ts
git commit -m "feat(web): edit agent contacts and groups"
```

---

### Task 10: Integrate directory fields into `UserEditor`

**Files:**

- Modify: `packages/web/src/views/UserEditor.vue`
- Test: `packages/web/src/views/UserEditor.test.ts`

**Interfaces:**

- Consumes: `ParticipantDirectoryFields`, existing `useParticipants`.
- Produces: `create_user` / `modify_user` calls include `groups` and either `contacts`/`contactGroups` arrays or `null` to clear.

- [ ] **Step 1: Add the failing test**

In `UserEditor.test.ts`, add a test using the existing fetch stub style:

```ts
it('loads and saves participant directory fields', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.tool === 'get_participant')
        return toolResponse('get_participant', {
          ...USER,
          groups: ['eng'],
          contacts: ['operator'],
          contactGroups: ['ops'],
        });
      if (body.tool === 'list_tools')
        return toolResponse('list_tools', {
          tools: ['communicate'],
          callerPolicy: {},
          parameters: {},
        });
      if (body.tool === 'modify_user') return toolResponse('modify_user', { id: 'user-a' });
      return toolResponse(body.tool, {});
    }),
  );
  mockCan(() => 'auto');
  useParticipants().__setParticipantsForTests([
    { id: 'user-a', name: 'User A', type: 'user', tools: {} },
  ] as never);
  const wrapper = mount(UserEditor, { props: { participantId: 'user-a' } });
  await flushPromises();

  expect((wrapper.find('[data-test="groups-input"]').element as HTMLInputElement).value).toBe(
    'eng',
  );

  await wrapper.find('[data-test="save"]').trigger('click');
  await flushPromises();
  const call = (vi.mocked(fetch).mock.calls as Array<[string, RequestInit]>).find(
    ([, init]) => JSON.parse(String(init.body)).tool === 'modify_user',
  );
  const args = JSON.parse(String(call?.[1].body)).args;
  expect(args.groups).toEqual(['eng']);
  expect(args.contacts).toEqual(['operator']);
  expect(args.contactGroups).toEqual(['ops']);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm run test --workspace=packages/web -- UserEditor -t "directory"`
Expected: FAIL — fields not rendered.

- [ ] **Step 3: Wire the component into `UserEditor.vue`**

Add imports:

```ts
import ParticipantDirectoryFields from '../components/participants/ParticipantDirectoryFields.vue';
```

After `const operator = ref(false);`:

```ts
const groups = ref<string[]>([]);
const contacts = ref<string[]>([]);
const contactGroups = ref<string[]>([]);
const restricted = ref(false);
```

In `load()`, in the new-participant branch add:

```ts
groups.value = [];
contacts.value = [];
contactGroups.value = [];
restricted.value = false;
```

In the existing-participant branch after `operator.value = ...`:

```ts
groups.value = Array.isArray(p['groups']) ? (p['groups'] as string[]) : [];
contacts.value = Array.isArray(p['contacts']) ? (p['contacts'] as string[]) : [];
contactGroups.value = Array.isArray(p['contactGroups']) ? (p['contactGroups'] as string[]) : [];
restricted.value = p['contacts'] !== undefined || p['contactGroups'] !== undefined;
```

In `save()`, before the create/modify branch:

```ts
const directory = restricted.value
  ? { contacts: contacts.value, contactGroups: contactGroups.value }
  : props.participantId === 'new'
    ? {}
    : { contacts: null, contactGroups: null };
```

Add `groups: groups.value, ...directory` to both the `create_user` and `modify_user` payloads.

In the template after the workspace-root label:

```html
<ParticipantDirectoryFields
  :groups="groups"
  :contacts="contacts"
  :contact-groups="contactGroups"
  :restricted="restricted"
  :roster="participants"
  @update:groups="groups = $event"
  @update:contacts="contacts = $event"
  @update:contact-groups="contactGroups = $event"
  @update:restricted="restricted = $event"
/>
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm run test --workspace=packages/web -- UserEditor`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/views/UserEditor.vue packages/web/src/views/UserEditor.test.ts
git commit -m "feat(web): edit user contacts and groups"
```

---

### Task 11: E2E coverage and roadmap update

**Files:**

- Modify: `packages/e2e/tests/api/execute.spec.ts`
- Modify: `docs/superpowers/plans/012-post-mvp-roadmap.md`

**Interfaces:**

- Consumes: all backend behavior from Tasks 1–6.
- Produces: updated retired-participant assertion and a contact-restriction scenario; roadmap "Landed" block.

- [ ] **Step 1: Update the retired-participant assertion**

In `packages/e2e/tests/api/execute.spec.ts`, change the `afterList` call to:

```ts
const afterList = await api.execute<{ id: string; status: string }[]>(token, 'list_participants', {
  status: 'all',
});
```

- [ ] **Step 2: Add the contact-restriction scenario**

Append before the `no token returns 401` test:

```ts
test('contact lists restrict the directory and communicate targets', async ({ api }) => {
  await api.execute(token, 'create_agent', {
    id: 'e2e-hidden',
    name: 'e2e-hidden',
    systemPrompt: '',
    model: { model: 'gpt-4o-mini' },
    tools: {},
  });
  await api.execute(token, 'create_user', {
    id: 'e2e-limited',
    name: 'e2e-limited',
    contacts: ['operator'],
    tools: { communicate: 'auto', list_participants: 'auto' },
  });
  await api.execute(token, 'set_credential', {
    participantId: 'e2e-limited',
    secret: 'limited-pass-123',
  });

  const { token: limitedToken } = await api.login('e2e-limited', 'limited-pass-123');

  const list = await api.execute<Array<{ id: string }>>(limitedToken, 'list_participants');
  expect(list.result.status).toBe('success');
  const ids = list.result.data!.map((p) => p.id);
  expect(ids).toContain('e2e-limited');
  expect(ids).toContain('operator');
  expect(ids).not.toContain('e2e-hidden');

  const comm = await api.execute(limitedToken, 'communicate', {
    to: 'e2e-hidden',
    message: 'hello',
  });
  expect(comm.result.status).toBe('error');
  expect(comm.result.error).toBe('Participant not found: e2e-hidden');
});
```

- [ ] **Step 3: Update the roadmap item**

Replace the #7 block in `docs/superpowers/plans/012-post-mvp-roadmap.md` with:

```markdown
### #7 — Participant contact/group control

- Grouping system for participants.
- Directory visibility filtered per participant, reusing the "hidden = absent" pattern.
- Enforcement on `communicate` targets, not just UI filtering.

**Landed** (2026-12-03, `main`):

- `BaseParticipant` gains optional `groups`, `contacts`, and `contactGroups`; a
  participant is restricted iff either contact list is present, so absent fields keep the
  old open behavior.
- `packages/core/src/collective/directory.ts` resolves the visible set: self + direct
  contacts (active or retired) + active members of referenced groups.
- `communicate` validates `to` and `replyTo`; `list_participants`, `get_participant`,
  and `watch_participants` apply the same visibility. Non-contacts fail as
  `Participant not found: <id>`.
- `list_participants` and `watch_participants` accept `status` (default `active`) and
  `groups` (OR) filters; retired group members are never visible.
- Management tools `get_participant_groups`, `set_participant_groups`,
  `get_participant_contacts`, and `set_participant_contacts` use full-replacement
  semantics; `create_*`/`modify_*` accept the three fields.
- Web editors and the participant roster show/edit groups, contacts, contact groups, and
  restriction state, with status and group filters.
- System routing (approval bubbling, `replyTo` delivery, service errors, connector
  delivery) is unchanged.

Deferred: removing the operator concept, inbound contact lists, add/remove convenience
tools, first-class group entities, and conversation-level visibility filtering.
```

- [ ] **Step 4: Run the e2e spec**

Prerequisites: `npm install`, `npm run build`, `npx playwright install chromium`.

Run: `npm run test:e2e -- tests/api/execute.spec.ts`
Expected: PASS.

- [ ] **Step 5: Run the full verification gate**

```bash
npm run format:check
npm run typecheck
npm test
npm run test --workspace=packages/web
```

Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add packages/e2e/tests/api/execute.spec.ts docs/superpowers/plans/012-post-mvp-roadmap.md
git commit -m "test(e2e): cover participant contact restrictions; update roadmap"
```

---

## Self-Review

- **Spec coverage:** data model and resolver (Task 1), `list_participants`/`get_participant` (Task 2), `watch_participants` (Task 3), `communicate` (Task 4), management tools (Task 5), create/modify fields (Task 6), web roster (Task 7), web editors (Tasks 8–10), E2E and roadmap (Task 11). All spec sections are covered.
- **Placeholder scan:** no TBD/TODO placeholders; each step has concrete code or a concrete command.
- **Type consistency:** `isRestricted`, `visibleIds`, `canCommunicate`, `parseStatusFilter`, `parseGroups`, `parseContacts`, and `validateContactIds` keep the same signatures across tasks. The web filter type `ParticipantFilters` matches the backend argument names. The editor component's props/emits match both `AgentEditor` and `UserEditor` usage.
