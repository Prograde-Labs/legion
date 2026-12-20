import type {
  JSONSchema,
  ToolPolicy,
  ToolResult,
  AgentConfig,
  ConversationData,
  ConversationMutation,
  ModelConfig,
  MessageData,
  JSONValue,
  MiddlewareInstanceConfig,
  ToolScope,
  ParticipantConfig,
} from '@legion-collective/types';
import { normalizeToolPolicy } from '@legion-collective/types';
import { validateToolPolicy, validateToolsMap } from '../auth/validateToolPolicy.js';
import { editMessage, getActiveChain, pruneMessage } from '../conversation/conversation-ops.js';
import type { Tool, ToolContext, ToolRegistryLike } from './Tool.js';
import type { SecretStore } from '../secrets/SecretStore.js';
import { setSecretTool, listSecretsTool } from './secret-tools.js';
import type { Collective } from '../collective/Collective.js';
import type { Storage } from '../storage/Storage.js';
import type { CredentialStore } from '../credentials/CredentialStore.js';
import type { ConversationStore } from '../conversation/ConversationStore.js';
import {
  applyConversationMutation,
  getConversationStatus,
  resolveConversationTitle,
} from '../conversation/conversation-metadata.js';
import { UsageQuery } from '../usage/UsageQuery.js';
import type { GroupBy, UsageFilter } from '../usage/usage-types.js';
import {
  defaultWorkspaceSchema,
  parseDefaultWorkspace,
  workspaceRootError,
} from '../collective/workspace-root.js';
import { InvariantError } from '../errors/LegionError.js';
import { resolveWriteEnvironment } from '../environment/environment.js';
import {
  isRestricted,
  parseContacts,
  parseGroups,
  parseStatusFilter,
  validateContactIds,
  visibleIds,
} from '../collective/directory.js';

function requireCollective(context: ToolContext): NonNullable<ToolContext['collective']> {
  if (!context.collective) throw new Error('collective unavailable in context');
  return context.collective;
}

function requireVisibleParticipant(context: ToolContext, participantId: string): ParticipantConfig {
  const collective = requireCollective(context);
  if (!visibleIds(collective, context.participant.id).has(participantId)) {
    throw new Error(`Participant not found: ${participantId}`);
  }
  return collective.getOrThrow(participantId);
}

function isTargetVisible(
  viewer: ParticipantConfig,
  participantId: string,
  target: ParticipantConfig,
): boolean {
  if (participantId === viewer.id) return true;
  if (!isRestricted(viewer)) return true;
  if ((viewer.contacts ?? []).includes(participantId)) return true;
  const groups = new Set(viewer.contactGroups ?? []);
  return (
    groups.size > 0 &&
    (target.status ?? 'active') === 'active' &&
    (target.groups ?? []).some((group) => groups.has(group))
  );
}

/**
 * Resolve a participant in the target environment and apply the caller's
 * restricted-viewer rules to that target. Base writes target the base record;
 * environment writes target the effective overlay in that environment (which
 * may exist only as a patch). Throws "Participant not found" when absent or
 * hidden from a restricted caller.
 */
export async function requireTargetParticipant(
  context: ToolContext,
  participantId: string,
  environment: string | null,
): Promise<ParticipantConfig> {
  const collective = requireCollective(context);
  const target =
    environment === null
      ? collective.getBase(participantId)
      : await collective.getEffective(participantId, environment);
  if (!target) {
    if (environment === null && collective.hasAnyPatch(participantId)) {
      throw new InvariantError(
        `Participant '${participantId}' has no base file; pass environment to edit an environment overlay`,
      );
    }
    throw new Error(`Participant not found: ${participantId}`);
  }
  // Prefer the stored current-environment record for the viewer so restrictions
  // reflect persisted contacts/contactGroups; fall back to the principal.
  const viewer = context.participant
    ? (collective.get(context.participant.id) ?? context.participant)
    : undefined;
  if (viewer && !isTargetVisible(viewer, participantId, target)) {
    throw new Error(`Participant not found: ${participantId}`);
  }
  return target;
}

function sanitizeModelConfig(model: ModelConfig): ModelConfig {
  const sanitized: ModelConfig = { model: model.model };
  if (model.temperature !== undefined) sanitized.temperature = model.temperature;
  if (model.maxTokens !== undefined) sanitized.maxTokens = model.maxTokens;
  return sanitized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function snapshotDenseArray(value: unknown[]): unknown[] | undefined {
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) return undefined;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key !== 'string') return undefined;
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key) {
      return undefined;
    }
  }
  const snapshot: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor)) return undefined;
    snapshot.push(descriptor.value);
  }
  return snapshot;
}

export function isJSONValue(value: unknown, ancestors = new WeakSet<object>()): value is JSONValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const snapshot = snapshotDenseArray(value);
      return snapshot !== undefined && snapshot.every((item) => isJSONValue(item, ancestors));
    }
    if (!isPlainObject(value)) return false;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor) || !isJSONValue(descriptor.value, ancestors)) {
        return false;
      }
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

