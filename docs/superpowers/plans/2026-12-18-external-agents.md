# External Agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add external harness participants to Legion with a Legion-hosted MCP tool bridge, host-run harness turns, per-conversation harness sessions, and the existing approval flow.

**Architecture:** Extend participants with `type: 'external'` and a `harness` config. `ExternalAgentRuntime` launches one harness turn per inbound message, injects a revocable per-participant bearer token and turn headers into a temporary harness MCP config, and persists only the harness session id plus branch cursor. A Streamable HTTP `/mcp` endpoint authenticates the bearer token and bridges `tools/list`/`tools/call` through a shared `ToolCallGateway` that owns authorization, scopes, approvals, execution, and events for both `AgentRuntime` and external harnesses. Approvals persist the paused turn, reject further calls from the paused turn, and resume by launching a continuation harness turn that re-authorizes and executes approved calls.

**Tech Stack:** TypeScript, Vitest, Fastify, `@modelcontextprotocol/sdk` 1.32, `@node-rs/argon2`, Node `child_process`, existing Legion storage/secret/collective/router abstractions.

**Spec:** `docs/superpowers/specs/2026-12-18-external-agents-design.md`

## Global Constraints

- No external-agent inbox, durable queue, claim/ack protocol, attached mode, MCP polling tool, or server-initiated MCP turns.
- One inbound message is one harness turn; launch/process failures return errors with no retry, except one fresh-session attempt when the adapter reports a missing harness session.
- Tools are uniform: `tools/list` returns every registered tool whose name exists in the participant's `tools` map; no MCP-only allowlist or tool rename.
- Every tool call goes through the shared `ToolCallGateway`; MCP calls must not call `ToolRegistry.execute` directly or use `ConnectorContext.callTool`.
- Per-participant opaque bearer tokens are verified against argon2id hashes; plaintext is stored only in `SecretStore` and shown once at issuance.
- Token issuance fails explicitly when `LEGION_SECRETS_KEY` is unavailable.
- Harnesses run on the Legion host in v1 behind `HarnessProcessRunner`; adapter config is operator-controlled.
- Temporary harness config files are owner-only (`0600`) and deleted after the turn; tokens never appear in process arguments or logs.
- `/mcp` is mounted on Legion's existing HTTP listener with Streamable HTTP transport, tools only.
- Approval continuation re-authorizes every approved call before execution.

---

### Task 1: External participant type, validation, and management tools

**Files:**

- Modify: `packages/types/src/participant.ts`
- Modify: `packages/core/src/collective/participant-merge.ts`
- Modify: `packages/core/src/tools/approval-authority-tool.ts`
- Create: `packages/core/src/tools/external-agent-tools.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/src/collective/default-participants.ts`
- Test: `packages/core/src/collective/participant-merge.test.ts`
- Test: `packages/core/src/tools/external-agent-tools.test.ts`

**Interfaces:**

- Produces: `ExternalHarnessConfig`, `ExternalConfig` in `@legion-collective/types`; `ParticipantType` includes `'external'`.
- Produces: `createExternalAgentTool`, `modifyExternalAgentTool`, and the initial `externalAgentTools` array containing `create_external_agent` and `modify_external_agent`. Token management tools are added in Task 4 after the token store and turn registry exist.

- [ ] **Step 1: Extend participant types**

In `packages/types/src/participant.ts` add:

```ts
export type ParticipantType = 'agent' | 'service' | 'user' | 'mock' | 'external';

export interface ExternalHarnessConfig {
  /** Adapter id, e.g. 'opencode' or 'claude-code'. */
  adapter: string;
  /** Executable override; defaults to the adapter's command. */
  command?: string;
  /** Optional harness model id/name passed by the adapter. */
  model?: string;
  /** Turn deadline in milliseconds. */
  timeoutMs?: number;
  /** Adapter-specific, non-secret options. */
  options?: Record<string, unknown>;
}

export interface ExternalConfig extends BaseParticipant {
  type: 'external';
  harness: ExternalHarnessConfig;
}

export type ParticipantConfig =
  AgentConfig | ServiceConfig | UserConfig | MockConfig | ExternalConfig;
```

- [ ] **Step 2: Write failing validation tests**

Add to `packages/core/src/collective/participant-merge.test.ts`:

```ts
import { validateEffectiveParticipant, validateParticipantShape } from './participant-merge.js';

describe('external participant validation', () => {
  const base = {
    id: 'external-1',
    name: 'External One',
    type: 'external' as const,
    tools: { communicate: 'auto' as const },
    harness: { adapter: 'opencode', timeoutMs: 60000 },
  };

  it('accepts an external participant with a harness config', () => {
    expect(validateParticipantShape(base)).toEqual([]);
    expect(validateEffectiveParticipant(base)).toEqual([]);
  });

  it('requires harness.adapter and a positive integer timeout', () => {
    expect(validateEffectiveParticipant({ ...base, harness: { adapter: '' } })).toContain(
      'external.harness.adapter is required',
    );
    expect(
      validateEffectiveParticipant({
        ...base,
        harness: { adapter: 'opencode', timeoutMs: 0 },
      }),
    ).toContain('external.harness.timeoutMs must be a positive integer');
  });
});
```

Add `external` to `PARTICIPANT_TYPES` and validation in `packages/core/src/collective/participant-merge.ts`:

```ts
const PARTICIPANT_TYPES = new Set(['agent', 'service', 'user', 'mock', 'external']);

// inside validateEffectiveParticipant after the mock branch
if (config.type === 'external') {
  const harness = config.harness;
  if (typeof harness?.adapter !== 'string' || harness.adapter.trim() === '') {
    errors.push('external.harness.adapter is required');
  }
  if (
    harness?.command !== undefined &&
    (typeof harness.command !== 'string' || harness.command.trim() === '')
  ) {
    errors.push('external.harness.command must be a non-empty string');
  }
  if (
    harness?.model !== undefined &&
    (typeof harness.model !== 'string' || harness.model.trim() === '')
  ) {
    errors.push('external.harness.model must be a non-empty string');
  }
  if (
    harness?.timeoutMs !== undefined &&
    (!Number.isInteger(harness.timeoutMs) || harness.timeoutMs < 1)
  ) {
    errors.push('external.harness.timeoutMs must be a positive integer');
  }
  if (
    harness?.options !== undefined &&
    (typeof harness.options !== 'object' ||
      harness.options === null ||
      Array.isArray(harness.options))
  ) {
    errors.push('external.harness.options must be an object');
  }
}
```

- [ ] **Step 3: Create external management tools**

Export the existing authority validator from `approval-authority-tool.ts` by renaming `validateAuthority` to `export function validateApprovalAuthority` and updating its two call sites.

Create `packages/core/src/tools/external-agent-tools.ts`:

```ts
import type { ExternalConfig, ExternalHarnessConfig, ToolResult } from '@legion-collective/types';
import type { Tool, ToolContext } from './Tool.js';
import { validateToolsMap } from '../auth/validateToolPolicy.js';
import { parseContacts, parseGroups, validateContactIds } from '../collective/directory.js';
import {
  defaultWorkspaceSchema,
  parseDefaultWorkspace,
  workspaceRootError,
} from '../collective/workspace-root.js';
import { validateApprovalAuthority } from './approval-authority-tool.js';
import { requireTargetParticipant, targetEnvironment } from './management-tools.js';

function requireCollective(context: ToolContext) {
  if (!context.collective) throw new Error('collective unavailable in context');
  return context.collective;
}

const harnessSchema = {
  type: 'object',
  properties: {
    adapter: { type: 'string' },
    command: { type: 'string' },
    model: { type: 'string' },
    timeoutMs: { type: 'integer' },
    options: { type: 'object' },
  },
  required: ['adapter'],
} as const;

function parseHarness(value: unknown): ExternalHarnessConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('harness must be an object');
  }
  const raw = value as Record<string, unknown>;
  const harness: ExternalHarnessConfig = {
    adapter: typeof raw.adapter === 'string' ? raw.adapter.trim() : '',
  };
  if (typeof raw.command === 'string') harness.command = raw.command.trim();
  if (typeof raw.model === 'string') harness.model = raw.model.trim();
  if (raw.timeoutMs !== undefined) harness.timeoutMs = raw.timeoutMs as number;
  if (raw.options !== undefined) harness.options = raw.options as Record<string, unknown>;
  if (harness.adapter === '') throw new Error('external.harness.adapter is required');
  return harness;
}

function commonParticipantFields(raw: Record<string, unknown>) {
  const defaultWorkspace = parseDefaultWorkspace(raw.defaultWorkspace);
  const groups =
    raw.groups === undefined || raw.groups === null ? undefined : parseGroups(raw.groups);
  const contacts =
    raw.contacts === undefined || raw.contacts === null ? undefined : parseContacts(raw.contacts);
  const contactGroups =
    raw.contactGroups === undefined || raw.contactGroups === null
      ? undefined
      : parseGroups(raw.contactGroups, 'contactGroups');
  return { defaultWorkspace, groups, contacts, contactGroups };
}

export const createExternalAgentTool: Tool = {
  name: 'create_external_agent',
  description: 'Create an external harness agent participant.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      harness: harnessSchema,
      tools: { type: 'object' },
      approvalAuthority: { type: 'object' },
      defaultWorkspace: defaultWorkspaceSchema,
      workspaceRoot: { type: 'string' },
      groups: { type: 'array', items: { type: 'string' }, nullable: true },
      contacts: { type: 'array', items: { type: 'string' }, nullable: true },
      contactGroups: { type: 'array', items: { type: 'string' }, nullable: true },
      environment: { type: 'string' },
    },
    required: ['id', 'name', 'harness'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const raw = args as Record<string, unknown>;
      const id = raw.id as string;
      const name = raw.name as string;
      const harness = parseHarness(raw.harness);
      const tools = (raw.tools ?? {}) as Record<string, unknown>;
      if (raw.tools !== undefined) {
        const validated = validateToolsMap(context.toolRegistry, raw.tools as never);
        if (!validated.ok) throw new Error(validated.error);
      }
      const collective = requireCollective(context);
      const environment = targetEnvironment(context, raw.environment);
      const common = commonParticipantFields(raw);
      if (common.contacts !== undefined)
        await validateContactIds(collective, common.contacts, [id], environment);
      let workspaceRoot: string | undefined;
      if (typeof raw.workspaceRoot === 'string' && raw.workspaceRoot.trim() !== '') {
        const problem = await workspaceRootError(
          raw.workspaceRoot.trim(),
          context.collectiveWorkspaceRoot ?? context.workspaceRoot,
        );
        if (problem) throw new Error(problem);
        workspaceRoot = raw.workspaceRoot.trim();
      }
      const approvalAuthority =
        raw.approvalAuthority === undefined
          ? undefined
          : validateApprovalAuthority(raw.approvalAuthority);
      const config: ExternalConfig = {
        id,
        name,
        type: 'external',
        harness,
        tools: tools as ExternalConfig['tools'],
        status: 'active',
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        ...(common.defaultWorkspace === undefined
          ? {}
          : { defaultWorkspace: common.defaultWorkspace }),
        ...(common.groups === undefined ? {} : { groups: common.groups }),
        ...(common.contacts === undefined ? {} : { contacts: common.contacts }),
        ...(common.contactGroups === undefined ? {} : { contactGroups: common.contactGroups }),
        ...(approvalAuthority ? { approvalAuthority } : {}),
      };
      if (environment === null) await collective.add(config);
      else await collective.addEnv(config, environment);
      return { status: 'success', data: { id } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const modifyExternalAgentTool: Tool = {
  name: 'modify_external_agent',
  description: 'Update an external participant harness config and common participant fields.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      harness: harnessSchema,
      tools: { type: 'object' },
      approvalAuthority: { type: 'object', nullable: true },
      defaultWorkspace: defaultWorkspaceSchema,
      workspaceRoot: { type: 'string', nullable: true },
      groups: { type: 'array', items: { type: 'string' }, nullable: true },
      contacts: { type: 'array', items: { type: 'string' }, nullable: true },
      contactGroups: { type: 'array', items: { type: 'string' }, nullable: true },
      environment: { type: 'string' },
    },
    required: ['id'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const raw = args as Record<string, unknown>;
      const id = raw.id as string;
      const environment = targetEnvironment(context, raw.environment);
      const existing = await requireTargetParticipant(context, id, environment);
      if (existing.type !== 'external')
        throw new Error(`Participant ${id} is not an external agent`);
      if (raw.tools !== undefined) {
        const validated = validateToolsMap(context.toolRegistry, raw.tools as never);
        if (!validated.ok) throw new Error(validated.error);
      }
      const collective = requireCollective(context);
      const patch: Record<string, unknown> = {};
      if (raw.name !== undefined) patch.name = raw.name;
      if (raw.tools !== undefined) patch.tools = raw.tools;
      if (raw.harness !== undefined) {
        const incoming = parseHarness(raw.harness);
        patch.harness = {
          ...existing.harness,
          ...incoming,
          ...(incoming.options ? { options: incoming.options } : {}),
        };
      }
      if (Object.hasOwn(raw, 'approvalAuthority')) {
        patch.approvalAuthority =
          raw.approvalAuthority === null
            ? undefined
            : validateApprovalAuthority(raw.approvalAuthority);
      }
      if (Object.hasOwn(raw, 'defaultWorkspace'))
        patch.defaultWorkspace = parseDefaultWorkspace(raw.defaultWorkspace) ?? null;
      if (Object.hasOwn(raw, 'workspaceRoot')) {
        if (raw.workspaceRoot === null || raw.workspaceRoot === '') patch.workspaceRoot = undefined;
        else {
          const value = String(raw.workspaceRoot).trim();
          const problem = await workspaceRootError(
            value,
            context.collectiveWorkspaceRoot ?? context.workspaceRoot,
          );
          if (problem) throw new Error(problem);
          patch.workspaceRoot = value;
        }
      }
      if (Object.hasOwn(raw, 'groups'))
        patch.groups = raw.groups === null ? undefined : parseGroups(raw.groups);
      if (Object.hasOwn(raw, 'contacts'))
        patch.contacts = raw.contacts === null ? undefined : parseContacts(raw.contacts);
      if (Object.hasOwn(raw, 'contactGroups'))
        patch.contactGroups =
          raw.contactGroups === null ? undefined : parseGroups(raw.contactGroups, 'contactGroups');
      if (Array.isArray(patch.contacts))
        await validateContactIds(collective, patch.contacts as string[], [id], environment);
      await collective.update(id, patch, { environment });
      return { status: 'success', data: { id } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const externalAgentTools: Tool[] = [createExternalAgentTool, modifyExternalAgentTool];
```

In `packages/core/src/collective/default-participants.ts` append to `MANAGEMENT_TOOLS`:

```ts
  'create_external_agent',
  'modify_external_agent',
```

In `packages/core/src/index.ts` export:

```ts
export * from './tools/external-agent-tools.js';
```

- [ ] **Step 4: Add test for create/modify external agent**

Create `packages/core/src/tools/external-agent-tools.test.ts`:

```ts
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import { ToolRegistry } from './ToolRegistry.js';
import { createExternalAgentTool, modifyExternalAgentTool } from './external-agent-tools.js';
import type { ToolContext } from './Tool.js';

async function setup() {
  const storage = new MemoryStorage();
  const collective = await Collective.load(storage);
  await collective.seedDefaultsIfEmpty();
  const context = {
    participant: collective.getOrThrow('operator'),
    collective,
    storage,
    toolRegistry: new ToolRegistry(),
    workspaceRoot: '/tmp',
  } as unknown as ToolContext;
  return { context, collective };
}

describe('external agent tools', () => {
  it('creates and updates an external participant', async () => {
    const { context, collective } = await setup();
    const created = await createExternalAgentTool.execute(
      {
        id: 'claude-reviewer',
        name: 'Claude Reviewer',
        harness: { adapter: 'claude-code', model: 'sonnet', timeoutMs: 60000 },
        tools: { communicate: 'auto' },
      },
      context,
    );
    expect(created.status).toBe('success');
    expect(collective.get('claude-reviewer')).toMatchObject({
      type: 'external',
      harness: { adapter: 'claude-code', model: 'sonnet' },
    });
    const modified = await modifyExternalAgentTool.execute(
      { id: 'claude-reviewer', harness: { adapter: 'opencode' }, name: 'Reviewer' },
      context,
    );
    expect(modified.status).toBe('success');
    expect(collective.get('claude-reviewer')).toMatchObject({
      name: 'Reviewer',
      harness: { adapter: 'opencode', model: 'sonnet' },
    });
  });
});
```