export function validateMiddleware(value: unknown): MiddlewareInstanceConfig[] {
  if (!Array.isArray(value)) throw new Error('middleware must be an array');
  const entries = snapshotDenseArray(value);
  if (!entries) throw new Error('middleware must be a dense array without extra properties');
  const ids = new Set<string>();
  const normalized: MiddlewareInstanceConfig[] = [];
  const allowedKeys = new Set(['id', 'type', 'enabled', 'failureMode', 'config']);
  for (const [index, entry] of entries.entries()) {
    if (!isPlainObject(entry)) throw new Error(`middleware[${index}] must be a plain object`);
    const snapshot = new Map<PropertyKey, unknown>();
    for (const key of Reflect.ownKeys(entry)) {
      if (typeof key !== 'string' || !allowedKeys.has(key)) {
        throw new Error(`middleware[${index}] contains an unknown property`);
      }
      const descriptor = Object.getOwnPropertyDescriptor(entry, key);
      if (!descriptor || !('value' in descriptor)) {
        throw new Error(`middleware[${index}].${key} must be a data property`);
      }
      snapshot.set(key, descriptor.value);
    }
    for (const key of ['id', 'type', 'config']) {
      if (!snapshot.has(key)) {
        throw new Error(`middleware[${index}].${key} must be an own property`);
      }
    }
    const id = snapshot.get('id');
    const type = snapshot.get('type');
    const enabled = snapshot.get('enabled');
    const failureMode = snapshot.get('failureMode');
    const config = snapshot.get('config');
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new Error(`middleware[${index}].id must be a non-empty string`);
    }
    if (ids.has(id)) throw new Error(`duplicate middleware instance id: ${id}`);
    ids.add(id);
    if (typeof type !== 'string' || type.trim().length === 0) {
      throw new Error(`middleware[${index}].type must be a non-empty string`);
    }
    if (snapshot.has('enabled') && typeof enabled !== 'boolean') {
      throw new Error(`middleware[${index}].enabled must be a boolean when provided`);
    }
    if (snapshot.has('failureMode') && failureMode !== 'open' && failureMode !== 'closed') {
      throw new Error(`middleware[${index}].failureMode must be open or closed when provided`);
    }
    if (!isPlainObject(config) || !isJSONValue(config)) {
      throw new Error(`middleware[${index}].config must be a JSON-safe object`);
    }
    const instance: MiddlewareInstanceConfig = {
      id,
      type,
      config: structuredClone(config) as Record<string, JSONValue>,
    };
    if (snapshot.has('enabled')) instance.enabled = enabled as boolean;
    if (snapshot.has('failureMode')) instance.failureMode = failureMode as 'open' | 'closed';
    normalized.push(instance);
  }
  return normalized;
}

export async function validateEnabledMiddleware(
  middleware: MiddlewareInstanceConfig[],
  context: ToolContext,
): Promise<MiddlewareInstanceConfig[]> {
  const enabled = structuredClone(middleware.filter((instance) => instance.enabled !== false));
  if (enabled.length > 0) {
    if (!context.middlewareValidator) {
      throw new Error('middleware configuration validator unavailable');
    }
    await context.middlewareValidator.validate(enabled);
  }
  return structuredClone(middleware);
}

const environmentSchema = {
  type: 'string',
  description: 'Target environment overlay; omit to edit the base participant.',
} as const;

export function targetEnvironment(context: ToolContext, value: unknown): string | null {
  return resolveWriteEnvironment(
    value,
    context.allowedEnvironments ?? context.config?.environments,
  );
}

export const middlewareSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, pattern: '\\S' },
      type: { type: 'string', minLength: 1, pattern: '\\S' },
      enabled: { type: 'boolean' },
      failureMode: { type: 'string', enum: ['open', 'closed'] },
      config: { type: 'object' },
    },
    required: ['id', 'type', 'config'],
    additionalProperties: false,
  },
} as const;