- [ ] **Step 5: Run tests and typecheck**

Run: `npx vitest run packages/core/src/collective/participant-merge.test.ts packages/core/src/tools/external-agent-tools.test.ts`
Expected: PASS. Then run `npm run typecheck`; expected PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/types/src/participant.ts packages/core/src/collective/participant-merge.ts packages/core/src/collective/default-participants.ts packages/core/src/tools/approval-authority-tool.ts packages/core/src/tools/external-agent-tools.ts packages/core/src/tools/management-tools.ts packages/core/src/tools/external-agent-tools.test.ts packages/core/src/collective/participant-merge.test.ts
git commit -m "feat: add external participant model and management tools"
```

---

### Task 2: Shared approval-aware ToolCallGateway and AgentRuntime refactor

**Files:**

- Create: `packages/core/src/tools/ToolCallGateway.ts`
- Modify: `packages/core/src/runtime/AgentRuntime.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/src/tools/ToolCallGateway.test.ts`

**Interfaces:**

- Consumes: `AuthEngine`, `authorizeToolCall`, `pinToolWorkspace`, `PendingApprovalRegistry`, `ToolRegistryLike`.
- Produces: `ToolCallGateway.call(toolName, args, context, options?): Promise<ToolResult>`, `ToolCallGateway.executeApproved(approvalId, context): Promise<ToolResult>`, `ToolCallGateway.visibleTools(participant): AnyTool[]`.

- [ ] **Step 1: Create ToolCallGateway**

`packages/core/src/tools/ToolCallGateway.ts`:

```ts
import type { ParticipantConfig, StreamChunk, ToolResult } from '@legion-collective/types';
import type { AuthEngine } from '../auth/AuthEngine.js';
import { authorizeToolCall } from '../auth/authorize-tool.js';
import { pinToolWorkspace } from '../workspace/conversation-workspace.js';
import { createId } from '../util/ids.js';
import type { AnyTool, ToolContext, ToolRegistryLike } from './Tool.js';
import { isStreamingTool } from './Tool.js';

export interface ToolCallGatewayDeps {
  authEngine: AuthEngine;
  toolRegistry: ToolRegistryLike;
}

export interface ToolCallOptions {
  toolCallId?: string;
  signal?: AbortSignal;
  emitEvents?: boolean;
  onProgress?: (chunk: StreamChunk) => void;
}

export class ToolCallGateway {
  constructor(private readonly deps: ToolCallGatewayDeps) {}

  visibleTools(participant: ParticipantConfig): AnyTool[] {
    return this.deps.toolRegistry
      .list()
      .filter((tool) => participant.tools[tool.name] !== undefined);
  }

  async call(
    toolName: string,
    args: unknown,
    context: ToolContext,
    options: ToolCallOptions = {},
  ): Promise<ToolResult> {
    const participant = context.participant;
    if ((participant.status ?? 'active') !== 'active') {
      return { status: 'error', error: `Participant '${participant.id}' is retired` };
    }
    const approvals = context.pendingApprovalRegistry;
    if (!approvals) return { status: 'error', error: 'pendingApprovalRegistry unavailable' };
    const callId = options.toolCallId ?? createId('tool-call');
    const callContext = pinToolWorkspace({
      ...context,
      toolCallId: callId,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const auth = await authorizeToolCall(
      callContext,
      this.deps.authEngine,
      participant.id,
      toolName,
      args,
      participant.tools,
    );
    if (auth.reason === 'hidden') {
      return { status: 'error', error: `Tool '${toolName}' not available` };
    }
    if (auth.reason === 'scope') {
      return {
        status: 'error',
        error: auth.detail ?? `argument scope violation: ${toolName}`,
      };
    }
    if (auth.reason === 'requires_approval') {
      const { approvalId } = await approvals.create({
        conversationId: context.conversationId,
        requesterId: participant.id,
        tool: toolName,
        args,
        ...(auth.workspaceId ? { workspaceId: auth.workspaceId } : {}),
        ...(context.conversation?.branchHead === undefined ? {} : { branchScoped: true as const }),
      });
      if (options.emitEvents !== false) {
        context.eventBus.emit('tool:call', {
          conversationId: context.conversationId,
          participantId: participant.id,
          tool: toolName,
          callId,
        });
        context.eventBus.emit('tool:result', {
          conversationId: context.conversationId,
          participantId: participant.id,
          tool: toolName,
          callId,
          status: 'pending_approval',
        });
        context.eventBus.emit('approval:requested', {
          conversationId: context.conversationId,
          participantId: participant.id,
          tool: toolName,
          approvalId,
        });
      }
      return { status: 'pending_approval', approvalId };
    }
    return this.executeAuthorized(toolName, args, callContext, options.onProgress);
  }

  async executeApproved(approvalId: string, context: ToolContext): Promise<ToolResult> {
    const approvals = context.pendingApprovalRegistry;
    if (!approvals) return { status: 'error', error: 'pendingApprovalRegistry unavailable' };
    const record = approvals.getRecord(approvalId);
    if (!record) return { status: 'error', error: `Unknown approval request: ${approvalId}` };
    if (record.requesterId !== context.participant.id) {
      return { status: 'error', error: `Approval ${approvalId} belongs to another participant` };
    }
    const decision = approvals.getDecision(approvalId);
    if (!decision) return { status: 'pending_approval', approvalId };
    if (!decision.approved) {
      context.eventBus.emit('approval:resolved', {
        conversationId: record.conversationId,
        approvalId,
        approved: false,
        decidedByParticipantId: decision.decidedByParticipantId,
      });
      return { status: 'rejected', message: decision.message ?? 'Request rejected' };
    }
    const participant = context.participant;
    const callContext = pinToolWorkspace(
      { ...context, toolCallId: approvalId },
      record.workspaceId,
    );
    const auth = await authorizeToolCall(
      callContext,
      this.deps.authEngine,
      participant.id,
      record.tool,
      record.args,
      participant.tools,
    );
    if (auth.reason === 'scope') {
      return {
        status: 'error',
        error: auth.detail ?? `argument scope violation: ${record.tool}`,
      };
    }
    if (auth.reason === 'hidden') {
      return { status: 'error', error: `Tool '${record.tool}' not available` };
    }
    const result = await this.executeAuthorized(record.tool, record.args, callContext);
    context.eventBus.emit('approval:resolved', {
      conversationId: record.conversationId,
      approvalId,
      approved: true,
      decidedByParticipantId: decision.decidedByParticipantId,
    });
    return result;
  }

  private async executeAuthorized(
    toolName: string,
    args: unknown,
    callContext: ToolContext,
    onProgress?: (chunk: StreamChunk) => void,
  ): Promise<ToolResult> {
    const tool = this.deps.toolRegistry.get(toolName);
    if (!tool) return { status: 'error', error: `Tool not found: ${toolName}` };
    if (isStreamingTool(tool) && onProgress) {
      let final: ToolResult | undefined;
      for await (const chunk of this.deps.toolRegistry.stream(toolName, args, callContext)) {
        if (chunk.type === 'stream:done') final = chunk.result;
        else if (chunk.type === 'stream:error') return { status: 'error', error: chunk.error };
        else onProgress(chunk);
      }
      return final ?? { status: 'error', error: 'Stream ended without terminal chunk' };
    }
    return this.deps.toolRegistry.execute(toolName, args, callContext);
  }
}
```

- [ ] **Step 2: Refactor AgentRuntime to use the gateway**

In `AgentRuntime.ts`:

- Remove imports of `authorizeToolCall` and `pinToolWorkspace`.
- Add `import { ToolCallGateway } from '../tools/ToolCallGateway.js';`
- In `runLoop`, after `const agent = participant as AgentConfig;` create:

```ts
const toolGateway = new ToolCallGateway({
  authEngine: context.authEngine,
  toolRegistry: context.toolRegistry,
});
```

- Replace `providerTools` filtering with:

```ts
const providerTools: ProviderTool[] = toolGateway.visibleTools(agent).map((tool) => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
}));
```

- Replace the `for (const tc of response.toolCalls)` body’s authorization and execution section with:

```ts
for (const tc of response.toolCalls) {
  if (context.signal?.aborted) return await cancellationResult();
  const result = await toolGateway.call(tc.name, tc.arguments, context, {
    toolCallId: tc.id,
    emitEvents: false,
  });
  if (result.status === 'pending_approval' && result.approvalId) {
    const approvalId = result.approvalId;
    unpersistedApprovalIds.add(approvalId);
    if (context.signal?.aborted) return await cancellationResult();
    const pending = context.pendingApprovalRegistry.get(approvalId)!;
    pendingApprovals.push(pending);
    approvalEvents.push({ approvalId, callId: tc.id, tool: tc.name });
  }
  toolResults.push({ id: tc.id, name: tc.name, result });
}
```

- Replace `processResumedApprovals` loop body after `const decision = ...` with:

```ts
if (!decision) {
  const pending = context.pendingApprovalRegistry.get(approvalId);
  if (pending) stillPending.push(pending);
  continue;
}
const toolCall = lastMsg.toolCalls?.find((tc) => tc.id === tr.id);
if (!toolCall) {
  updatedResults[i] = {
    ...tr,
    result: { status: 'error', error: 'Tool call data missing from conversation' },
  };
  continue;
}
const gateway = new ToolCallGateway({
  authEngine: context.authEngine,
  toolRegistry: context.toolRegistry,
});
const result = await gateway.executeApproved(approvalId, {
  ...context,
  participant: context.participant,
});
if (context.signal?.aborted) return stillPending;
updatedResults[i] = { ...tr, result };
```

- Also remove the duplicate `context.eventBus.emit('approval:resolved', ...)` branches inside the old loop, because `executeApproved` emits them.

- [ ] **Step 3: Write gateway tests**

Create `packages/core/src/tools/ToolCallGateway.test.ts`:

```ts
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { ToolRegistry } from './ToolRegistry.js';
import { ToolCallGateway } from './ToolCallGateway.js';
import { AuthEngine } from '../auth/AuthEngine.js';
import { PendingApprovalRegistry } from '../auth/PendingApprovalRegistry.js';
import { EventBus } from '../events/EventBus.js';
import type { ParticipantConfig, ToolResult } from '@legion-collective/types';
import type { ToolContext } from './Tool.js';
import type { StreamChunk } from '@legion-collective/types';

async function setup(tools: ToolRegistry, participant: ParticipantConfig) {
  const eventBus = new EventBus();
  const approvals = new PendingApprovalRegistry();
  const context = {
    participant,
    conversationId: 'conv-1',
    collective: { get: () => participant } as never,
    config: { version: '2' } as never,
    eventBus,
    storage: new MemoryStorage(),
    workspaceRoot: '/tmp',
    communicationDepth: 0,
    toolRegistry: tools,
    pendingApprovalRegistry: approvals,
    authEngine: new AuthEngine(),
  } as ToolContext;
  const gateway = new ToolCallGateway({
    authEngine: context.authEngine as AuthEngine,
    toolRegistry: tools,
  });
  return { context, gateway, approvals, eventBus };
}

describe('ToolCallGateway', () => {
  it('lists only tools present in the participant tools map', async () => {
    const tools = new ToolRegistry();
    tools.register({
      name: 'echo',
      description: 'echo',
      parameters: { type: 'object' },
      execute: async () => ({ status: 'success' }),
    });
    const participant = {
      id: 'p',
      name: 'P',
      type: 'external',
      tools: { echo: 'auto' },
      harness: { adapter: 'x' },
    } as ParticipantConfig;
    const { gateway } = await setup(tools, participant);
    expect(gateway.visibleTools(participant).map((t) => t.name)).toEqual(['echo']);
  });

  it('creates an approval for gated tools and executes approved calls after re-authorization', async () => {
    const tools = new ToolRegistry();
    let calls = 0;
    tools.register({
      name: 'risky',
      description: 'risky',
      parameters: { type: 'object' },
      execute: async () => {
        calls += 1;
        return { status: 'success', data: 'ok' } as ToolResult;
      },
    });
    const participant = {
      id: 'p',
      name: 'P',
      type: 'external',
      tools: { risky: 'requires_approval' },
      harness: { adapter: 'x' },
    } as ParticipantConfig;
    const { gateway, context, approvals } = await setup(tools, participant);
    const pending = await gateway.call('risky', {}, context);
    expect(pending.status).toBe('pending_approval');
    expect(calls).toBe(0);
    await approvals.resolve(pending.approvalId!, {
      approved: true,
      decidedByParticipantId: 'operator',
      decidedAt: new Date().toISOString(),
    });
    const result = await gateway.executeApproved(pending.approvalId!, context);
    expect(result).toEqual({ status: 'success', data: 'ok' });
    expect(calls).toBe(1);
  });

  it('emits streaming progress and passes cancellation signal', async () => {
    const tools = new ToolRegistry();
    let aborted = false;
    tools.register({
      name: 'streamy',
      description: 'streamy',
      parameters: { type: 'object' },
      async *stream(_args, context) {
        yield { type: 'text_delta', delta: 'a' } as StreamChunk;
        context.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        yield { type: 'text_delta', delta: 'b' } as StreamChunk;
        return { status: 'success', data: 'done' };
      },
    });
    const participant = {
      id: 'p',
      name: 'P',
      type: 'external',
      tools: { streamy: 'auto' },
      harness: { adapter: 'x' },
    } as ParticipantConfig;
    const { gateway, context } = await setup(tools, participant);
    const chunks: string[] = [];
    const controller = new AbortController();
    const result = await gateway.call('streamy', {}, context, {
      signal: controller.signal,
      onProgress: (chunk) => chunks.push(chunk.type),
    });
    expect(result.status).toBe('success');
    expect(chunks).toEqual(['text_delta', 'text_delta']);
    expect(aborted).toBe(false);
  });
});
```

- [ ] **Step 4: Export the gateway and run tests**

Add `export * from './tools/ToolCallGateway.js';` to `packages/core/src/index.ts`.

Run: `npx vitest run packages/core/src/tools/ToolCallGateway.test.ts packages/core/src/runtime/AgentRuntime.test.ts packages/core/src/runtime/approval-flow.integration.test.ts`
Expected: PASS; existing agent approval behavior unchanged.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/tools/ToolCallGateway.ts packages/core/src/runtime/AgentRuntime.ts packages/core/src/tools/ToolCallGateway.test.ts packages/core/src/index.ts
git commit -m "refactor: share approval-aware tool call gateway"
```

---

### Task 3: External token store, issuance, verification, and rotation

**Files:**

- Create: `packages/core/src/external/ExternalTokenStore.ts`
- Test: `packages/core/src/external/ExternalTokenStore.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**

- Produces: `ExternalTokenStore.issue(participantId): Promise<IssuedExternalToken>`, `authenticate(token): Promise<{ participantId; tokenId } | null>`, `getToken(participantId): Promise<string | null>`, `revoke(participantId): Promise<boolean>`.
- Token format: `legion_ext.<uuid>.<base64url-secret>`; records are stored in `external-agents/tokens.json`; plaintext is stored in `SecretStore` under `external-agent-token:<tokenId>`.

- [ ] **Step 1: Write failing token-store tests**

Create `packages/core/src/external/ExternalTokenStore.test.ts`:

```ts
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { ExternalTokenStore } from './ExternalTokenStore.js';

class MemorySecrets {
  values = new Map<string, Map<string, string>>();
  async getSecret(p: string, k: string) {
    return this.values.get(p)?.get(k) ?? null;
  }
  async setSecret(p: string, k: string, s: string) {
    const map = this.values.get(p) ?? new Map<string, string>();
    map.set(k, s);
    this.values.set(p, map);
  }
  async removeSecret(p: string, k: string) {
    this.values.get(p)?.delete(k);
  }
  async listKeys(p: string) {
    return [...(this.values.get(p)?.keys() ?? [])];
  }
}

describe('ExternalTokenStore', () => {
  it('issues, authenticates, rotates, and revokes tokens without plaintext in records', async () => {
    const storage = new MemoryStorage();
    const secrets = new MemorySecrets();
    const store = new ExternalTokenStore(storage, secrets);
    const first = await store.issue('claude-1');
    expect(first.token).toMatch(/^legion_ext\./);
    expect(await store.authenticate(first.token)).toEqual({
      participantId: 'claude-1',
      tokenId: first.tokenId,
    });
    const raw = await storage.read('external-agents/tokens.json');
    expect(raw).not.toContain(first.token);
    expect(raw).toContain('"hash"');

    const rotated = await store.issue('claude-1');
    expect(await store.authenticate(first.token)).toBeNull();
    expect(await store.authenticate(rotated.token)).toEqual({
      participantId: 'claude-1',
      tokenId: rotated.tokenId,
    });
    expect(await store.revoke('claude-1')).toBe(true);
    expect(await store.authenticate(rotated.token)).toBeNull();
    expect(await store.getToken('claude-1')).toBeNull();
  });

  it('fails issuance when the secret store is unavailable', async () => {
    const store = new ExternalTokenStore(new MemoryStorage());
    await expect(store.issue('claude-1')).rejects.toThrow(/LEGION_SECRETS_KEY/);
  });
});
```

- [ ] **Step 2: Implement ExternalTokenStore**

Create `packages/core/src/external/ExternalTokenStore.ts`:

```ts
import { randomBytes, randomUUID } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { ConfigError } from '../errors/LegionError.js';
import type { SecretStore } from '../secrets/SecretStore.js';
import type { Storage } from '../storage/Storage.js';
import { nowIso } from '../util/ids.js';

const TOKENS_FILE = 'external-agents/tokens.json';
const TOKEN_PREFIX = 'legion_ext.';
const SECRET_KEY_PREFIX = 'external-agent-token:';

interface ExternalTokenRecord {
  tokenId: string;
  participantId: string;
  hash: string;
  secretKey: string;
  createdAt: string;
}

type TokenFile = Record<string, ExternalTokenRecord>;

export interface IssuedExternalToken {
  tokenId: string;
  participantId: string;
  token: string;
  createdAt: string;
}

export class ExternalTokenStore {
  constructor(
    private readonly storage: Storage,
    private readonly secrets?: SecretStore,
  ) {}

  private secretKey(tokenId: string): string {
    return `${SECRET_KEY_PREFIX}${tokenId}`;
  }

  private async readAll(): Promise<TokenFile> {
    return (await this.storage.readJson<TokenFile>(TOKENS_FILE)) ?? {};
  }

  async issue(participantId: string): Promise<IssuedExternalToken> {
    if (!this.secrets) {
      throw new ConfigError(
        'LEGION_SECRETS_KEY is required to issue external agent tokens and store the runner credential',
      );
    }
    const tokenId = randomUUID();
    const token = `${TOKEN_PREFIX}${tokenId}.${randomBytes(32).toString('base64url')}`;
    const hashed = await hash(token);
    const createdAt = nowIso();
    const secretKey = this.secretKey(tokenId);
    const record: ExternalTokenRecord = {
      tokenId,
      participantId,
      hash: hashed,
      secretKey,
      createdAt,
    };
    await this.secrets.setSecret(participantId, secretKey, token);
    try {
      await this.storage.withLock(TOKENS_FILE, async () => {
        const file = await this.readAll();
        const previous = Object.values(file).filter(
          (entry) => entry.participantId === participantId,
        );
        const next: TokenFile = {};
        for (const entry of Object.values(file)) {
          if (entry.participantId !== participantId) next[entry.tokenId] = entry;
        }
        next[tokenId] = record;
        await this.storage.writeJson(TOKENS_FILE, next);
        for (const old of previous) {
          await this.secrets!.removeSecret(old.participantId, old.secretKey);
        }
      });
    } catch (err) {
      await this.secrets.removeSecret(participantId, secretKey).catch(() => undefined);
      throw err;
    }
    return { tokenId, participantId, token, createdAt };
  }

  async authenticate(token: string): Promise<{ participantId: string; tokenId: string } | null> {
    if (!token.startsWith(TOKEN_PREFIX)) return null;
    const rest = token.slice(TOKEN_PREFIX.length);
    const dot = rest.indexOf('.');
    if (dot <= 0) return null;
    const tokenId = rest.slice(0, dot);
    const file = await this.readAll();
    const record = file[tokenId];
    if (!record) return null;
    try {
      const valid = await verify(record.hash, token);
      return valid ? { participantId: record.participantId, tokenId } : null;
    } catch {
      return null;
    }
  }

  async getToken(participantId: string): Promise<string | null> {
    if (!this.secrets) return null;
    const file = await this.readAll();
    const record = Object.values(file).find((entry) => entry.participantId === participantId);
    if (!record) return null;
    return this.secrets.getSecret(participantId, record.secretKey);
  }

  async revoke(participantId: string): Promise<boolean> {
    let removed: ExternalTokenRecord[] = [];
    await this.storage.withLock(TOKENS_FILE, async () => {
      const file = await this.readAll();
      const next: TokenFile = {};
      for (const entry of Object.values(file)) {
        if (entry.participantId === participantId) removed.push(entry);
        else next[entry.tokenId] = entry;
      }
      await this.storage.writeJson(TOKENS_FILE, next);
    });
    if (this.secrets) {
      for (const record of removed) {
        await this.secrets.removeSecret(record.participantId, record.secretKey);
      }
    }
    return removed.length > 0;
  }
}
```

- [ ] **Step 3: Export the token store and run token tests**

Add `export * from './external/ExternalTokenStore.js';` to `packages/core/src/index.ts`.

Run: `npx vitest run packages/core/src/external/ExternalTokenStore.test.ts packages/core/src/tools/external-agent-tools.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/core/src/external/ExternalTokenStore.ts packages/core/src/external/ExternalTokenStore.test.ts
git commit -m "feat: add external agent token store"
```

---

### Task 4: External session store, turn registry, and prompt builder

**Files:**

- Create: `packages/core/src/external/ExternalSessionStore.ts`
- Create: `packages/core/src/external/ExternalTurnRegistry.ts`
- Create: `packages/core/src/external/prompt.ts`
- Test: `packages/core/src/external/ExternalSessionStore.test.ts`
- Test: `packages/core/src/external/prompt.test.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/src/tools/Tool.ts`
- Modify: `packages/core/src/tools/external-agent-tools.ts`
- Modify: `packages/core/src/tools/management-tools.ts`
- Modify: `packages/core/src/collective/default-participants.ts`

**Interfaces:**

- Produces: `ExternalSessionRecord { adapter; sessionId; lastInboundMessageId; updatedAt }`, `ExternalSessionStore.get/save/delete`, `ExternalTurnRegistry.create/get/validate/markPending/withRunLock/abortParticipant/abortAll/waitForIdle/remove`.
- Produces: `ExternalTurn { turnId; participantId; conversationId; context: ToolContext; paused; pendingApprovals; controller: AbortController }`.
- Produces: `buildExternalTurnPrompt`, `buildApprovalContinuationPrompt`, `externalMcpInstructions`.

- [ ] **Step 1: Implement session store**

`packages/core/src/external/ExternalSessionStore.ts`:

```ts
import type { Storage } from '../storage/Storage.js';
import { nowIso } from '../util/ids.js';

export interface ExternalSessionRecord {
  adapter: string;
  sessionId: string;
  lastInboundMessageId: string;
  updatedAt: string;
}

export class ExternalSessionStore {
  constructor(private readonly storage: Storage) {}

  private key(participantId: string, conversationId: string): string {
    return `external-agents/sessions/${participantId}/${conversationId}.json`;
  }

  async get(participantId: string, conversationId: string): Promise<ExternalSessionRecord | null> {
    return this.storage.readJson<ExternalSessionRecord>(this.key(participantId, conversationId));
  }

  async save(
    participantId: string,
    conversationId: string,
    record: Omit<ExternalSessionRecord, 'updatedAt'>,
  ): Promise<ExternalSessionRecord> {
    const saved: ExternalSessionRecord = { ...record, updatedAt: nowIso() };
    await this.storage.writeJson(this.key(participantId, conversationId), saved);
    return saved;
  }

  async delete(participantId: string, conversationId: string): Promise<void> {
    await this.storage.delete(this.key(participantId, conversationId));
  }
}
```

- [ ] **Step 2: Implement turn registry**

`packages/core/src/external/ExternalTurnRegistry.ts`:

```ts
import type { PendingApproval } from '../auth/PendingApprovalRegistry.js';
import type { ToolContext } from '../tools/Tool.js';
import { withKeyedLock } from '../storage/keyed-lock.js';
import { createId } from '../util/ids.js';

export interface ExternalTurn {
  turnId: string;
  participantId: string;
  conversationId: string;
  context: ToolContext;
  paused: boolean;
  pendingApprovals: PendingApproval[];
  controller: AbortController;
}

export class ExternalTurnRegistry {
  private readonly turns = new Map<string, ExternalTurn>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly idleWaiters = new Set<() => void>();

  create(input: Omit<ExternalTurn, 'turnId' | 'paused' | 'pendingApprovals'>): ExternalTurn {
    const turn: ExternalTurn = {
      ...input,
      turnId: createId('ext-turn'),
      paused: false,
      pendingApprovals: [],
    };
    this.turns.set(turn.turnId, turn);
    return turn;
  }

  get(turnId: string): ExternalTurn | undefined {
    return this.turns.get(turnId);
  }

  markPending(turnId: string, approval: PendingApproval): void {
    const turn = this.turns.get(turnId);
    if (!turn) return;
    turn.paused = true;
    if (!turn.pendingApprovals.some((entry) => entry.approvalId === approval.approvalId)) {
      turn.pendingApprovals.push(approval);
    }
  }

  withRunLock<T>(
    participantId: string,
    conversationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return withKeyedLock(this.locks, `${participantId}:${conversationId}`, operation);
  }

  abortParticipant(participantId: string): void {
    for (const turn of this.turns.values()) {
      if (turn.participantId === participantId) turn.controller.abort();
    }
  }

  abortAll(): void {
    for (const turn of this.turns.values()) turn.controller.abort();
  }

  remove(turnId: string): void {
    this.turns.delete(turnId);
    if (this.turns.size === 0) {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.turns.size === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.add(resolve));
  }
}
```

- [ ] **Step 3: Implement prompt rendering**

`packages/core/src/external/prompt.ts`:

```ts
import type { MessageData, ToolResult } from '@legion-collective/types';
import { formatToolResultForModel } from '@legion-collective/types';

export interface ApprovalContinuationEntry {
  approvalId: string;
  tool: string;
  args: unknown;
  approved: boolean;
  decidedByParticipantId: string;
  decisionMessage?: string;
  result: ToolResult;
}

export function externalMcpInstructions(participantId: string): string {
  return [
    `You are acting as Legion participant '${participantId}'.`,
    'Legion tools are exposed through this MCP server. Use them when they help answer the inbound message.',
    'Your final assistant message is your reply to the inbound message.',
    'Legion delivers new turns by launching this harness session; do not poll for messages.',
  ].join(' ');
}

export function renderLegionMessages(messages: MessageData[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.internal) continue;
    const calls = message.toolCalls?.length
      ? ` tools=[${message.toolCalls.map((call) => `${call.name}#${call.id}`).join(', ')}]`
      : '';
    lines.push(
      `[${message.role}] ${message.senderId} -> ${message.recipientId}${calls}: ${message.content}`,
    );
    for (const toolResult of message.toolResults ?? []) {
      lines.push(
        `  [tool ${toolResult.name}#${toolResult.id}] ${formatToolResultForModel(toolResult.result)}`,
      );
    }
  }
  return lines.join('\n');
}

function promptHeader(participantId: string, conversationId: string): string {
  return [
    `You are acting as Legion participant '${participantId}' in conversation '${conversationId}'.`,
    'Legion tools are available through the configured MCP server named "legion".',
    'Your final assistant message is your reply. Do not attempt to fetch or poll messages.',
  ].join('\n');
}

export function buildExternalTurnPrompt(input: {
  participantId: string;
  conversationId: string;
  history: MessageData[];
  incoming: MessageData;
}): string {
  return [
    promptHeader(input.participantId, input.conversationId),
    '',
    '<legion_history>',
    renderLegionMessages(input.history),
    '</legion_history>',
    '',
    '<current_inbound>',
    `sender: ${input.incoming.senderId}`,
    `recipient: ${input.incoming.recipientId}`,
    `content: ${input.incoming.content}`,
    '</current_inbound>',
  ].join('\n');
}

export function buildApprovalContinuationPrompt(input: {
  participantId: string;
  conversationId: string;
  history: MessageData[];
  entries: ApprovalContinuationEntry[];
}): string {
  const decisions = input.entries
    .map((entry) => {
      const outcome = entry.approved
        ? `approved by ${entry.decidedByParticipantId}`
        : `rejected by ${entry.decidedByParticipantId}${entry.decisionMessage ? `: ${entry.decisionMessage}` : ''}`;
      return [
        `- approvalId=${entry.approvalId} tool=${entry.tool} args=${JSON.stringify(entry.args)}`,
        `  decision: ${outcome}`,
        `  result: ${formatToolResultForModel(entry.result)}`,
      ].join('\n');
    })
    .join('\n');
  return [
    promptHeader(input.participantId, input.conversationId),
    '',
    'Continue the paused turn using these approval decisions and tool results:',
    '<approval_decisions>',
    decisions,
    '</approval_decisions>',
    '',
    '<legion_history>',
    renderLegionMessages(input.history),
    '</legion_history>',
  ].join('\n');
}
```

- [ ] **Step 4: Add tests**

Create `packages/core/src/external/ExternalSessionStore.test.ts`:

```ts
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { ExternalSessionStore } from './ExternalSessionStore.js';

describe('ExternalSessionStore', () => {
  it('persists, loads, and deletes a session mapping keyed by participant and conversation', async () => {
    const store = new ExternalSessionStore(new MemoryStorage());
    await store.save('ext-1', 'conv-1', {
      adapter: 'opencode',
      sessionId: 'ses_1',
      lastInboundMessageId: 'msg-1',
    });
    expect(await store.get('ext-1', 'conv-1')).toMatchObject({
      adapter: 'opencode',
      sessionId: 'ses_1',
      lastInboundMessageId: 'msg-1',
    });
    expect(await store.get('ext-2', 'conv-1')).toBeNull();
    await store.delete('ext-1', 'conv-1');
    expect(await store.get('ext-1', 'conv-1')).toBeNull();
  });
});
```

Create `packages/core/src/external/prompt.test.ts`:

```ts
import {
  buildApprovalContinuationPrompt,
  buildExternalTurnPrompt,
  externalMcpInstructions,
} from './prompt.js';
import type { MessageData } from '@legion-collective/types';