export const createAgentTool: Tool = {
  name: 'create_agent',
  description: 'Create a new agent participant in the collective.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      systemPrompt: { type: 'string' },
      model: { type: 'object', properties: { model: { type: 'string' } }, required: ['model'] },
      tools: {
        type: 'object',
        description:
          'Map of tool name to policy. A policy is "auto", "requires_approval", or ' +
          '{ policy: "auto" | "requires_approval", scope?: { <arg>: {...} } } where scope ' +
          'is keyed by top-level argument name. Absent tools are hidden from the agent.',
      },
      maxIterations: { type: 'number' },
      middleware: middlewareSchema,
      defaultWorkspace: defaultWorkspaceSchema,
      workspaceRoot: {
        type: 'string',
        description:
          'Base directory for file tools and default process execution. Absolute or ' +
          'relative to the collective workspace root. Omit to inherit the collective root.',
      },
      groups: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description: 'Group tags. Omit or pass null for no groups.',
      },
      contacts: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description: 'Participant IDs this participant may reach. Omit or pass null to stay open.',
      },
      contactGroups: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description: 'Group names this participant may reach. Omit or pass null for none.',
      },
      environment: environmentSchema,
    },
    required: ['id', 'name', 'systemPrompt', 'model'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const { id, name, systemPrompt, model, tools, maxIterations, middleware, workspaceRoot } =
      args as {
        id: string;
        name: string;
        systemPrompt: string;
        model: ModelConfig;
        tools?: Record<string, ToolPolicy>;
        maxIterations?: number;
        middleware?: unknown;
        workspaceRoot?: string;
      };
    try {
      if (tools !== undefined) {
        const validated = validateToolsMap(context.toolRegistry, tools);
        if (!validated.ok) throw new Error(validated.error);
      }
      if (middleware !== undefined && !Array.isArray(middleware)) {
        throw new Error('middleware must be an array when provided');
      }
      let participantRoot: string | undefined;
      if (typeof workspaceRoot === 'string' && workspaceRoot.trim() !== '') {
        const problem = await workspaceRootError(
          workspaceRoot.trim(),
          context.collectiveWorkspaceRoot ?? context.workspaceRoot,
        );
        if (problem) throw new Error(problem);
        participantRoot = workspaceRoot.trim();
      }
      const collective = requireCollective(context);
      const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
      const raw = args as Record<string, unknown>;
      const defaultWorkspace = parseDefaultWorkspace(raw.defaultWorkspace);
      const groups =
        raw.groups === undefined || raw.groups === null ? undefined : parseGroups(raw.groups);
      const contacts =
        raw.contacts === undefined || raw.contacts === null
          ? undefined
          : parseContacts(raw.contacts);
      const contactGroups =
        raw.contactGroups === undefined || raw.contactGroups === null
          ? undefined
          : parseGroups(raw.contactGroups, 'contactGroups');
      if (contacts !== undefined) await validateContactIds(collective, contacts, [id], environment);
      const validatedMiddleware =
        middleware === undefined
          ? undefined
          : await validateEnabledMiddleware(validateMiddleware(middleware), context);
      const config: AgentConfig = {
        id,
        name,
        type: 'agent',
        tools: tools ?? {},
        systemPrompt,
        model: sanitizeModelConfig(model),
        maxIterations: maxIterations ?? 20,
        ...(participantRoot === undefined ? {} : { workspaceRoot: participantRoot }),
        ...(defaultWorkspace === undefined ? {} : { defaultWorkspace }),
        ...(groups === undefined ? {} : { groups }),
        ...(contacts === undefined ? {} : { contacts }),
        ...(contactGroups === undefined ? {} : { contactGroups }),
        status: 'active',
        ...(validatedMiddleware === undefined
          ? {}
          : { middleware: validatedMiddleware, middlewareRevision: 0 }),
      };
      if (environment === null) await collective.add(config);
      else await collective.addEnv(config, environment);
      return { status: 'success', data: { id } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const retireAgentTool: Tool = {
  name: 'retire_agent',
  description: 'Retire a participant by id.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' }, environment: environmentSchema },
    required: ['id'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { id } = args as { id: string };
    try {
      const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
      const collective = requireCollective(context);
      const participant = await requireTargetParticipant(context, id, environment);
      await collective.retire(id, { environment });
      if (participant.type === 'external') context.externalTurns?.abortParticipant(id);
      return { status: 'success', data: { id } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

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

export const getParticipantTool: Tool = {
  name: 'get_participant',
  description: 'Get a single participant full configuration by id.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Participant ID' },
    },
    required: ['id'],
  },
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
};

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
      environment: environmentSchema,
    },
    required: ['participantId', 'groups'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const { participantId, groups } = args as { participantId: string; groups: unknown };
    try {
      const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
      await requireTargetParticipant(context, participantId, environment);
      const normalized = parseGroups(groups);
      await requireCollective(context).update(
        participantId,
        { groups: normalized },
        { environment },
      );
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
      environment: environmentSchema,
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
      const environment = targetEnvironment(context, raw.environment);
      const target = await requireTargetParticipant(context, participantId, environment);
      const collective = requireCollective(context);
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
      if (Array.isArray(patch.contacts))
        await validateContactIds(collective, patch.contacts, [], environment);
      await collective.update(participantId, patch, { environment });
      const updated =
        (environment === null
          ? collective.get(participantId)
          : await collective.getEffective(participantId, environment)) ?? target;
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

export const setToolPolicyTool: Tool = {
  name: 'set_tool_policy',
  description: "Set a participant's policy for a specific tool.",
  parameters: {
    type: 'object',
    properties: {
      participantId: { type: 'string' },
      tool: { type: 'string' },
      policy: { type: 'string', enum: ['auto', 'requires_approval'] },
      scope: {
        type: 'object',
        description:
          'Argument scope keyed by argument name. Pass {} to clear; omit to keep the existing scope.',
      },
      environment: environmentSchema,
    },
    required: ['participantId', 'tool', 'policy'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { participantId, tool, policy, scope } = args as {
      participantId: string;
      tool: string;
      policy: 'auto' | 'requires_approval';
      scope?: ToolScope;
    };
    // Authorization is the caller's own tool policy: holding set_tool_policy is
    // the grant to manage policies for any participant, regardless of type.
    try {
      const raw = args as Record<string, unknown>;
      const environment = targetEnvironment(context, raw.environment);
      const collective = requireCollective(context);
      const participant = await requireTargetParticipant(context, participantId, environment);
      const existing = normalizeToolPolicy(participant.tools[tool]);

      let next: ToolPolicy;
      if (scope === undefined) {
        const validated = validateToolPolicy(context.toolRegistry?.get(tool), policy);
        if (!validated.ok) return { status: 'error', error: validated.error };
        next = existing?.scope ? { policy, scope: existing.scope } : policy;
      } else if (Object.keys(scope).length === 0) {
        const validated = validateToolPolicy(context.toolRegistry?.get(tool), policy);
        if (!validated.ok) return { status: 'error', error: validated.error };
        next = validated.policy;
      } else {
        const validated = validateToolPolicy(context.toolRegistry?.get(tool), { policy, scope });
        if (!validated.ok) return { status: 'error', error: validated.error };
        next = validated.policy;
      }

      if (environment === null) {
        const tools = { ...participant.tools, [tool]: next };
        await collective.update(participantId, { tools }, { environment });
      } else {
        await collective.update(participantId, { tools: { [tool]: next } }, { environment });
      }
      return { status: 'success', data: { participantId, tool, policy: next } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const removeToolPolicyTool: Tool = {
  name: 'remove_tool_policy',
  description:
    "Remove a tool from a participant's tools map, hiding it from the LLM. " +
    'The tool will no longer be visible or callable by the participant.',
  parameters: {
    type: 'object',
    properties: {
      participantId: { type: 'string' },
      tool: { type: 'string' },
      environment: environmentSchema,
    },
    required: ['participantId', 'tool'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const { participantId, tool } = args as { participantId: string; tool: string };
    try {
      const raw = args as Record<string, unknown>;
      const environment = targetEnvironment(context, raw.environment);
      const collective = requireCollective(context);
      const participant = await requireTargetParticipant(context, participantId, environment);
      if (environment === null) {
        const tools = { ...participant.tools };
        delete tools[tool];
        await collective.update(participantId, { tools }, { environment });
      } else {
        await collective.update(participantId, { tools: { [tool]: null } }, { environment });
      }
      return { status: 'success', data: { participantId, tool } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const setParticipantMiddlewareTool: Tool = {
  name: 'set_participant_middleware',
  description: "Replace a participant's ordered middleware configuration.",
  parameters: {
    type: 'object',
    properties: {
      participantId: { type: 'string' },
      middleware: middlewareSchema,
      environment: environmentSchema,
    },
    required: ['participantId', 'middleware'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const input = isPlainObject(args) ? args : {};
    if (typeof input.participantId !== 'string') {
      return { status: 'error', error: 'participantId must be a string' };
    }
    if (!Array.isArray(input.middleware)) {
      return { status: 'error', error: 'middleware must be an array' };
    }
    try {
      const middleware = await validateEnabledMiddleware(
        validateMiddleware(input.middleware),
        context,
      );
      const environment = targetEnvironment(context, input.environment);
      await requireTargetParticipant(context, input.participantId, environment);
      const participant = await requireCollective(context).replaceMiddleware(
        input.participantId,
        middleware,
        { environment },
      );
      return {
        status: 'success',
        data: {
          participantId: participant.id,
          middleware: structuredClone(participant.middleware ?? []),
          revision: participant.middlewareRevision,
        },
      };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

type MessageWithAlternates = MessageData & {
  alternates?: Array<{ id: string; content: string; timestamp: string; status: string }>;
};

function withAlternates(conversationMessages: Record<string, MessageData>, chain: MessageData[]) {
  const activeIds = new Set(chain.map((m) => m.id));
  return chain.map((message): MessageWithAlternates => {
    const alternates = Object.values(conversationMessages)
      .filter((candidate) => candidate.id !== message.id)
      .filter((candidate) => candidate.parentId === message.parentId)
      .filter((candidate) => !activeIds.has(candidate.id))
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      .map((candidate) => ({
        id: candidate.id,
        content: candidate.content,
        timestamp: candidate.timestamp,
        status: candidate.status,
      }));

    return alternates.length > 0 ? { ...message, alternates } : message;
  });
}

export const editMessageTool: Tool = {
  name: 'edit_message',
  description: 'Edit an existing message by creating a new branch node.',
  parameters: {
    type: 'object',
    properties: {
      conversationId: { type: 'string' },
      messageId: { type: 'string' },
      newContent: { type: 'string' },
    },
    required: ['conversationId', 'messageId', 'newContent'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const input = args as { conversationId?: unknown; messageId?: unknown; newContent?: unknown };
    if (
      typeof input.conversationId !== 'string' ||
      typeof input.messageId !== 'string' ||
      typeof input.newContent !== 'string'
    ) {
      return {
        status: 'error',
        error: 'conversationId, messageId, and newContent must be strings',
      };
    }
    const { conversationId, messageId, newContent } = input;
    if (!context.conversationStore) {
      return { status: 'error', error: 'conversationStore unavailable in context' };
    }
    try {
      const { after: updated } = await context.conversationStore.mutate(
        conversationId,
        (conversation) => editMessage(conversation, messageId, newContent),
      );
      return {
        status: 'success',
        data: {
          newMessageId: updated.activeBranchHead,
          activeBranchHead: updated.activeBranchHead,
        },
      };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export function switchConversationBranch(
  conversation: ConversationData,
  messageId: string,
): ConversationData {
  const target = conversation.messages[messageId];
  if (!target) throw new Error(`Message not found: ${messageId}`);

  const messages: Record<string, MessageData> = { ...conversation.messages };
  const summary = Object.values(messages).find(
    (message) => message.type === 'summary' && message.compacts?.includes(messageId),
  );

  if (target.status === 'compacted' && summary?.compacts?.length) {
    for (const id of summary.compacts) {
      messages[id] = { ...messages[id], status: 'active' };
    }
    messages[summary.id] = { ...summary, status: 'superseded', supersededBy: messageId };
    const lastCompactedId = summary.compacts[summary.compacts.length - 1];
    for (const message of Object.values(messages)) {
      if (message.parentId === summary.id) {
        messages[message.id] = { ...message, parentId: lastCompactedId };
      }
    }
    const head =
      conversation.activeBranchHead === summary.id
        ? lastCompactedId
        : conversation.activeBranchHead;
    return {
      ...conversation,
      updatedAt: new Date().toISOString(),
      activeBranchHead: head,
      messages,
    };
  }

  const activeSibling = Object.values(messages).find(
    (message) =>
      message.id !== messageId &&
      message.parentId === target.parentId &&
      message.status === 'active',
  );
  if (activeSibling) {
    messages[activeSibling.id] = {
      ...activeSibling,
      status: 'superseded',
      supersededBy: messageId,
    };
  }
  messages[messageId] = { ...target, status: 'active' };

  let head = messageId;
  for (;;) {
    const child = Object.values(messages).find(
      (message) => message.parentId === head && message.status === 'active',
    );
    if (!child) break;
    head = child.id;
  }

  return { ...conversation, updatedAt: new Date().toISOString(), activeBranchHead: head, messages };
}

export const switchBranchTool: Tool = {
  name: 'switch_branch',
  description: 'Switch the active conversation branch to a sibling message.',
  parameters: {
    type: 'object',
    properties: { conversationId: { type: 'string' }, messageId: { type: 'string' } },
    required: ['conversationId', 'messageId'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const input = args as { conversationId?: unknown; messageId?: unknown };
    if (typeof input.conversationId !== 'string' || typeof input.messageId !== 'string') {
      return { status: 'error', error: 'conversationId and messageId must be strings' };
    }
    const { conversationId, messageId } = input;
    if (!context.conversationStore) {
      return { status: 'error', error: 'conversationStore unavailable in context' };
    }
    try {
      const { after: updated } = await context.conversationStore.mutate(
        conversationId,
        (conversation) => switchConversationBranch(conversation, messageId),
      );
      return { status: 'success', data: { activeBranchHead: updated.activeBranchHead } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const pruneMessageTool: Tool = {
  name: 'prune_message',
  description: 'Prune a message from the active conversation chain.',
  parameters: {
    type: 'object',
    properties: {
      conversationId: { type: 'string' },
      messageId: { type: 'string' },
    },
    required: ['conversationId', 'messageId'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const input = args as { conversationId?: unknown; messageId?: unknown };
    if (typeof input.conversationId !== 'string' || typeof input.messageId !== 'string') {
      return { status: 'error', error: 'conversationId and messageId must be strings' };
    }
    const { conversationId, messageId } = input;
    if (!context.conversationStore) {
      return { status: 'error', error: 'conversationStore unavailable in context' };
    }
    try {
      const { after: updated } = await context.conversationStore.mutate(
        conversationId,
        (conversation) => pruneMessage(conversation, messageId, context.participant.id),
      );
      return { status: 'success', data: { activeBranchHead: updated.activeBranchHead } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const generateTool: Tool = {
  name: 'generate',
  description: 'Trigger an agent response from the active branch or re-run a selected message.',
  parameters: {
    type: 'object',
    properties: {
      conversationId: { type: 'string' },
      agentId: { type: 'string' },
      messageId: {
        type: 'string',
        description: 'Optional user prompt to answer again or assistant reply to regenerate.',
      },
    },
    required: ['conversationId', 'agentId'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const input = args as { conversationId?: unknown; agentId?: unknown; messageId?: unknown };
    if (typeof input.conversationId !== 'string' || typeof input.agentId !== 'string') {
      return { status: 'error', error: 'conversationId and agentId must be strings' };
    }
    const { conversationId, agentId, messageId } = input;
    if (messageId !== undefined && (typeof messageId !== 'string' || !messageId)) {
      return { status: 'error', error: 'messageId must be a non-empty string' };
    }
    if (!context.messageRouter) {
      return { status: 'error', error: 'messageRouter unavailable in context' };
    }
    try {
      const participant = requireCollective(context).get(agentId);
      if (!participant) return { status: 'error', error: `Participant not found: ${agentId}` };
      if (participant.type !== 'agent') {
        return { status: 'error', error: `Participant ${agentId} is not an agent` };
      }
      const result = await context.messageRouter.generate(
        conversationId,
        agentId,
        context,
        messageId,
      );
      if (result.status === 'error') {
        return { status: 'error', error: result.error ?? 'Generate failed' };
      }
      return { status: 'success', data: { status: 'success' } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const getConversationTool: Tool = {
  name: 'get_conversation',
  description: 'Load a conversation, its active message chain, and any sub-threads.',
  parameters: {
    type: 'object',
    properties: { conversationId: { type: 'string' } },
    required: ['conversationId'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { conversationId } = args as { conversationId: string };
    if (!context.conversationStore) {
      return { status: 'error', error: 'conversationStore unavailable in context' };
    }
    const conversation = await context.conversationStore.load(conversationId);
    if (!conversation)
      return { status: 'error', error: `Conversation not found: ${conversationId}` };
    const chain = getActiveChain(conversation);

    // Find sub-threads (child conversations linked to this one)
    const subThreadList = await context.conversationStore.listByParent(conversationId);
    const subThreads: Record<string, unknown> = {};
    for (const st of subThreadList) {
      if (st.parentToolCallId) {
        subThreads[st.parentToolCallId] = {
          id: st.id,
          title: resolveConversationTitle(st, context.participant.id),
          sharedTitle: st.title,
          messages: getActiveChain(st),
          parentConversationId: st.parentConversationId,
          parentToolCallId: st.parentToolCallId,
        };
      }
    }

    return {
      status: 'success',
      data: {
        id: conversation.id,
        title: resolveConversationTitle(conversation, context.participant.id),
        sharedTitle: conversation.title,
        titles:
          conversation.titles === undefined ? undefined : structuredClone(conversation.titles),
        status: getConversationStatus(conversation),
        tags: conversation.tags === undefined ? [] : [...conversation.tags],
        origin:
          conversation.origin === undefined ? undefined : structuredClone(conversation.origin),
        middlewareState:
          conversation.middlewareState === undefined
            ? undefined
            : structuredClone(conversation.middlewareState),
        messages: withAlternates(conversation.messages, chain),
        parentConversationId: conversation.parentConversationId,
        parentToolCallId: conversation.parentToolCallId,
        subThreads,
      },
    };
  },
};

export const modifyConversationTool: Tool = {
  name: 'modify_conversation',
  description: 'Update conversation title, lifecycle status, or tags.',
  parameters: {
    type: 'object',
    properties: {
      conversationId: { type: 'string' },
      title: { type: 'string' },
      titleScope: { type: 'string', enum: ['shared', 'participant'] },
      titleMode: { type: 'string', enum: ['replace', 'first_write_wins'] },
      status: { type: 'string', enum: ['active', 'archived'] },
      addTags: { type: 'array', items: { type: 'string' } },
      removeTags: { type: 'array', items: { type: 'string' } },
    },
    required: ['conversationId'],
  } as JSONSchema,
  async execute(args, context): Promise<ToolResult> {
    const input =
      typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
    const titleScope = input.titleScope ?? 'shared';
    const titleMode = input.titleMode ?? 'replace';
    const stringArray = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((item) => typeof item === 'string');
    if (
      typeof input.conversationId !== 'string' ||
      (input.title !== undefined && typeof input.title !== 'string') ||
      (titleScope !== 'shared' && titleScope !== 'participant') ||
      (titleMode !== 'replace' && titleMode !== 'first_write_wins') ||
      (input.status !== undefined && input.status !== 'active' && input.status !== 'archived') ||
      (input.addTags !== undefined && !stringArray(input.addTags)) ||
      (input.removeTags !== undefined && !stringArray(input.removeTags))
    ) {
      return {
        status: 'error',
        error:
          'Invalid modify_conversation arguments: conversationId and title must be strings; titleScope, titleMode, status, addTags, and removeTags must use supported values',
      };
    }
    if (!context.conversationStore) {
      return { status: 'error', error: 'conversationStore unavailable in context' };
    }

    const mutation: ConversationMutation = {
      titleMode,
      status: input.status as ConversationMutation['status'],
      addTags: input.addTags as string[] | undefined,
      removeTags: input.removeTags as string[] | undefined,
    };
    if (typeof input.title === 'string') {
      mutation.title = {
        scope: titleScope,
        participantId: titleScope === 'participant' ? context.participant.id : undefined,
        value: input.title,
      };
    }

    try {
      const result = await context.conversationStore.mutate(input.conversationId, (conversation) =>
        applyConversationMutation(conversation, mutation),
      );
      const conversation = result.after;
      return {
        status: 'success',
        data: {
          id: conversation.id,
          title: resolveConversationTitle(conversation, context.participant.id),
          sharedTitle: conversation.title,
          titles: conversation.titles,
          status: getConversationStatus(conversation),
          tags: conversation.tags ?? [],
          origin: conversation.origin,
        },
      };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const setCredentialTool: Tool = {
  name: 'set_credential',
  description: "Set (hash and store) a participant's authentication secret.",
  parameters: {
    type: 'object',
    properties: {
      participantId: { type: 'string' },
      secret: { type: 'string' },
    },
    required: ['participantId', 'secret'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { participantId, secret } = args as { participantId: string; secret: string };
    if (participantId !== context.participant.id && context.participant.operator !== true) {
      return {
        status: 'error',
        error: 'Only an operator can set another participant’s credential',
      };
    }
    if (!context.credentialStore) {
      return { status: 'error', error: 'credentialStore unavailable in context' };
    }
    try {
      await context.credentialStore.setCredential(participantId, secret);
      return { status: 'success', data: { participantId } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const modifyAgentTool: Tool = {
  name: 'modify_agent',
  description:
    'Update an existing agent — name, model, system prompt, max iterations, tool policies.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Participant ID' },
      name: { type: 'string' },
      model: { type: 'object', properties: { model: { type: 'string' } }, required: ['model'] },
      systemPrompt: { type: 'string' },
      maxIterations: { type: 'number' },
      tools: {
        type: 'object',
        description:
          'Tools map. Base writes replace the whole map ({} clears all access); environment ' +
          'writes merge supplied entries into the existing overlay ({} is a no-op). Omit to keep. ' +
          'Each policy is "auto", "requires_approval", or ' +
          '{ policy: "auto" | "requires_approval", scope?: { <arg>: {...} } } where scope ' +
          'is keyed by top-level argument name.',
      },
      defaultWorkspace: defaultWorkspaceSchema,
      workspaceRoot: {
        type: 'string',
        description:
          'Base directory for file tools and default process execution. Absolute or ' +
          'relative to the collective workspace root. Omit to keep the existing value; ' +
          'pass an empty string (or null) to inherit the collective default.',
      },
      groups: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description: 'Group tags. Omit to keep; pass null to clear; pass an array to replace.',
      },
      contacts: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description:
          'Participant IDs this participant may reach. Omit to keep; pass null to clear; ' +
          'pass an array to replace.',
      },
      contactGroups: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description:
          'Group names this participant may reach. Omit to keep; pass null to clear; ' +
          'pass an array to replace.',
      },
      environment: environmentSchema,
    },
    required: ['id'],
  } as JSONSchema,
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
      const defaultWorkspace = parseDefaultWorkspace(raw.defaultWorkspace);
      if (tools !== undefined) {
        const validated = validateToolsMap(context.toolRegistry, tools);
        if (!validated.ok) throw new Error(validated.error);
      }
      const collective = requireCollective(context);
      // Enforce target visibility: a restricted caller must not read or modify a
      // participant outside its address book. Self is always visible.
      const existing = await requireTargetParticipant(context, id, environment);
      if (existing.type !== 'agent') {
        return { status: 'error', error: `Participant ${id} is not an agent` };
      }

      const source = existing as AgentConfig;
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
        if (Object.hasOwn(raw, 'defaultWorkspace')) patch.defaultWorkspace = defaultWorkspace;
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
          patch.contacts = raw.contacts === null ? undefined : parseContacts(raw.contacts);
        }
        if (Object.hasOwn(raw, 'contactGroups')) {
          patch.contactGroups =
            raw.contactGroups === null
              ? undefined
              : parseGroups(raw.contactGroups, 'contactGroups');
        }
        if (patch.contacts !== undefined)
          await validateContactIds(collective, patch.contacts, [], environment);
        await collective.update(id, patch);
      } else {
        const patch: Record<string, unknown> = {};
        if (Object.hasOwn(raw, 'defaultWorkspace'))
          patch.defaultWorkspace = defaultWorkspace ?? null;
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
            raw.contactGroups === null ? null : parseGroups(raw.contactGroups, 'contactGroups');
        }
        if (Array.isArray(patch.contacts))
          await validateContactIds(collective, patch.contacts, [], environment);
        await collective.update(id, patch, { environment });
      }

      const updated =
        (environment === null
          ? collective.get(id)
          : await collective.getEffective(id, environment)) ?? existing;
      return { status: 'success', data: updated };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const listToolsTool: Tool = {
  name: 'list_tools',
  description:
    'List all registered tool names plus the calling participant’s own tool policy (for UI gating).',
  parameters: { type: 'object', properties: {}, required: [] },
  async execute(_rawArgs: unknown, context: ToolContext): Promise<ToolResult> {
    const toolRegistry = context.toolRegistry;
    if (!toolRegistry) return { status: 'error', error: 'toolRegistry unavailable' };

    const callerPolicy: Record<
      string,
      { policy: 'auto' | 'requires_approval'; scope?: ToolScope }
    > = {};
    for (const [tool, policy] of Object.entries(context.participant.tools ?? {})) {
      const normalized = normalizeToolPolicy(policy);
      if (normalized) callerPolicy[tool] = normalized;
    }

    const parameters: Record<string, JSONSchema> = {};
    for (const name of toolRegistry.listAll()) {
      const tool = toolRegistry.get(name);
      if (tool) parameters[name] = tool.parameters;
    }

    return { status: 'success', data: { tools: toolRegistry.listAll(), callerPolicy, parameters } };
  },
};

export const listConversationsTool: Tool = {
  name: 'list_conversations',
  description:
    'List conversations. Pass participantId to filter to conversations involving that participant.',
  parameters: {
    type: 'object',
    properties: {
      participantId: {
        type: 'string',
        description: 'Only return conversations where this participant is a sender or recipient.',
      },
      since: {
        type: 'string',
        description: 'ISO 8601 timestamp — only return conversations updated after this time.',
      },
      status: { type: 'string', enum: ['active', 'archived', 'all'] },
      tags: { type: 'array', items: { type: 'string' } },
    },
  } as JSONSchema,
  async execute(args, context: ToolContext): Promise<ToolResult> {
    const input =
      typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
    if (
      (input.participantId !== undefined && typeof input.participantId !== 'string') ||
      (input.since !== undefined && typeof input.since !== 'string') ||
      (input.status !== undefined &&
        input.status !== 'active' &&
        input.status !== 'archived' &&
        input.status !== 'all') ||
      (input.tags !== undefined &&
        (!Array.isArray(input.tags) || !input.tags.every((tag) => typeof tag === 'string')))
    ) {
      return {
        status: 'error',
        error:
          'Invalid list_conversations arguments: participantId and since must be strings; status and tags must use supported values',
      };
    }
    if (!context.conversationStore) {
      return { status: 'error', error: 'conversationStore unavailable in context' };
    }
    try {
      const conversations = await context.conversationStore.list({
        participantId: input.participantId as string | undefined,
        since: input.since as string | undefined,
        status: input.status as 'active' | 'archived' | 'all' | undefined,
        tags: input.tags as string[] | undefined,
        viewerParticipantId: context.participant.id,
      });
      return { status: 'success', data: { conversations } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const deleteConversationTool: Tool = {
  name: 'delete_conversation',
  description:
    'Permanently delete a conversation and any nested sub-threads (agent-to-agent delegations).',
  parameters: {
    type: 'object',
    properties: {
      conversationId: {
        type: 'string',
        description: 'The conversation to delete.',
      },
    },
    required: ['conversationId'],
  },
  async execute(args: { conversationId: string }, context: ToolContext): Promise<ToolResult> {
    if (!context.conversationStore) {
      return { status: 'error', error: 'conversationStore unavailable in context' };
    }
    const { conversationId } = args;
    try {
      await context.conversationStore.delete(conversationId);
      return { status: 'success', data: { deleted: true } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const queryUsageTool: Tool = {
  name: 'query_usage',
  description: 'Query token usage and cost across conversations. Returns aggregated totals.',
  parameters: {
    type: 'object',
    properties: {
      conversationId: { type: 'string', description: 'Scope to one conversation.' },
      participantId: {
        type: 'string',
        description: 'Scope to conversations involving this participant.',
      },
      modelId: { type: 'string', description: 'Filter to a specific model.' },
      providerId: { type: 'string', description: 'Filter to a specific provider.' },
      since: { type: 'string', description: 'ISO 8601 — only messages after this time.' },
      until: { type: 'string', description: 'ISO 8601 — only messages before this time.' },
      groupBy: {
        type: 'string',
        enum: ['model', 'participant', 'conversation', 'day'],
        description: 'Group results by this dimension. Default: totals only.',
      },
    },
  } as JSONSchema,
  async execute(args, context: ToolContext): Promise<ToolResult> {
    if (!context.conversationStore) {
      return { status: 'error', error: 'conversationStore unavailable in context' };
    }
    try {
      const filter: UsageFilter = {
        conversationId: (args as { conversationId?: string }).conversationId,
        participantId: (args as { participantId?: string }).participantId,
        modelId: (args as { modelId?: string }).modelId,
        providerId: (args as { providerId?: string }).providerId,
        since: (args as { since?: string }).since,
        until: (args as { until?: string }).until,
      };
      const groupBy = (args as { groupBy?: GroupBy }).groupBy;
      const query = new UsageQuery(context.conversationStore);
      const report = await query.query({ ...filter, groupBy });
      return { status: 'success', data: report };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const listModelsTool: Tool = {
  name: 'list_models',
  description: 'List available models with their current pricing rates.',
  parameters: { type: 'object', properties: {}, required: [] } as JSONSchema,
  async execute(_args, context: ToolContext): Promise<ToolResult> {
    try {
      const collective = requireCollective(context);
      const providers = collective.list().filter((p) => (p.type as string) === 'provider');
      const models: Array<{ id: string; providerId: string; name?: string }> = [];
      for (const p of providers) {
        if (p.id) {
          models.push({ id: p.id, providerId: p.id, name: p.name });
        }
      }
      return { status: 'success', data: models };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const managementTools: Tool[] = [
  createAgentTool,
  retireAgentTool,
  listParticipantsTool,
  getParticipantTool,
  getParticipantGroupsTool,
  setParticipantGroupsTool,
  getParticipantContactsTool,
  setParticipantContactsTool,
  setToolPolicyTool,
  removeToolPolicyTool,
  setParticipantMiddlewareTool,
  editMessageTool,
  pruneMessageTool,
  generateTool,
  switchBranchTool,
  getConversationTool,
  modifyConversationTool,
  setCredentialTool,
  modifyAgentTool,
  listToolsTool,
  listConversationsTool,
  deleteConversationTool,
  queryUsageTool,
  setSecretTool,
  listSecretsTool,
];

export function createManagementTools(deps: {
  collective: Collective;
  storage: Storage;
  toolRegistry: ToolRegistryLike;
  credentialStore?: CredentialStore;
  secretStore?: SecretStore;
  conversationStore?: ConversationStore;
}): Tool[] {
  const context = {
    participant: { id: 'operator', name: 'operator', type: 'operator' } as any,
    collective: deps.collective,
    storage: deps.storage,
    toolRegistry: deps.toolRegistry,
    credentialStore: deps.credentialStore,
    secretStore: deps.secretStore,
    conversationStore: deps.conversationStore,
    workspaceRoot: '/tmp',
    collectiveWorkspaceRoot: '/tmp',
  } as unknown as ToolContext;

  return managementTools.map((tool) => ({
    ...tool,
    execute: (args: unknown) => tool.execute(args, context),
  }));
}