const msg = (
  id: string,
  senderId: string,
  recipientId: string,
  content: string,
  role: 'user' | 'assistant' = 'user',
): MessageData => ({
  id,
  parentId: null,
  conversationId: 'conv-1',
  senderId,
  recipientId,
  role,
  content,
  status: 'active',
  timestamp: '2026-12-18T00:00:00.000Z',
});

describe('external prompt builder', () => {
  it('renders sender/recipient ids, content, and tool results', () => {
    const history = [
      msg('m1', 'alice', 'ext-1', 'hello'),
      {
        ...msg('m2', 'ext-1', 'ext-1', '', 'assistant'),
        toolCalls: [{ id: 'c1', name: 'echo', arguments: {} }],
        toolResults: [
          { id: 'c1', name: 'echo', result: { status: 'success', data: { ok: true } } },
        ],
      },
    ];
    const prompt = buildExternalTurnPrompt({
      participantId: 'ext-1',
      conversationId: 'conv-1',
      history,
      incoming: history[0],
    });
    expect(prompt).toContain('[user] alice -> ext-1: hello');
    expect(prompt).toContain('[tool echo#c1] {"status":"success","data":{"ok":true}}');
    expect(prompt).toContain('<current_inbound>');
  });

  it('renders approval decisions and results in the continuation prompt', () => {
    const prompt = buildApprovalContinuationPrompt({
      participantId: 'ext-1',
      conversationId: 'conv-1',
      history: [],
      entries: [
        {
          approvalId: 'appr-1',
          tool: 'file_write',
          args: { path: 'a.txt' },
          approved: true,
          decidedByParticipantId: 'operator',
          result: { status: 'success', data: { written: true } },
        },
      ],
    });
    expect(prompt).toContain('approvalId=appr-1');
    expect(prompt).toContain('approved by operator');
    expect(prompt).toContain('{"status":"success","data":{"written":true}}');
  });

  it('tells the harness not to poll for messages', () => {
    expect(externalMcpInstructions('ext-1')).toContain('do not poll');
  });
});
```

- [ ] **Step 5: Wire turn abort hooks and token management tools**

In `packages/core/src/tools/Tool.ts` add `import type { ExternalTurnRegistry } from '../external/ExternalTurnRegistry.js';` and add `externalTurns?: ExternalTurnRegistry;` to `ToolContext`.

In `packages/core/src/tools/external-agent-tools.ts` add `import { ExternalTokenStore } from '../external/ExternalTokenStore.js';` and add:

```ts
export const issueExternalAgentTokenTool: Tool = {
  name: 'issue_external_agent_token',
  description:
    'Issue or rotate an external participant bearer token. Returns the plaintext token once.',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  async execute(args, context): Promise<ToolResult> {
    try {
      const { id } = args as { id: string };
      const collective = requireCollective(context);
      const participant = collective.get(id);
      if (!participant || participant.type !== 'external')
        throw new Error(`External participant not found: ${id}`);
      if ((participant.status ?? 'active') !== 'active')
        throw new Error(`Participant '${id}' is retired`);
      const issued = await new ExternalTokenStore(context.storage, context.secretStore).issue(id);
      return { status: 'success', data: issued };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const revokeExternalAgentTokenTool: Tool = {
  name: 'revoke_external_agent_token',
  description: 'Revoke the active bearer token for an external participant and abort active turns.',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  async execute(args, context): Promise<ToolResult> {
    try {
      const { id } = args as { id: string };
      const collective = requireCollective(context);
      const participant = collective.get(id);
      if (!participant || participant.type !== 'external')
        throw new Error(`External participant not found: ${id}`);
      const revoked = await new ExternalTokenStore(context.storage, context.secretStore).revoke(id);
      context.externalTurns?.abortParticipant(id);
      return { status: 'success', data: { participantId: id, revoked } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

externalAgentTools.push(issueExternalAgentTokenTool, revokeExternalAgentTokenTool);
```

In `packages/core/src/tools/management-tools.ts`, in `retireAgentTool` before returning success add:

```ts
if (participant.type === 'external') context.externalTurns?.abortParticipant(id);
```

In `packages/core/src/collective/default-participants.ts` add to `MANAGEMENT_TOOLS`:

```ts
  'issue_external_agent_token',
  'revoke_external_agent_token',
```

- [ ] **Step 6: Export the session/turn/prompt primitives and run tests**

Add to `packages/core/src/index.ts`:

```ts
export * from './external/ExternalSessionStore.js';
export * from './external/ExternalTurnRegistry.js';
export * from './external/prompt.js';
```

Run: `npx vitest run packages/core/src/external/ExternalSessionStore.test.ts packages/core/src/external/prompt.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/external/ExternalSessionStore.ts packages/core/src/external/ExternalTurnRegistry.ts packages/core/src/external/prompt.ts packages/core/src/external/ExternalSessionStore.test.ts packages/core/src/external/prompt.test.ts packages/core/src/index.ts packages/core/src/tools/Tool.ts packages/core/src/tools/external-agent-tools.ts packages/core/src/tools/management-tools.ts packages/core/src/collective/default-participants.ts
git commit -m "feat: add external session, turn, prompt, and token tool primitives"
```

---

### Task 5: Harness contracts, adapter registry, and host process runner

**Files:**

- Create: `packages/core/src/external/Harness.ts`
- Create: `packages/runtime/src/external/HostHarnessProcessRunner.ts`
- Test: `packages/runtime/src/external/HostHarnessProcessRunner.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**

- Produces: `HarnessTurnRequest`, `HarnessTurnResult`, `HarnessAdapter`, `HarnessAdapterRegistry`, `HarnessProcessSpec`, `HarnessProcessResult`, `HarnessProcessRunner`, `HarnessTurnError`, `HarnessFailure`.
- `HarnessTurnRequest` contains `{ participant, conversationId, sessionId?, prompt, cwd, mcp: { url, token, conversationId, turnId }, signal }`.
- `HarnessProcessRunner.run(spec)` returns `{ exitCode, signal, stdout, stderr, timedOut, aborted, outputLimitExceeded }` or throws a spawn failure.

- [ ] **Step 1: Define harness contracts**

`packages/core/src/external/Harness.ts`:

```ts
import type { ExternalConfig, ExternalHarnessConfig, MessageUsage } from '@legion-collective/types';
import { LegionError } from '../errors/LegionError.js';

export type HarnessFailure =
  | 'unknown_adapter'
  | 'invalid_config'
  | 'spawn_failed'
  | 'process_failed'
  | 'invalid_output'
  | 'empty_output'
  | 'timeout'
  | 'cancelled'
  | 'session_not_found'
  | 'token_unavailable';

export class HarnessTurnError extends LegionError {
  constructor(
    message: string,
    readonly failure: HarnessFailure,
  ) {
    super(message, `EXTERNAL_${failure.toUpperCase()}`);
    this.name = 'HarnessTurnError';
  }
}

export interface HarnessTurnRequest {
  participant: ExternalConfig;
  conversationId: string;
  sessionId?: string;
  prompt: string;
  cwd: string;
  mcp: {
    url: string;
    token: string;
    conversationId: string;
    turnId: string;
  };
  signal: AbortSignal;
}

export interface HarnessTurnResult {
  text: string;
  sessionId: string;
  usage?: MessageUsage;
}

export interface HarnessAdapter {
  readonly id: string;
  validateConfig(config: ExternalHarnessConfig): void;
  run(request: HarnessTurnRequest): Promise<HarnessTurnResult>;
}

export class HarnessAdapterRegistry {
  private adapters = new Map<string, HarnessAdapter>();

  register(adapter: HarnessAdapter): void {
    if (this.adapters.has(adapter.id))
      throw new Error(`Harness adapter already registered: ${adapter.id}`);
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): HarnessAdapter | undefined {
    return this.adapters.get(id);
  }

  require(id: string): HarnessAdapter {
    const adapter = this.get(id);
    if (!adapter) throw new HarnessTurnError(`Unknown harness adapter: ${id}`, 'unknown_adapter');
    return adapter;
  }
}

export interface HarnessProcessSpec {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  signal: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface HarnessProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  outputLimitExceeded: boolean;
}

export interface HarnessProcessRunner {
  run(spec: HarnessProcessSpec): Promise<HarnessProcessResult>;
}
```

- [ ] **Step 2: Implement host process runner**

`packages/runtime/src/external/HostHarnessProcessRunner.ts`:

```ts
import { spawn } from 'node:child_process';
import { HarnessTurnError } from '@legion-collective/core';
import type {
  HarnessProcessResult,
  HarnessProcessRunner,
  HarnessProcessSpec,
} from '@legion-collective/core';

export class HostHarnessProcessRunner implements HarnessProcessRunner {
  async run(spec: HarnessProcessSpec): Promise<HarnessProcessResult> {
    const maxOutputBytes = spec.maxOutputBytes ?? 1024 * 1024;
    return await new Promise<HarnessProcessResult>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let outputLimitExceeded = false;
      let timer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });

      const terminateTree = () => {
        if (!child.pid) return;
        if (process.platform !== 'win32') {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {
            child.kill('SIGTERM');
          }
        } else {
          child.kill('SIGTERM');
        }
        killTimer = setTimeout(() => {
          if (settled || !child.pid) return;
          if (process.platform !== 'win32') {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          } else {
            child.kill('SIGKILL');
          }
        }, 2000);
        killTimer.unref?.();
      };

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        spec.signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        if (settled) return;
        aborted = true;
        terminateTree();
      };

      if (spec.signal.aborted) onAbort();
      else spec.signal.addEventListener('abort', onAbort, { once: true });

      if (spec.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          terminateTree();
        }, spec.timeoutMs);
      }

      child.stdout.on('data', (chunk: Buffer) => {
        if (outputLimitExceeded) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxOutputBytes) {
          outputLimitExceeded = true;
          terminateTree();
          return;
        }
        stdout.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (outputLimitExceeded) return;
        stderrBytes += chunk.length;
        if (stderrBytes > maxOutputBytes) {
          outputLimitExceeded = true;
          terminateTree();
          return;
        }
        stderr.push(chunk);
      });
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new HarnessTurnError(
            `Failed to spawn harness '${spec.command}': ${err.message}`,
            'spawn_failed',
          ),
        );
      });
      child.once('close', (exitCode, signal) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          timedOut,
          aborted,
          outputLimitExceeded,
        });
      });
    });
  }
}
```

- [ ] **Step 3: Test process runner**

Create `packages/runtime/src/external/HostHarnessProcessRunner.test.ts`:

```ts
import { HostHarnessProcessRunner } from './HostHarnessProcessRunner.js';

describe('HostHarnessProcessRunner', () => {
  it('captures stdout/stderr and exit code', async () => {
    const runner = new HostHarnessProcessRunner();
    const result = await runner.run({
      command: process.execPath,
      args: ['-e', 'console.log("out"); console.error("err");'],
      cwd: process.cwd(),
      signal: new AbortController().signal,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('out');
    expect(result.stderr.trim()).toBe('err');
  });

  it('kills the process tree on timeout', async () => {
    const runner = new HostHarnessProcessRunner();
    const result = await runner.run({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 25,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode === null || result.signal !== null).toBe(true);
  });

  it('reports spawn failure as a typed error', async () => {
    const runner = new HostHarnessProcessRunner();
    await expect(
      runner.run({
        command: '/definitely/missing/harness',
        args: [],
        cwd: process.cwd(),
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ failure: 'spawn_failed' });
  });
});
```

- [ ] **Step 4: Export harness contracts and run tests**

Add `export * from './external/Harness.js';` to `packages/core/src/index.ts`.

Run: `npx vitest run packages/runtime/src/external/HostHarnessProcessRunner.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/external/Harness.ts packages/core/src/index.ts packages/runtime/src/external/HostHarnessProcessRunner.ts packages/runtime/src/external/HostHarnessProcessRunner.test.ts
git commit -m "feat: add harness contracts and host process runner"
```

---

### Task 6: OpenCode and Claude Code adapters

**Files:**

- Create: `packages/runtime/src/external/adapter-utils.ts`
- Create: `packages/runtime/src/external/OpenCodeHarnessAdapter.ts`
- Create: `packages/runtime/src/external/ClaudeCodeHarnessAdapter.ts`
- Test: `packages/runtime/src/external/OpenCodeHarnessAdapter.test.ts`
- Test: `packages/runtime/src/external/ClaudeCodeHarnessAdapter.test.ts`
- Modify: `packages/runtime/src/index.ts`

**Interfaces:**

- Consumes: `HarnessAdapter`, `HarnessProcessRunner`, `HarnessTurnRequest`, `HarnessTurnResult`.
- Produces: `OpenCodeHarnessAdapter` id `'opencode'`, default command `'opencode'`; `ClaudeCodeHarnessAdapter` id `'claude-code'`, default command `'claude'`.
- Config injection: OpenCode uses `OPENCODE_CONFIG` pointing at a `0600` temp JSON file with `mcp.servers.legion` remote config (`oauth: false`, explicit headers). Claude uses `--mcp-config` with `mcpServers.legion` HTTP server and explicit headers. Headers include `Authorization: Bearer <token>`, `X-Legion-Conversation-Id`, `X-Legion-Turn-Id`.

- [ ] **Step 1: Add adapter utilities**

`packages/runtime/src/external/adapter-utils.ts`:

```ts
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessTurnError } from '@legion-collective/core';
import type { HarnessFailure, HarnessProcessResult, MessageUsage } from '@legion-collective/core';

export interface PrivateConfig {
  path: string;
  cleanup: () => Promise<void>;
}

export async function writePrivateConfig(prefix: string, content: unknown): Promise<PrivateConfig> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify(content, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(path, 0o600);
  return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export function parseJsonLines(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('event is not an object');
      }
      events.push(value as Record<string, unknown>);
    } catch {
      throw new HarnessTurnError('Harness produced invalid JSON output', 'invalid_output');
    }
  }
  return events;
}

export function redact(text: string, token: string): string {
  return token === '' ? text : text.split(token).join('[redacted]');
}

export function throwForProcessFailure(
  result: HarnessProcessResult,
  sessionId: string | undefined,
  label: string,
  token: string,
): void {
  const output = redact(`${result.stdout}\n${result.stderr}`, token);
  if (result.timedOut) throw new HarnessTurnError(`Harness '${label}' timed out`, 'timeout');
  if (result.aborted) throw new HarnessTurnError(`Harness '${label}' was cancelled`, 'cancelled');
  if (result.outputLimitExceeded) {
    throw new HarnessTurnError(`Harness '${label}' exceeded the output limit`, 'invalid_output');
  }
  if (result.exitCode !== 0) {
    if (sessionId && /session.*not found|no conversation found|unknown session/i.test(output)) {
      throw new HarnessTurnError(
        `Harness '${label}' session not found: ${sessionId}`,
        'session_not_found',
      );
    }
    const detail = output.trim().slice(0, 2000) || `exit code ${result.exitCode ?? 'unknown'}`;
    throw new HarnessTurnError(`Harness '${label}' failed: ${detail}`, 'process_failed');
  }
}

export function parseExtraArgs(options: Record<string, unknown> | undefined): string[] {
  const extra = options?.extraArgs;
  if (extra === undefined) return [];
  if (!Array.isArray(extra) || extra.some((value) => typeof value !== 'string')) {
    throw new HarnessTurnError(
      'harness.options.extraArgs must be an array of strings',
      'invalid_config',
    );
  }
  return [...extra];
}

export function normalizeUsage(
  raw: unknown,
  defaults: { modelId: string; providerId: string; cost?: number },
): MessageUsage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const cache = (value.cache ?? {}) as Record<string, unknown>;
  const num = (candidate: unknown): number | undefined =>
    typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : undefined;
  const input = num(value.input) ?? num(value.input_tokens);
  const output = num(value.output) ?? num(value.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  return {
    input,
    output,
    reasoning: num(value.reasoning) ?? 0,
    cache: {
      read: num(cache.read) ?? num(value.cache_read_input_tokens) ?? 0,
      write: num(cache.write) ?? num(value.cache_creation_input_tokens) ?? 0,
    },
    cost: num(value.cost) ?? defaults.cost ?? 0,
    modelId: typeof value.modelId === 'string' ? value.modelId : defaults.modelId,
    providerId: typeof value.providerId === 'string' ? value.providerId : defaults.providerId,
  };
}
```

- [ ] **Step 2: Implement OpenCode adapter**

`packages/runtime/src/external/OpenCodeHarnessAdapter.ts`:

```ts
import type {
  ExternalHarnessConfig,
  HarnessAdapter,
  HarnessProcessRunner,
  HarnessTurnRequest,
  HarnessTurnResult,
} from '@legion-collective/core';
import { HarnessTurnError } from '@legion-collective/core';
import {
  normalizeUsage,
  parseExtraArgs,
  parseJsonLines,
  throwForProcessFailure,
  writePrivateConfig,
} from './adapter-utils.js';

export class OpenCodeHarnessAdapter implements HarnessAdapter {
  readonly id = 'opencode';

  constructor(private readonly runner: HarnessProcessRunner) {}

  validateConfig(config: ExternalHarnessConfig): void {
    if (typeof config.adapter !== 'string' || config.adapter.trim() === '') {
      throw new HarnessTurnError('external.harness.adapter is required', 'invalid_config');
    }
    if (config.command !== undefined && config.command.trim() === '') {
      throw new HarnessTurnError('external.harness.command must be non-empty', 'invalid_config');
    }
    parseExtraArgs(config.options);
  }

  async run(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    this.validateConfig(request.participant.harness);
    const config = request.participant.harness;
    const extraArgs = parseExtraArgs(config.options);
    const command = config.command ?? 'opencode';
    const modelId = config.model ?? 'opencode';
    const providerId = modelId.includes('/') ? modelId.split('/')[0] : 'opencode';
    const resolvedModelId = modelId.includes('/')
      ? modelId.slice(modelId.indexOf('/') + 1)
      : modelId;
    const mcpConfig = await writePrivateConfig('legion-opencode-', {
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        servers: {
          legion: {
            type: 'remote',
            url: request.mcp.url,
            oauth: false,
            headers: {
              Authorization: `Bearer ${request.mcp.token}`,
              'X-Legion-Conversation-Id': request.mcp.conversationId,
              'X-Legion-Turn-Id': request.mcp.turnId,
            },
          },
        },
      },
    });
    const args = ['run', '--format', 'json'];
    if (config.model) args.push('--model', config.model);
    if (request.sessionId) args.push('--session', request.sessionId);
    args.push(...extraArgs, '--prompt', request.prompt);
    try {
      const result = await this.runner.run({
        command,
        args,
        cwd: request.cwd,
        env: { OPENCODE_CONFIG: mcpConfig.path },
        signal: request.signal,
        timeoutMs: config.timeoutMs,
      });
      throwForProcessFailure(result, request.sessionId, 'opencode', request.mcp.token);
      const events = parseJsonLines(result.stdout);
      let sessionId = request.sessionId;
      const text: string[] = [];
      let usage: HarnessTurnResult['usage'];
      for (const event of events) {
        if (typeof event.sessionID === 'string' && event.sessionID !== '')
          sessionId = event.sessionID;
        const part =
          typeof event.part === 'object' && event.part !== null
            ? (event.part as Record<string, unknown>)
            : undefined;
        if (event.type === 'text' && part?.type === 'text' && typeof part.text === 'string') {
          text.push(part.text);
        }
        const rawUsage = (part as Record<string, unknown> | undefined)?.usage ?? event.usage;
        const parsed = normalizeUsage(rawUsage, { modelId: resolvedModelId, providerId });
        if (parsed) usage = parsed;
      }
      if (!sessionId)
        throw new HarnessTurnError(
          'OpenCode output did not include a session id',
          'invalid_output',
        );
      const content = text.join('');
      if (content.trim() === '')
        throw new HarnessTurnError('OpenCode returned an empty response', 'empty_output');
      return { text: content, sessionId, ...(usage ? { usage } : {}) };
    } finally {
      await mcpConfig.cleanup();
    }
  }
}
```

- [ ] **Step 3: Implement Claude Code adapter**

`packages/runtime/src/external/ClaudeCodeHarnessAdapter.ts`:

```ts
import type {
  ExternalHarnessConfig,
  HarnessAdapter,
  HarnessProcessRunner,
  HarnessTurnRequest,
  HarnessTurnResult,
} from '@legion-collective/core';
import { HarnessTurnError } from '@legion-collective/core';
import {
  normalizeUsage,
  parseExtraArgs,
  parseJsonLines,
  redact,
  throwForProcessFailure,
  writePrivateConfig,
} from './adapter-utils.js';

export class ClaudeCodeHarnessAdapter implements HarnessAdapter {
  readonly id = 'claude-code';

  constructor(private readonly runner: HarnessProcessRunner) {}

  validateConfig(config: ExternalHarnessConfig): void {
    if (typeof config.adapter !== 'string' || config.adapter.trim() === '') {
      throw new HarnessTurnError('external.harness.adapter is required', 'invalid_config');
    }
    if (config.command !== undefined && config.command.trim() === '') {
      throw new HarnessTurnError('external.harness.command must be non-empty', 'invalid_config');
    }
    parseExtraArgs(config.options);
  }

  async run(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    this.validateConfig(request.participant.harness);
    const config = request.participant.harness;
    const extraArgs = parseExtraArgs(config.options);
    const command = config.command ?? 'claude';
    const mcpConfig = await writePrivateConfig('legion-claude-', {
      mcpServers: {
        legion: {
          type: 'http',
          url: request.mcp.url,
          headers: {
            Authorization: `Bearer ${request.mcp.token}`,
            'X-Legion-Conversation-Id': request.mcp.conversationId,
            'X-Legion-Turn-Id': request.mcp.turnId,
          },
        },
      },
    });
    const args = [
      '-p',
      request.prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--mcp-config',
      mcpConfig.path,
      '--strict-mcp-config',
      '--allowedTools',
      'mcp__legion__*',
      '--permission-mode',
      'dontAsk',
    ];
    if (config.model) args.push('--model', config.model);
    if (request.sessionId) args.push('--resume', request.sessionId);
    args.push(...extraArgs);
    try {
      const result = await this.runner.run({
        command,
        args,
        cwd: request.cwd,
        signal: request.signal,
        timeoutMs: config.timeoutMs,
      });
      throwForProcessFailure(result, request.sessionId, 'claude-code', request.mcp.token);
      const events = parseJsonLines(result.stdout);
      const final = [...events].reverse().find((event) => event.type === 'result');
      if (!final)
        throw new HarnessTurnError(
          'Claude Code output did not include a result event',
          'invalid_output',
        );
      const sessionId = typeof final.session_id === 'string' ? final.session_id : request.sessionId;
      if (!sessionId)
        throw new HarnessTurnError(
          'Claude Code output did not include a session id',
          'invalid_output',
        );
      if (final.is_error === true) {
        const errorText = redact(
          String(final.result ?? 'Claude Code returned an error'),
          request.mcp.token,
        );
        throw new HarnessTurnError(`Harness 'claude-code' failed: ${errorText}`, 'process_failed');
      }
      const text = typeof final.result === 'string' ? final.result : '';
      if (text.trim() === '')
        throw new HarnessTurnError('Claude Code returned an empty response', 'empty_output');
      const usage = normalizeUsage(final.usage, {
        modelId: config.model ?? 'claude',
        providerId: 'anthropic',
        cost: typeof final.total_cost_usd === 'number' ? final.total_cost_usd : undefined,
      });
      return { text, sessionId, ...(usage ? { usage } : {}) };
    } finally {
      await mcpConfig.cleanup();
    }
  }
}
```

- [ ] **Step 4: Add adapter fixture tests**

Create `packages/runtime/src/external/OpenCodeHarnessAdapter.test.ts`:

```ts
import { chmod, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostHarnessProcessRunner } from './HostHarnessProcessRunner.js';
import { OpenCodeHarnessAdapter } from './OpenCodeHarnessAdapter.js';
import type { ExternalConfig } from '@legion-collective/types';
import type { HarnessTurnRequest } from '@legion-collective/core';

async function fixture(dir: string, body: string): Promise<string> {
  const path = join(dir, 'fake-opencode.mjs');
  await writeFile(path, `#!/usr/bin/env node\n${body}`, 'utf8');
  await chmod(path, 0o755);
  return path;
}

const request = (command: string): HarnessTurnRequest => ({
  participant: {
    id: 'ext-1',
    name: 'Ext',
    type: 'external',
    tools: {},
    harness: { adapter: 'opencode', command, model: 'provider/model', timeoutMs: 5000 },
  } as ExternalConfig,
  conversationId: 'conv-1',
  sessionId: 'ses_old',
  prompt: 'hello',
  cwd: process.cwd(),
  mcp: {
    url: 'http://127.0.0.1:3000/mcp',
    token: 'secret-token',
    conversationId: 'conv-1',
    turnId: 'turn-1',
  },
  signal: new AbortController().signal,
});

describe('OpenCodeHarnessAdapter', () => {
  it('injects private MCP config, resumes sessions, parses output/usage, and deletes config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opencode-fixture-'));
    const observe = join(dir, 'observe.json');
    try {
      const command = await fixture(
        dir,
        `
        const fs = require('node:fs');
        const args = process.argv.slice(2);
        const configPath = process.env.OPENCODE_CONFIG;
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        fs.writeFileSync(${JSON.stringify(observe)}, JSON.stringify({ args, configPath, config, argv: args }));
        console.log(JSON.stringify({ type: 'text', sessionID: 'ses_new', part: { type: 'text', text: 'opencode reply' } }));
        console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_new', part: { type: 'step_finish', usage: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 }, cost: 0.01, modelId: 'model', providerId: 'provider' } } }));
      `,
      );
      const adapter = new OpenCodeHarnessAdapter(new HostHarnessProcessRunner());
      const result = await adapter.run(request(command));
      expect(result).toEqual({
        text: 'opencode reply',
        sessionId: 'ses_new',
        usage: {
          input: 10,
          output: 2,
          reasoning: 0,
          cache: { read: 0, write: 0 },
          cost: 0.01,
          modelId: 'model',
          providerId: 'provider',
        },
      });
      const seen = JSON.parse(await readFile(observe, 'utf8')) as {
        args: string[];
        configPath: string;
        config: any;
      };
      expect(seen.args).toContain('--session');
      expect(seen.args).toContain('ses_old');
      expect(seen.config.mcp.servers.legion.url).toBe('http://127.0.0.1:3000/mcp');
      expect(seen.config.mcp.servers.legion.oauth).toBe(false);
      expect(seen.config.mcp.servers.legion.headers.Authorization).toBe('Bearer secret-token');
      expect(seen.args.join(' ')).not.toContain('secret-token');
      await expect(access(seen.configPath)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('maps a missing session to session_not_found', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opencode-fixture-'));
    try {
      const command = await fixture(
        dir,
        `console.error('Session not found: ses_old'); process.exit(1);`,
      );
      const adapter = new OpenCodeHarnessAdapter(new HostHarnessProcessRunner());
      await expect(adapter.run(request(command))).rejects.toMatchObject({
        failure: 'session_not_found',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
```

Create `packages/runtime/src/external/ClaudeCodeHarnessAdapter.test.ts`:

```ts
import { chmod, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostHarnessProcessRunner } from './HostHarnessProcessRunner.js';
import { ClaudeCodeHarnessAdapter } from './ClaudeCodeHarnessAdapter.js';
import type { ExternalConfig } from '@legion-collective/types';
import type { HarnessTurnRequest } from '@legion-collective/core';

async function fixture(dir: string, body: string): Promise<string> {
  const path = join(dir, 'fake-claude.mjs');
  await writeFile(path, `#!/usr/bin/env node\n${body}`, 'utf8');
  await chmod(path, 0o755);
  return path;
}

const request = (command: string): HarnessTurnRequest => ({
  participant: {
    id: 'ext-1',
    name: 'Ext',
    type: 'external',
    tools: {},
    harness: { adapter: 'claude-code', command, model: 'sonnet', timeoutMs: 5000 },
  } as ExternalConfig,
  conversationId: 'conv-1',
  prompt: 'hello',
  cwd: process.cwd(),
  mcp: {
    url: 'http://127.0.0.1:3000/mcp',
    token: 'secret-token',
    conversationId: 'conv-1',
    turnId: 'turn-1',
  },
  signal: new AbortController().signal,
});

describe('ClaudeCodeHarnessAdapter', () => {
  it('writes a private --mcp-config, parses stream-json, and deletes config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-fixture-'));
    const observe = join(dir, 'observe.json');
    try {
      const command = await fixture(
        dir,
        `
        const fs = require('node:fs');
        const args = process.argv.slice(2);
        const i = args.indexOf('--mcp-config');
        const configPath = args[i + 1];
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        fs.writeFileSync(${JSON.stringify(observe)}, JSON.stringify({ args, configPath, config }));
        console.log(JSON.stringify({ type: 'system', session_id: 'claude-session' }));
        console.log(JSON.stringify({ type: 'result', session_id: 'claude-session', result: 'claude reply', is_error: false, usage: { input_tokens: 9, output_tokens: 3 }, total_cost_usd: 0.02 }));
      `,
      );
      const adapter = new ClaudeCodeHarnessAdapter(new HostHarnessProcessRunner());
      const result = await adapter.run(request(command));
      expect(result).toEqual({
        text: 'claude reply',
        sessionId: 'claude-session',
        usage: {
          input: 9,
          output: 3,
          reasoning: 0,
          cache: { read: 0, write: 0 },
          cost: 0.02,
          modelId: 'sonnet',
          providerId: 'anthropic',
        },
      });
      const seen = JSON.parse(await readFile(observe, 'utf8')) as {
        args: string[];
        configPath: string;
        config: any;
      };
      expect(seen.args).toContain('--mcp-config');
      expect(seen.args).toContain('--output-format');
      expect(seen.args).toContain('stream-json');
      expect(seen.args).toContain('--allowedTools');
      expect(seen.config.mcpServers.legion.url).toBe('http://127.0.0.1:3000/mcp');
      expect(seen.config.mcpServers.legion.headers.Authorization).toBe('Bearer secret-token');
      expect(seen.args.join(' ')).not.toContain('secret-token');
      await expect(access(seen.configPath)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('passes --resume when a session id is supplied', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-fixture-'));
    const observe = join(dir, 'observe.json');
    try {
      const command = await fixture(
        dir,
        `
        const fs = require('node:fs');
        fs.writeFileSync(${JSON.stringify(observe)}, JSON.stringify(process.argv.slice(2)));
        console.log(JSON.stringify({ type: 'result', session_id: 'claude-session', result: 'ok', is_error: false }));
      `,
      );
      const adapter = new ClaudeCodeHarnessAdapter(new HostHarnessProcessRunner());
      const req = request(command);
      await adapter.run({ ...req, sessionId: 'claude-session' });
      const args = JSON.parse(await readFile(observe, 'utf8')) as string[];
      expect(args[args.indexOf('--resume') + 1]).toBe('claude-session');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
```

- [ ] **Step 5: Export adapters and run tests**

In `packages/runtime/src/index.ts` export:

```ts
export { HostHarnessProcessRunner } from './external/HostHarnessProcessRunner.js';
export { OpenCodeHarnessAdapter } from './external/OpenCodeHarnessAdapter.js';
export { ClaudeCodeHarnessAdapter } from './external/ClaudeCodeHarnessAdapter.js';
```

Run: `npx vitest run packages/runtime/src/external/OpenCodeHarnessAdapter.test.ts packages/runtime/src/external/ClaudeCodeHarnessAdapter.test.ts`
Expected: PASS.

- [ ] **Step 6: Add SDK dependency to runtime package**

In `packages/runtime/package.json` add `"@modelcontextprotocol/sdk": "^1.32.0"` to `dependencies`. Run `npm install --package-lock-only` if lockfile needs the runtime workspace dependency entry.

- [ ] **Step 7: Commit**

```bash
git add packages/runtime/src/external/adapter-utils.ts packages/runtime/src/external/OpenCodeHarnessAdapter.ts packages/runtime/src/external/ClaudeCodeHarnessAdapter.ts packages/runtime/src/external/OpenCodeHarnessAdapter.test.ts packages/runtime/src/external/ClaudeCodeHarnessAdapter.test.ts packages/runtime/src/index.ts packages/runtime/package.json package-lock.json
git commit -m "feat: add OpenCode and Claude Code harness adapters"
```

---

### Task 7: ExternalAgentRuntime turns, sessions, branch reset, and approval continuation

**Files:**

- Create: `packages/core/src/runtime/ExternalAgentRuntime.ts`
- Modify: `packages/core/src/external/ExternalTurnRegistry.ts` (add lookup helper)
- Test: `packages/core/src/runtime/ExternalAgentRuntime.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**

- Consumes: `HarnessAdapterRegistry`, `ExternalSessionStore`, `ExternalTokenStore.getToken`, `ExternalTurnRegistry`, `ToolCallGateway`, prompt helpers, `findPendingToolTurn`.
- Produces: `ExternalAgentRuntime` implementing `Runtime`.
- Normal turn: one adapter call, saves session mapping on success or pending approval, returns `response` or `pending_approval`.
- Approval continuation: finds the last pending tool turn, returns `pending_approval` if decisions are missing, otherwise re-authorizes/executes every approved call through `ToolCallGateway.executeApproved`, updates the persisted turn’s tool results in place, then launches one continuation harness turn resuming the session.

- [ ] **Step 1: Add turn lookup helper**

In `ExternalTurnRegistry.ts` add:

```ts
findByParticipantConversation(
  participantId: string,
  conversationId: string,
): ExternalTurn | undefined {
  for (const turn of this.turns.values()) {
    if (turn.participantId === participantId && turn.conversationId === conversationId) return turn;
  }
  return undefined;
}
```

- [ ] **Step 2: Implement ExternalAgentRuntime**

`packages/core/src/runtime/ExternalAgentRuntime.ts`:

```ts
import type { ExternalConfig, MessageData, ToolCallResult } from '@legion-collective/types';
import type {
  HarnessAdapter,
  HarnessAdapterRegistry,
  HarnessTurnResult,
} from '../external/Harness.js';
import { HarnessTurnError } from '../external/Harness.js';
import type {
  ExternalSessionRecord,
  ExternalSessionStore,
} from '../external/ExternalSessionStore.js';
import type { ExternalTurn, ExternalTurnRegistry } from '../external/ExternalTurnRegistry.js';
import type { ExternalTokenStore } from '../external/ExternalTokenStore.js';
import {
  buildApprovalContinuationPrompt,
  buildExternalTurnPrompt,
  type ApprovalContinuationEntry,
} from '../external/prompt.js';
import { findPendingToolTurn } from '../conversation/conversation-ops.js';
import type { PendingApproval } from '../auth/PendingApprovalRegistry.js';
import type { ToolCallGateway } from '../tools/ToolCallGateway.js';
import type { Runtime, RuntimeContext, RuntimeResult } from './Runtime.js';

export interface ExternalAgentRuntimeDeps {
  adapters: HarnessAdapterRegistry;
  sessions: ExternalSessionStore;
  tokens: Pick<ExternalTokenStore, 'getToken'>;
  turns: ExternalTurnRegistry;
  gateway: ToolCallGateway;
  mcpUrl: string;
}

function isAncestor(
  messages: Record<string, MessageData>,
  ancestorId: string,
  descendantId: string,
): boolean {
  let cursor: string | null | undefined = descendantId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === ancestorId) return true;
    if (seen.has(cursor)) return false;
    seen.add(cursor);
    cursor = messages[cursor]?.parentId ?? null;
  }
  return false;
}

function argsObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pendingTurnResults(approvals: PendingApproval[]): ToolCallResult[] {
  return approvals.map((approval) => ({
    id: approval.approvalId,
    name: approval.tool,
    result: { status: 'pending_approval', approvalId: approval.approvalId },
  }));
}

export class ExternalAgentRuntime implements Runtime {
  constructor(
    private readonly participantId: string,
    private readonly deps: ExternalAgentRuntimeDeps,
  ) {}

  async handle(incoming: MessageData, context: RuntimeContext): Promise<RuntimeResult> {
    const participant = context.collective.getOrThrow(this.participantId);
    if (participant.type !== 'external') {
      throw new HarnessTurnError(
        `Participant '${this.participantId}' is not external`,
        'invalid_config',
      );
    }
    const config = participant as ExternalConfig;
    if ((participant.status ?? 'active') !== 'active') {
      throw new HarnessTurnError(
        `Participant '${this.participantId}' is retired`,
        'invalid_config',
      );
    }
    const adapter = this.deps.adapters.require(config.harness.adapter);
    adapter.validateConfig(config.harness);
    await context.conversation.reload();
    const pendingTurn = findPendingToolTurn(context.conversation.activeChain, this.participantId);
    if (pendingTurn) {
      return await this.continueApprovedTurn(incoming, pendingTurn, context, config, adapter);
    }
    return await this.runNormalTurn(incoming, context, config, adapter);
  }

  private async runNormalTurn(
    incoming: MessageData,
    context: RuntimeContext,
    config: ExternalConfig,
    adapter: HarnessAdapter,
  ): Promise<RuntimeResult> {
    const token = await this.deps.tokens.getToken(this.participantId);
    if (!token) {
      throw new HarnessTurnError(
        `External agent '${this.participantId}' has no active token`,
        'token_unavailable',
      );
    }
    return await this.deps.turns.withRunLock(
      this.participantId,
      context.conversationId,
      async () => {
        await context.conversation.reload();
        const activeChain = context.conversation.activeChain;
        let record = await this.deps.sessions.get(this.participantId, context.conversationId);
        const resumable =
          record &&
          isAncestor(context.conversation.data.messages, record.lastInboundMessageId, incoming.id);
        if (record && !resumable) {
          await this.deps.sessions.delete(this.participantId, context.conversationId);
          record = null;
        }
        const incomingIndex = activeChain.findIndex((message) => message.id === incoming.id);
        const freshHistory = activeChain.slice(
          0,
          incomingIndex >= 0 ? incomingIndex + 1 : activeChain.length,
        );
        const history = record
          ? activeChain
              .slice(
                activeChain.findIndex((message) => message.id === record!.lastInboundMessageId) + 1,
              )
              .filter((message) => message.id !== incoming.id)
          : freshHistory;
        const prompt = buildExternalTurnPrompt({
          participantId: this.participantId,
          conversationId: context.conversationId,
          history,
          incoming,
        });
        const freshPrompt = buildExternalTurnPrompt({
          participantId: this.participantId,
          conversationId: context.conversationId,
          history: freshHistory,
          incoming,
        });
        return await this.executeAndPersist({
          config,
          adapter,
          token,
          prompt,
          freshPrompt,
          sessionId: record?.sessionId,
          lastInboundMessageId: record?.lastInboundMessageId ?? incoming.id,
          incoming,
          context,
        });
      },
    );
  }

  private async continueApprovedTurn(
    incoming: MessageData,
    pendingTurn: MessageData,
    context: RuntimeContext,
    config: ExternalConfig,
    adapter: HarnessAdapter,
  ): Promise<RuntimeResult> {
    const branchScoped = pendingTurn.toolResults?.some(({ result }) =>
      result.approvalId
        ? context.pendingApprovalRegistry.getRecord(result.approvalId)?.branchScoped === true
        : false,
    );
    if (branchScoped && !context.conversation.continuesApprovalBranch) {
      return {
        kind: 'middleware_abort',
        error: 'Resolve the re-run approval before continuing this branch',
      };
    }
    const updatedResults: ToolCallResult[] = [...(pendingTurn.toolResults ?? [])];
    const stillPending: PendingApproval[] = [];
    const entries: ApprovalContinuationEntry[] = [];
    for (let index = 0; index < updatedResults.length; index += 1) {
      const toolResult = updatedResults[index];
      if (toolResult.result.status !== 'pending_approval') continue;
      const approvalId = toolResult.result.approvalId;
      if (!approvalId) continue;
      const record = context.pendingApprovalRegistry.getRecord(approvalId);
      const decision = context.pendingApprovalRegistry.getDecision(approvalId);
      if (!record || !decision) {
        const pending = context.pendingApprovalRegistry.get(approvalId);
        if (pending) stillPending.push(pending);
        continue;
      }
      const result = await this.deps.gateway.executeApproved(approvalId, context);
      updatedResults[index] = { ...toolResult, result };
      entries.push({
        approvalId,
        tool: record.tool,
        args: record.args,
        approved: decision.approved,
        decidedByParticipantId: decision.decidedByParticipantId,
        ...(decision.message ? { decisionMessage: decision.message } : {}),
        result,
      });
    }
    if (stillPending.length > 0) {
      return { kind: 'pending_approval', approvalRequests: stillPending };
    }
    await context.conversation.updateToolResults(pendingTurn.id, updatedResults);
    const token = await this.deps.tokens.getToken(this.participantId);
    if (!token) {
      throw new HarnessTurnError(
        `External agent '${this.participantId}' has no active token`,
        'token_unavailable',
      );
    }
    return await this.deps.turns.withRunLock(
      this.participantId,
      context.conversationId,
      async () => {
        await context.conversation.reload();
        const activeChain = context.conversation.activeChain;
        const record = await this.deps.sessions.get(this.participantId, context.conversationId);
        const reusable =
          record && activeChain.some((message) => message.id === record.lastInboundMessageId);
        if (record && !reusable) {
          await this.deps.sessions.delete(this.participantId, context.conversationId);
        }
        const sessionRecord = reusable ? record : null;
        const continuationPrompt = buildApprovalContinuationPrompt({
          participantId: this.participantId,
          conversationId: context.conversationId,
          history: activeChain,
          entries,
        });
        return await this.executeAndPersist({
          config,
          adapter,
          token,
          prompt: continuationPrompt,
          freshPrompt: continuationPrompt,
          sessionId: sessionRecord?.sessionId,
          lastInboundMessageId: sessionRecord?.lastInboundMessageId ?? incoming.id,
          incoming,
          context,
        });
      },
    );
  }

  private async executeAndPersist(input: {
    config: ExternalConfig;
    adapter: HarnessAdapter;
    token: string;
    prompt: string;
    freshPrompt: string;
    sessionId?: string;
    lastInboundMessageId: string;
    incoming: MessageData;
    context: RuntimeContext;
  }): Promise<RuntimeResult> {
    const attempt = await this.runHarnessAttempt(input);
    const { turn, result } = attempt;
    try {
      if (turn.pendingApprovals.length > 0) {
        await this.deps.sessions.save(this.participantId, input.context.conversationId, {
          adapter: input.adapter.id,
          sessionId: result.sessionId,
          lastInboundMessageId: attempt.lastInboundMessageId,
        });
        await input.context.conversation.append({
          senderId: this.participantId,
          recipientId: this.participantId,
          role: 'assistant',
          content: '',
          toolCalls: turn.pendingApprovals.map((approval) => ({
            id: approval.approvalId,
            name: approval.tool,
            arguments: argsObject(approval.args),
          })),
          toolResults: pendingTurnResults(turn.pendingApprovals),
        });
        return { kind: 'pending_approval', approvalRequests: turn.pendingApprovals };
      }
      await this.deps.sessions.save(this.participantId, input.context.conversationId, {
        adapter: input.adapter.id,
        sessionId: result.sessionId,
        lastInboundMessageId: attempt.lastInboundMessageId,
      });
      return {
        kind: 'response',
        content: result.text,
        ...(result.usage ? { usage: result.usage } : {}),
      };
    } finally {
      this.deps.turns.remove(turn.turnId);
    }
  }

  private async runHarnessAttempt(input: {
    config: ExternalConfig;
    adapter: HarnessAdapter;
    token: string;
    prompt: string;
    freshPrompt: string;
    sessionId?: string;
    lastInboundMessageId: string;
    incoming: MessageData;
    context: RuntimeContext;
  }): Promise<{ turn: ExternalTurn; result: HarnessTurnResult; lastInboundMessageId: string }> {
    let sessionId = input.sessionId;
    let prompt = input.prompt;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const turn = this.deps.turns.create({
        participantId: this.participantId,
        conversationId: input.context.conversationId,
        context: input.context,
        controller: new AbortController(),
      });
      const signal = input.context.signal
        ? AbortSignal.any([input.context.signal, turn.controller.signal])
        : turn.controller.signal;
      try {
        const result = await input.adapter.run({
          participant: input.config,
          conversationId: input.context.conversationId,
          ...(sessionId ? { sessionId } : {}),
          prompt,
          cwd: input.context.workspaceRoot,
          mcp: {
            url: this.deps.mcpUrl,
            token: input.token,
            conversationId: input.context.conversationId,
            turnId: turn.turnId,
          },
          signal,
        });
        return { turn, result, lastInboundMessageId: input.lastInboundMessageId };
      } catch (error) {
        const pendingIds = turn.pendingApprovals.map((approval) => approval.approvalId);
        if (pendingIds.length > 0) {
          await input.context.pendingApprovalRegistry
            .discardUnpersisted(pendingIds)
            .catch(() => undefined);
        }
        this.deps.turns.remove(turn.turnId);
        if (
          attempt === 0 &&
          sessionId &&
          error instanceof HarnessTurnError &&
          error.failure === 'session_not_found'
        ) {
          await this.deps.sessions.delete(this.participantId, input.context.conversationId);
          sessionId = undefined;
          prompt = input.freshPrompt;
          continue;
        }
        throw error;
      }
    }
    throw new HarnessTurnError('Harness session recovery failed', 'session_not_found');
  }
}
```

- [ ] **Step 3: Write runtime tests with a fake adapter**

Create `packages/core/src/runtime/ExternalAgentRuntime.test.ts`:

```ts
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import { FileConversationStore } from '../conversation/FileConversationStore.js';
import { ConversationThread } from '../conversation/ConversationThread.js';
import { EventBus } from '../events/EventBus.js';
import { ToolRegistry } from '../tools/ToolRegistry.js';
import { ToolCallGateway } from '../tools/ToolCallGateway.js';
import { AuthEngine } from '../auth/AuthEngine.js';
import { PendingApprovalRegistry } from '../auth/PendingApprovalRegistry.js';
import { ExternalTokenStore } from '../external/ExternalTokenStore.js';
import { ExternalSessionStore } from '../external/ExternalSessionStore.js';
import { ExternalTurnRegistry } from '../external/ExternalTurnRegistry.js';
import { HarnessAdapterRegistry } from '../external/Harness.js';
import { ExternalAgentRuntime } from './ExternalAgentRuntime.js';
import type { ExternalConfig, MessageData } from '@legion-collective/types';
import type { HarnessAdapter, HarnessTurnRequest } from '../external/Harness.js';
import type { RuntimeContext } from './Runtime.js';
import type { ToolContext } from '../tools/Tool.js';

class FakeSecrets {
  values = new Map<string, string>();
  async getSecret(_p: string, key: string) {
    return this.values.get(key) ?? null;
  }
  async setSecret(_p: string, key: string, value: string) {
    this.values.set(key, value);
  }
  async removeSecret(_p: string, key: string) {
    this.values.delete(key);
  }
  async listKeys() {
    return [...this.values.keys()];
  }
}

async function setup() {
  const storage = new MemoryStorage();
  const external: ExternalConfig = {
    id: 'ext-1',
    name: 'External',
    type: 'external',
    tools: { risky: 'requires_approval', echo: 'auto' },
    harness: { adapter: 'fake', timeoutMs: 10000 },
    status: 'active',
  };
  await storage.writeJson('collective/participants/ext-1.json', external);
  const collective = await Collective.load(storage);
  const eventBus = new EventBus();
  const store = new FileConversationStore(storage);
  const thread = new ConversationThread(
    await store.create({ schemaVersion: '2.0', activeBranchHead: '', messages: {} }),
    store,
  );
  const inbound = await thread.append({
    senderId: 'operator',
    recipientId: 'ext-1',
    role: 'user',
    content: 'please work',
  });
  const toolRegistry = new ToolRegistry();
  let riskyCalls = 0;
  toolRegistry.register({
    name: 'risky',
    description: 'risky',
    parameters: { type: 'object' },
    execute: async () => {
      riskyCalls += 1;
      return { status: 'success', data: { executed: true } };
    },
  });
  const approvals = new PendingApprovalRegistry();
  const gateway = new ToolCallGateway({ authEngine: new AuthEngine(), toolRegistry });
  const turns = new ExternalTurnRegistry();
  const sessions = new ExternalSessionStore(storage);
  const tokenStore = new ExternalTokenStore(storage, new FakeSecrets() as never);
  await tokenStore.issue('ext-1');
  const adapters = new HarnessAdapterRegistry();
  const requests: HarnessTurnRequest[] = [];
  const adapter: HarnessAdapter = {
    id: 'fake',
    validateConfig() {},
    async run(request) {
      requests.push(request);
      if (request.prompt.includes('<approval_decisions>')) {
        return { text: 'continued after approval', sessionId: 'ses-1' };
      }
      if (request.prompt.includes('please work')) {
        const turn = turns.findByParticipantConversation('ext-1', request.conversationId)!;
        const called = await gateway.call('risky', {}, turn.context, { toolCallId: 'mcp-1' });
        if (called.status === 'pending_approval' && called.approvalId) {
          turns.markPending(turn.turnId, approvals.get(called.approvalId)!);
        }
      }
      return { text: 'first reply', sessionId: 'ses-1' };
    },
  };
  adapters.register(adapter);
  const runtime = new ExternalAgentRuntime('ext-1', {
    adapters,
    sessions,
    tokens: tokenStore,
    turns,
    gateway,
    mcpUrl: 'http://127.0.0.1:3000/mcp',
  });
  const context = {
    participant: collective.getOrThrow('ext-1'),
    conversationId: thread.id,
    conversation: thread,
    collective,
    config: { version: '2' },
    eventBus,
    storage,
    workspaceRoot: '/tmp',
    communicationDepth: 0,
    toolRegistry,
    authEngine: new AuthEngine(),
    pendingApprovalRegistry: approvals,
  } as unknown as RuntimeContext;
  return {
    runtime,
    context,
    inbound,
    requests,
    approvals,
    sessions,
    riskyCalls: () => riskyCalls,
    collective,
    store,
  };
}

describe('ExternalAgentRuntime', () => {
  it('pauses on a gated tool, persists no response text, then resumes with a continuation turn', async () => {
    const { runtime, context, inbound, requests, approvals, sessions, riskyCalls } = await setup();
    const pending = await runtime.handle(inbound, context);
    expect(pending.kind).toBe('pending_approval');
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      sessionId: 'ses-1',
    });
    expect(
      context.conversation.activeChain.some((message) => message.content === 'first reply'),
    ).toBe(false);
    const approvalId =
      pending.kind === 'pending_approval' ? pending.approvalRequests[0].approvalId : '';
    await approvals.resolve(approvalId, {
      approved: true,
      decidedByParticipantId: 'operator',
      decidedAt: new Date().toISOString(),
    });
    const resumed = await runtime.handle(inbound, context);
    expect(resumed).toMatchObject({ kind: 'response', content: 'continued after approval' });
    expect(riskyCalls()).toBe(1);
    expect(requests.length).toBe(2);
    expect(requests[1].sessionId).toBe('ses-1');
    expect(requests[1].prompt).toContain('approved by operator');
  });

  it('reuses a session for a descendant inbound and resets after branch divergence', async () => {
    const { runtime, context, inbound, requests, sessions, store } = await setup();
    await runtime.handle(inbound, context);
    const next = await context.conversation.append({
      senderId: 'operator',
      recipientId: 'ext-1',
      role: 'user',
      content: 'follow up',
    });
    await runtime.handle(next, context);
    expect(requests[1].sessionId).toBe('ses-1');
    expect(requests[1].prompt).toContain('follow up');

    const alternateStore = await store.load(context.conversationId);
    const alternate: MessageData = {
      ...alternateStore!.messages[inbound.id],
      id: 'msg-alt',
      parentId: null,
      content: 'alternate branch',
    };
    alternateStore!.messages['msg-alt'] = alternate;
    alternateStore!.activeBranchHead = 'msg-alt';
    await store.save(alternateStore!);
    await runtime.handle(alternate, context);
    expect(requests[2].sessionId).toBeUndefined();
    expect(requests[2].prompt).toContain('alternate branch');
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      lastInboundMessageId: 'msg-alt',
    });
  });
});
```

- [ ] **Step 4: Export the external runtime and run tests**

Add `export * from './runtime/ExternalAgentRuntime.js';` to `packages/core/src/index.ts`.

Run: `npx vitest run packages/core/src/runtime/ExternalAgentRuntime.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/runtime/ExternalAgentRuntime.ts packages/core/src/external/ExternalTurnRegistry.ts packages/core/src/runtime/ExternalAgentRuntime.test.ts packages/core/src/index.ts
git commit -m "feat: add external agent runtime with session and approval continuity"
```

---

### Task 8: Streamable HTTP `/mcp` endpoint and tool bridge

**Files:**

- Create: `packages/runtime/src/server/tool-context.ts`
- Create: `packages/runtime/src/server/external-mcp.ts`
- Test: `packages/runtime/src/server/external-mcp.test.ts`
- Modify: `packages/runtime/src/index.ts`

**Interfaces:**

- Produces: `RuntimeToolContextFactory` and `createRuntimeToolContextFactory(deps)` with `resolveRoot`, `openConversation`, and `build(participant, effectiveRoot, conversationId, conversation?, workspace?)`.
- Produces: `LegionMcpEndpoint` with `register(app: FastifyInstance): Promise<void>`.
- `/mcp` authenticates `Authorization: Bearer <token>` through `ExternalTokenStore.authenticate`, requires `active` external participant, validates optional paired turn headers against `ExternalTurnRegistry`, and exposes low-level MCP `tools/list` and `tools/call`.

- [ ] **Step 1: Add runtime tool-context factory**

Create `packages/runtime/src/server/tool-context.ts`:

```ts
import type {
  AuthEngine,
  Collective,
  CollectiveConfig,
  ConversationStore,
  ConversationThread,
  CredentialStore,
  EventBus,
  ExternalTurnRegistry,
  MessageRouterPort,
  ParticipantConfig,
  PendingApprovalRegistry,
  SecretStore,
  Storage,
  ToolContext,
  ToolRegistryLike,
  WorkspaceRegistryLike,
  WorkspaceSession,
} from '@legion-collective/core';
import {
  conversationWorkspaceResolver,
  resolveParticipantWorkspaceRoot,
} from '@legion-collective/core';

export interface RuntimeToolContextFactoryDeps {
  router: MessageRouterPort;
  toolRegistry: ToolRegistryLike;
  authEngine: AuthEngine;
  collective: Collective;
  store: ConversationStore;
  pendingApprovalRegistry: PendingApprovalRegistry;
  eventBus: EventBus;
  storage: Storage;
  config: CollectiveConfig;
  workspaceRoot: string;
  workspaceRegistry: WorkspaceRegistryLike;
  serviceManager?: unknown;
  processManager?: unknown;
  middlewareValidator?: unknown;
  secrets?: SecretStore;
  credentials?: CredentialStore;
  environment: string | null;
  allowedEnvironments?: string[];
  externalTurns?: ExternalTurnRegistry;
}

export interface RuntimeToolContextFactory {
  resolveRoot(participant: ParticipantConfig): string;
  openConversation(conversationId?: string): Promise<ConversationThread | null>;
  build(
    participant: ParticipantConfig,
    effectiveRoot: string,
    conversationId: string,
    conversation?: ConversationThread,
    workspace?: WorkspaceSession,
  ): ToolContext;
}

export function createRuntimeToolContextFactory(
  deps: RuntimeToolContextFactoryDeps,
): RuntimeToolContextFactory {
  const {
    router,
    toolRegistry,
    authEngine,
    collective,
    store,
    pendingApprovalRegistry,
    eventBus,
    storage,
    config,
    workspaceRoot,
    workspaceRegistry,
    serviceManager,
    processManager,
    middlewareValidator,
    secrets,
    credentials,
    environment,
    allowedEnvironments,
    externalTurns,
  } = deps;

  return {
    resolveRoot(participant) {
      return resolveParticipantWorkspaceRoot(participant, config, workspaceRoot);
    },
    async openConversation(conversationId) {
      const empty = { schemaVersion: '2.0' as const, activeBranchHead: '', messages: {} };
      if (conversationId === undefined) {
        return new ConversationThread(await store.create(empty), store);
      }
      if (conversationId === '') {
        const now = new Date().toISOString();
        return new ConversationThread({ ...empty, id: '', createdAt: now, updatedAt: now }, store);
      }
      const existing = await store.load(conversationId);
      return existing ? new ConversationThread(existing, store) : null;
    },
    build(participant, effectiveRoot, conversationId, conversation, workspace) {
      return {
        participant,
        conversationId,
        conversation,
        collective,
        communicationDepth: 0,
        toolRegistry,
        config,
        eventBus,
        storage,
        workspaceRoot: workspace?.rootPath ?? effectiveRoot,
        collectiveRoot: workspaceRoot,
        collectiveWorkspaceRoot: workspaceRoot,
        workspaceRegistry,
        workspace,
        resolveWorkspace: conversationWorkspaceResolver({
          workspaceRegistry,
          participant,
          conversationId,
          conversationStore: store,
        }),
        authEngine,
        pendingApprovalRegistry,
        messageRouter: router,
        serviceManager,
        conversationStore: store,
        processManager,
        middlewareValidator,
        secretStore: secrets,
        credentialStore: credentials,
        environment,
        allowedEnvironments,
        externalTurns,
      };
    },
  };
}
```

- [ ] **Step 2: Implement MCP endpoint**

Create `packages/runtime/src/server/external-mcp.ts`:

```ts
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ToolResult } from '@legion-collective/types';
import {
  externalMcpInstructions,
  type Collective,
  type ExternalTokenStore,
  type ExternalTurn,
  type ExternalTurnRegistry,
  type PendingApproval,
  type ToolCallGateway,
  type ToolContext,
  type ParticipantConfig,
} from '@legion-collective/core';
import { applySecurityHeaders } from './securityHeaders.js';
import type { RuntimeToolContextFactory } from './tool-context.js';

export interface LegionMcpEndpointDeps {
  tokens: ExternalTokenStore;
  turns: ExternalTurnRegistry;
  collective: Collective;
  gateway: ToolCallGateway;
  contextFactory: RuntimeToolContextFactory;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function textContent(text: string) {
  return [{ type: 'text' as const, text }];
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  try {
    const clone: unknown = JSON.parse(JSON.stringify(value));
    return typeof clone === 'object' && clone !== null && !Array.isArray(clone)
      ? (clone as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function pendingPayload(result: ToolResult, approval: PendingApproval | undefined) {
  return {
    status: 'pending_approval',
    approvalId: result.approvalId,
    ...(approval ? { approval } : {}),
  };
}

function toMcpResult(result: ToolResult, approval?: PendingApproval) {
  if (result.status === 'success') {
    const text = result.content ?? JSON.stringify(result.data ?? null);
    const structured = jsonObject(result.data);
    return {
      content: textContent(text),
      ...(structured ? { structuredContent: structured } : {}),
    };
  }
  if (result.status === 'error') {
    return { isError: true, content: textContent(result.error ?? 'Tool error') };
  }
  if (result.status === 'rejected') {
    return { isError: true, content: textContent(result.message ?? 'Request rejected') };
  }
  const payload = pendingPayload(result, approval);
  return { content: textContent(JSON.stringify(payload)), structuredContent: payload };
}

export class LegionMcpEndpoint {
  constructor(private readonly deps: LegionMcpEndpointDeps) {}

  private async authenticate(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{ participant: ParticipantConfig; token: string } | undefined> {
    const authorization = req.headers.authorization;
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    if (token === '') {
      reply.header('WWW-Authenticate', 'Bearer').status(401).send({ error: 'Unauthorized' });
      return undefined;
    }
    const identity = await this.deps.tokens.authenticate(token);
    const participant = identity ? this.deps.collective.get(identity.participantId) : undefined;
    if (
      !identity ||
      !participant ||
      participant.type !== 'external' ||
      (participant.status ?? 'active') !== 'active'
    ) {
      reply.header('WWW-Authenticate', 'Bearer').status(401).send({ error: 'Unauthorized' });
      return undefined;
    }
    return { participant, token };
  }

  async register(app: FastifyInstance): Promise<void> {
    app.route({
      method: ['GET', 'POST', 'DELETE'],
      url: '/mcp',
      handler: async (req, reply) => {
        const authenticated = await this.authenticate(req, reply);
        if (!authenticated) return;
        const { participant } = authenticated;
        const conversationHeader = headerValue(req.headers['x-legion-conversation-id']);
        const turnHeader = headerValue(req.headers['x-legion-turn-id']);
        let turn: ExternalTurn | undefined;
        let toolContext: ToolContext;
        if (conversationHeader !== undefined || turnHeader !== undefined) {
          if (!conversationHeader || !turnHeader) {
            return reply.status(400).send({
              error: 'X-Legion-Conversation-Id and X-Legion-Turn-Id must be sent together',
            });
          }
          turn = this.deps.turns.get(turnHeader);
          if (
            !turn ||
            turn.participantId !== participant.id ||
            turn.conversationId !== conversationHeader
          ) {
            return reply.status(403).send({
              error:
                'Turn context does not belong to the authenticated participant and conversation',
            });
          }
          toolContext = turn.context;
        } else {
          const thread = await this.deps.contextFactory.openConversation('');
          toolContext = this.deps.contextFactory.build(
            participant,
            this.deps.contextFactory.resolveRoot(participant),
            '',
            thread ?? undefined,
          );
        }

        const server = new Server(
          { name: 'legion', version: '2.0.0' },
          {
            capabilities: { tools: {} },
            instructions: externalMcpInstructions(participant.id),
          },
        );
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: this.deps.gateway.visibleTools(participant).map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
          })),
        }));
        server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
          if (turn?.paused) {
            return {
              isError: true,
              content: textContent('Turn paused pending approval'),
            };
          }
          const progressToken = request.params._meta?.progressToken;
          let progress = 0;
          const sendProgress = async (message: string) => {
            if (progressToken === undefined) return;
            await extra.sendNotification({
              method: 'notifications/progress',
              params: { progressToken, progress: (progress += 1), message },
            });
          };
          await sendProgress(`starting ${request.params.name}`);
          const result = await this.deps.gateway.call(
            request.params.name,
            request.params.arguments ?? {},
            toolContext,
            {
              signal: extra.signal,
              onProgress: (chunk) => {
                void sendProgress(chunk.type).catch(() => undefined);
              },
            },
          );
          if (result.status === 'pending_approval' && result.approvalId) {
            const approval = toolContext.pendingApprovalRegistry?.get(result.approvalId);
            if (approval && turn) this.deps.turns.markPending(turn.turnId, approval);
            return toMcpResult(result, approval);
          }
          await sendProgress('completed');
          return toMcpResult(result);
        });

        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await server.connect(transport);
        reply.hijack();
        applySecurityHeaders((name, value) => reply.raw.setHeader(name, value));
        try {
          await transport.handleRequest(req.raw, reply.raw, req.body);
        } finally {
          await server.close().catch(() => undefined);
        }
      },
    });
  }
}
```

- [ ] **Step 3: Add MCP protocol tests**

Create `packages/runtime/src/server/external-mcp.test.ts`:

```ts
import Fastify from 'fastify';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  AuthEngine,
  Collective,
  EventBus,
  ExternalTokenStore,
  ExternalTurnRegistry,
  MemoryStorage,
  PendingApprovalRegistry,
  ToolCallGateway,
  ToolRegistry,
} from '@legion-collective/core';
import type { ExternalConfig, ToolContext } from '@legion-collective/core';
import { LegionMcpEndpoint } from './external-mcp.js';
import type { RuntimeToolContextFactory } from './tool-context.js';

class MemorySecrets {
  values = new Map<string, string>();
  async getSecret(_p: string, key: string) {
    return this.values.get(key) ?? null;
  }
  async setSecret(_p: string, key: string, value: string) {
    this.values.set(key, value);
  }
  async removeSecret(_p: string, key: string) {
    this.values.delete(key);
  }
  async listKeys() {
    return [...this.values.keys()];
  }
}

async function setupServer() {
  const storage = new MemoryStorage();
  const participant: ExternalConfig = {
    id: 'ext-1',
    name: 'External',
    type: 'external',
    tools: { echo: 'auto', gated: 'requires_approval', streamy: 'auto', hang: 'auto' },
    harness: { adapter: 'fake' },
    status: 'active',
  };
  await storage.writeJson('collective/participants/ext-1.json', participant);
  const collective = await Collective.load(storage);
  const tokens = new ExternalTokenStore(storage, new MemorySecrets() as never);
  const issued = await tokens.issue('ext-1');
  const eventBus = new EventBus();
  const approvals = new PendingApprovalRegistry();
  const toolRegistry = new ToolRegistry();
  let cancelled = false;
  toolRegistry.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: async (args) => ({
      status: 'success',
      data: { echoed: (args as { text: string }).text },
    }),
  });
  toolRegistry.register({
    name: 'hidden',
    description: 'hidden',
    parameters: { type: 'object' },
    execute: async () => ({ status: 'success' }),
  });
  toolRegistry.register({
    name: 'gated',
    description: 'gated',
    parameters: { type: 'object' },
    execute: async () => ({ status: 'success', data: { executed: true } }),
  });
  toolRegistry.register({
    name: 'streamy',
    description: 'streamy',
    parameters: { type: 'object' },
    async *stream() {
      yield { type: 'text_delta', delta: 'one' };
      return { status: 'success', data: { done: true } };
    },
  });
  toolRegistry.register({
    name: 'hang',
    description: 'hang until cancelled',
    parameters: { type: 'object' },
    async execute(_args, context) {
      await new Promise<void>((resolve) => {
        if (context.signal?.aborted) return resolve();
        context.signal?.addEventListener(
          'abort',
          () => {
            cancelled = true;
            resolve();
          },
          { once: true },
        );
      });
      return { status: 'success' };
    },
  });
  const gateway = new ToolCallGateway({ authEngine: new AuthEngine(), toolRegistry });
  const turns = new ExternalTurnRegistry();
  const contextFactory = {
    resolveRoot: () => '/tmp',
    openConversation: async () => undefined,
    build: (p: ExternalConfig) =>
      ({
        participant: p,
        conversationId: '',
        collective,
        config: { version: '2' },
        eventBus,
        storage,
        workspaceRoot: '/tmp',
        communicationDepth: 0,
        toolRegistry,
        authEngine: new AuthEngine(),
        pendingApprovalRegistry: approvals,
        externalTurns: turns,
      }) as unknown as ToolContext,
  } as RuntimeToolContextFactory;
  const endpoint = new LegionMcpEndpoint({ tokens, turns, collective, gateway, contextFactory });
  const app = Fastify({ logger: false });
  await endpoint.register(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const connect = async (headers: Record<string, string> = {}) => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${issued.token}`, ...headers } },
      }),
    );
    return client;
  };
  return {
    app,
    url,
    issued,
    connect,
    approvals,
    turns,
    contextFactory,
    cancelled: () => cancelled,
  };
}

describe('Legion MCP endpoint', () => {
  it('returns 401 without a valid bearer token', async () => {
    const { app, url } = await setupServer();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
    } finally {
      await app.close();
    }
  });

  it('lists visible tools, maps results, and dispatches approvals through the shared gateway', async () => {
    const { app, connect, approvals } = await setupServer();
    try {
      const client = await connect();
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
        'echo',
        'gated',
        'hang',
        'streamy',
      ]);
      const echo = await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
      expect(echo).toMatchObject({
        content: [{ type: 'text', text: '{"echoed":"hi"}' }],
        structuredContent: { echoed: 'hi' },
      });
      const gated = await client.callTool({ name: 'gated', arguments: {} });
      expect(gated.structuredContent).toMatchObject({ status: 'pending_approval' });
      expect(approvals.listPending()).toHaveLength(1);
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('binds turn headers and rejects further calls once the turn is paused', async () => {
    const { app, connect, turns, contextFactory, approvals } = await setupServer();
    try {
      const turn = turns.create({
        participantId: 'ext-1',
        conversationId: 'conv-turn',
        context: contextFactory.build(
          {
            id: 'ext-1',
            name: 'External',
            type: 'external',
            tools: {},
            harness: { adapter: 'fake' },
          } as ExternalConfig,
          '/tmp',
          'conv-turn',
        ),
        controller: new AbortController(),
      });
      const client = await connect({
        'X-Legion-Conversation-Id': 'conv-turn',
        'X-Legion-Turn-Id': turn.turnId,
      });
      const gated = await client.callTool({ name: 'gated', arguments: {} });
      expect(gated.structuredContent).toMatchObject({ status: 'pending_approval' });
      expect(approvals.listPending()).toHaveLength(1);
      const again = await client.callTool({ name: 'echo', arguments: { text: 'nope' } });
      expect(again).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'Turn paused pending approval' }],
      });
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('emits progress notifications and aborts a streaming tool when the client cancels', async () => {
    const { app, connect, cancelled } = await setupServer();
    try {
      const client = await connect();
      const progress: number[] = [];
      const result = await client.callTool({ name: 'streamy', arguments: {} }, undefined, {
        onprogress: (update) => progress.push(update.progress),
      });
      expect(result.structuredContent).toEqual({ done: true });
      expect(progress.length).toBeGreaterThan(0);
      const controller = new AbortController();
      const call = client.callTool({ name: 'hang', arguments: {} }, undefined, {
        signal: controller.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort();
      await expect(call).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(cancelled()).toBe(true);
      await client.close();
    } finally {
      await app.close();
    }
  });
});
```

- [ ] **Step 4: Export the MCP endpoint and run tests**

Add to `packages/runtime/src/index.ts`:

```ts
export { LegionMcpEndpoint } from './server/external-mcp.js';
export { createRuntimeToolContextFactory } from './server/tool-context.js';
export type { RuntimeToolContextFactory } from './server/tool-context.js';
```

Run: `npx vitest run packages/runtime/src/server/external-mcp.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/runtime/src/server/tool-context.ts packages/runtime/src/server/external-mcp.ts packages/runtime/src/server/external-mcp.test.ts packages/runtime/src/index.ts
git commit -m "feat: add authenticated Streamable HTTP MCP tool bridge"
```

---

### Task 9: LegionProcess wiring, WebConnector mount, and shutdown/retirement aborts

**Files:**

- Modify: `packages/runtime/src/LegionProcess.ts`
- Modify: `packages/runtime/src/server/WebConnector.ts`
- Test: `packages/runtime/src/server/WebConnector.test.ts`
- Test: existing runtime/core suites as regression gate

**Interfaces:**

- Consumes: `ExternalTokenStore`, `ExternalSessionStore`, `ExternalTurnRegistry`, `ToolCallGateway`, `HarnessAdapterRegistry`, `HostHarnessProcessRunner`, `OpenCodeHarnessAdapter`, `ClaudeCodeHarnessAdapter`, `ExternalAgentRuntime`, `LegionMcpEndpoint`, `createRuntimeToolContextFactory`.
- Produces: `runtimeRegistry.registerFactory('external', ...)`, `WebConnectorDeps.mcp`, `LegionProcess.stop()` aborting and waiting for active harness turns.

- [ ] **Step 1: Add optional MCP registration seam to WebConnector**

In `packages/runtime/src/server/WebConnector.ts` add to `WebConnectorDeps`:

```ts
/** Optional Streamable HTTP MCP endpoint mounted on the existing listener. */
mcp?: {
  register(app: FastifyInstance): Promise<void>;
};
```

In `WebConnector.start(ctx)` after `registerExecuteRoute(...)` and before the WebSocket route, add:

```ts
if (this.deps.mcp) {
  await this.deps.mcp.register(app);
}
```

- [ ] **Step 2: Extract shared runtime tool-context factory in LegionProcess**

In `packages/runtime/src/LegionProcess.ts` add imports:

```ts
import {
  ExternalAgentRuntime,
  ExternalSessionStore,
  ExternalTokenStore,
  ExternalTurnRegistry,
  HarnessAdapterRegistry,
  ToolCallGateway,
  externalAgentTools,
} from '@legion-collective/core';
import { HostHarnessProcessRunner } from './external/HostHarnessProcessRunner.js';
import { OpenCodeHarnessAdapter } from './external/OpenCodeHarnessAdapter.js';
import { ClaudeCodeHarnessAdapter } from './external/ClaudeCodeHarnessAdapter.js';
import { LegionMcpEndpoint } from './server/external-mcp.js';
import { createRuntimeToolContextFactory } from './server/tool-context.js';
import type { RuntimeToolContextFactory } from './server/tool-context.js';
```

Add `toolContextFactory: RuntimeToolContextFactory;` to `ConnectorContextDeps` and destructure it in `buildConnectorContext`. Replace the local `buildToolContext` function definition with:

```ts
const buildToolContext = toolContextFactory.build;
```

(Delete the local function body; the factory owns the same context fields and adds `externalTurns`.)

- [ ] **Step 3: Register external management tools**

In `LegionProcess.ts` where global tools are registered after `managementTools`, add:

```ts
for (const tool of externalAgentTools) {
  toolRegistry.register(tool);
}
```

- [ ] **Step 4: Create external services and register the runtime factory**

In `startWithBackend`, after `webConnectorConfig` is computed and before creating `WebConnector`, insert:

```ts
const externalTurns = new ExternalTurnRegistry();
const externalTokens = new ExternalTokenStore(storage, secrets);
const externalSessions = new ExternalSessionStore(storage);
const toolGateway = new ToolCallGateway({ authEngine, toolRegistry });
const harnessRunner = new HostHarnessProcessRunner();
const harnessAdapters = new HarnessAdapterRegistry();
harnessAdapters.register(new OpenCodeHarnessAdapter(harnessRunner));
harnessAdapters.register(new ClaudeCodeHarnessAdapter(harnessRunner));

const harnessHost =
  webConnectorConfig.host === '0.0.0.0' || webConnectorConfig.host === '::'
    ? '127.0.0.1'
    : (webConnectorConfig.host ?? '127.0.0.1');
const mcpUrl = `http://${harnessHost.includes(':') ? `[${harnessHost}]` : harnessHost}:${port}/mcp`;

runtimeRegistry.registerFactory('external', (id) => {
  return new ExternalAgentRuntime(id, {
    adapters: harnessAdapters,
    sessions: externalSessions,
    tokens: externalTokens,
    turns: externalTurns,
    gateway: toolGateway,
    mcpUrl,
  });
});

const toolContextFactory = createRuntimeToolContextFactory({
  router,
  toolRegistry,
  authEngine,
  collective,
  store,
  pendingApprovalRegistry,
  eventBus,
  storage,
  config: mergedConfig,
  workspaceRoot,
  workspaceRegistry,
  serviceManager,
  processManager,
  middlewareValidator: middlewareRegistry,
  secrets,
  credentials,
  environment,
  allowedEnvironments,
  externalTurns,
});

const mcpEndpoint = new LegionMcpEndpoint({
  tokens: externalTokens,
  turns: externalTurns,
  collective,
  gateway: toolGateway,
  contextFactory: toolContextFactory,
});
```

Move `const connectorContext = buildConnectorContext({...})` before constructing `WebConnector` and pass `toolContextFactory` in its deps. Pass `mcp: mcpEndpoint` to `new WebConnector({...})`.

- [ ] **Step 5: Add externalTurns to process lifecycle**

Add `private readonly externalTurns: ExternalTurnRegistry` to the `LegionProcess` constructor parameter list and pass `externalTurns` in the `return new LegionProcess(...)` call. At the start of `stop()` add:

```ts
this.externalTurns.abortAll();
await this.externalTurns.waitForIdle();
```

This runs before stopping connectors and the process manager, so harness process trees are killed by their aborts and no harness outlives the Legion process.

- [ ] **Step 6: Add WebConnector mount test**

In `packages/runtime/src/server/WebConnector.test.ts`, import `type { WebConnectorDeps }` from `./WebConnector.js`, extend `makeConnector` options with `mcp?: WebConnectorDeps['mcp']`, and pass it into `new WebConnector({...})`. Add:

```ts
it('mounts an optional MCP endpoint on the existing HTTP listener', async () => {
  const mcp = {
    register: vi.fn(async (app: import('fastify').FastifyInstance) => {
      app.get('/mcp', async () => ({ ok: true }));
    }),
  };
  const { connector } = await makeConnector({ mcp });
  try {
    const res = await inject(connector, { method: 'GET', url: '/mcp' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    expect(mcp.register).toHaveBeenCalledOnce();
  } finally {
    await connector.stop();
  }
});
```

- [ ] **Step 7: Run regression and verification**

Run: `npx vitest run packages/runtime/src/server/WebConnector.test.ts packages/core/src/runtime/ExternalAgentRuntime.test.ts packages/core/src/tools/ToolCallGateway.test.ts packages/runtime/src/server/external-mcp.test.ts packages/runtime/src/external/OpenCodeHarnessAdapter.test.ts packages/runtime/src/external/ClaudeCodeHarnessAdapter.test.ts`
Expected: PASS.

Run: `npm test`
Expected: full existing suite passes, including agent authorization/approval, human reply waiting, connector tools, and MCP client tool sources.

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add packages/runtime/src/LegionProcess.ts packages/runtime/src/server/WebConnector.ts packages/runtime/src/server/WebConnector.test.ts
git commit -m "feat: wire external agents and MCP endpoint into Legion runtime"
```

---

## Plan self-review

- Spec coverage: participant model and management tools (Task 1), shared tool gateway and approvals (Tasks 2, 7, 8), token lifecycle (Tasks 1, 3), sessions/branch reset/turn context (Tasks 4, 7), host runner and adapters (Tasks 5, 6), MCP endpoint auth/listing/calling/progress/cancel (Task 8), delivery/runtime wiring/shutdown (Tasks 7, 9). No inbox, queue, attached mode, polling tool, or server-initiated turns are introduced.
- Type consistency: `ExternalAgentRuntimeDeps`, `ToolCallGateway`, `HarnessTurnRequest`, `ExternalTurnRegistry`, `ExternalTokenStore`, and `LegionMcpEndpoint` signatures match across tasks; token plaintext is only returned by `issue`, persisted in `SecretStore`, and injected into private temp config files.
- Test coverage: every task has a focused test command; Task 9 runs the full existing suite and typecheck as the compatibility gate.
