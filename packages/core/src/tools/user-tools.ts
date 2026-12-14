import type { ToolPolicy, ToolResult, UserConfig } from '@legion-collective/types';
import type { Tool, ToolContext } from './Tool.js';
import { validateToolsMap } from '../auth/validateToolPolicy.js';
import {
  defaultWorkspaceSchema,
  parseDefaultWorkspace,
  workspaceRootError,
} from '../collective/workspace-root.js';
import { parseContacts, parseGroups, validateContactIds } from '../collective/directory.js';
import { pairTool } from './pair-tool.js';
import { requireTargetParticipant, targetEnvironment } from './management-tools.js';

/**
 * Read/subscription tools every user needs for the web UI to be live: approval
 * events, conversation-list updates, per-conversation messages, stream cancel,
 * and the authoritative pending-approval list (already scoped server-side).
 * Shared with the runtime boot grant so users created after boot start live
 * without a restart. None of these can mutate policies, credentials, or config.
 */
export const USER_SUBSCRIPTION_TOOL_NAMES = [
  'list_pending_approvals',
  'cancel_stream',
  'watch_activity',
  'watch_conversation',
  'watch_conversations',
] as const;

/** Default tool-policy map for a newly created user. */
export function defaultUserSubscriptionTools(): Record<string, ToolPolicy> {
  return Object.fromEntries(USER_SUBSCRIPTION_TOOL_NAMES.map((name) => [name, 'auto']));
}

function requireCollective(context: ToolContext): NonNullable<ToolContext['collective']> {
  if (!context.collective) throw new Error('collective unavailable in context');
  return context.collective;
}

function callerIsOperator(context: ToolContext): boolean {
  return context.participant.operator === true;
}

function toError(err: unknown): ToolResult {
  return { status: 'error', error: err instanceof Error ? err.message : String(err) };
}

export const createUserTool: Tool = {
  name: 'create_user',
  description: 'Create a user participant (a human operator identity with credentials).',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      operator: { type: 'boolean', description: 'Grant operator flag. Default false.' },
      tools: {
        type: 'object',
        description:
          'Map of tool name to policy. A policy is "auto", "requires_approval", or ' +
          '{ policy: "auto" | "requires_approval", scope?: { <arg>: {...} } } where scope ' +
          'is keyed by top-level argument name. Merged over the default read/subscription ' +
          'tools (approvals, conversation and activity streams, cancel_stream); explicit ' +
          'policies override the defaults.',
      },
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
        description: 'Participant IDs this user may reach. Omit or pass null to stay open.',
      },
      contactGroups: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description: 'Group names this user may reach. Omit or pass null for none.',
      },
      environment: {
        type: 'string',
        description: 'Target environment overlay; omit to edit the base participant.',
      },
    },
    required: ['id', 'name'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { id, name, operator, tools, workspaceRoot } = args as {
      id: string;
      name: string;
      operator?: boolean;
      tools?: Record<string, ToolPolicy>;
      workspaceRoot?: string;
    };
    if (operator !== undefined && !callerIsOperator(context)) {
      return { status: 'error', error: 'Only an operator can change the operator flag' };
    }
    if (tools !== undefined) {
      const validated = validateToolsMap(context.toolRegistry, tools);
      if (!validated.ok) return { status: 'error', error: validated.error };
    }
    let participantRoot: string | undefined;
    if (typeof workspaceRoot === 'string' && workspaceRoot.trim() !== '') {
      const problem = await workspaceRootError(
        workspaceRoot.trim(),
        context.collectiveWorkspaceRoot ?? context.workspaceRoot,
      );
      if (problem) return { status: 'error', error: problem };
      participantRoot = workspaceRoot.trim();
    }
    try {
      const raw = args as Record<string, unknown>;
      const defaultWorkspace = parseDefaultWorkspace(raw.defaultWorkspace);
      const collective = requireCollective(context);
      const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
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
      const config: UserConfig = {
        id,
        name,
        type: 'user',
        // Merge the boot-time read/subscription grant so users created after
        // boot are live immediately; explicit policies override the defaults.
        tools: { ...defaultUserSubscriptionTools(), ...(tools ?? {}) },
        ...(participantRoot === undefined ? {} : { workspaceRoot: participantRoot }),
        ...(defaultWorkspace === undefined ? {} : { defaultWorkspace }),
        ...(groups === undefined ? {} : { groups }),
        ...(contacts === undefined ? {} : { contacts }),
        ...(contactGroups === undefined ? {} : { contactGroups }),
        status: 'active',
        ...(operator === undefined ? {} : { operator }),
      };
      if (environment === null) await collective.add(config);
      else await collective.addEnv(config, environment);
      return { status: 'success', data: { id } };
    } catch (err) {
      return toError(err);
    }
  },
};

export const modifyUserTool: Tool = {
  name: 'modify_user',
  description:
    'Update an existing user — name, operator flag, or full-replacement tool policies. ' +
    'Passwords are managed by set_credential.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Participant ID' },
      name: { type: 'string' },
      operator: { type: 'boolean' },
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
          'Participant IDs this user may reach. Omit to keep; pass null to clear; ' +
          'pass an array to replace.',
      },
      contactGroups: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description:
          'Group names this user may reach. Omit to keep; pass null to clear; ' +
          'pass an array to replace.',
      },
      environment: {
        type: 'string',
        description: 'Target environment overlay; omit to edit the base participant.',
      },
    },
    required: ['id'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { id, name, operator, tools, workspaceRoot } = args as {
      id: string;
      name?: string;
      operator?: boolean;
      tools?: Record<string, ToolPolicy>;
      workspaceRoot?: string | null;
    };
    if (operator !== undefined && !callerIsOperator(context)) {
      return { status: 'error', error: 'Only an operator can change the operator flag' };
    }
    if (tools !== undefined) {
      const validated = validateToolsMap(context.toolRegistry, tools);
      if (!validated.ok) return { status: 'error', error: validated.error };
    }
    try {
      const collective = requireCollective(context);
      const raw = args as Record<string, unknown>;
      const defaultWorkspace = parseDefaultWorkspace(raw.defaultWorkspace);
      const environment = targetEnvironment(context, (args as Record<string, unknown>).environment);
      // Enforce target visibility: a restricted caller must not read or modify a
      // participant outside its address book. Self is always visible.
      const existing = await requireTargetParticipant(context, id, environment);
      if (existing.type !== 'user')
        return { status: 'error', error: `Participant ${id} is not a user` };

      if (environment === null) {
        const patch: Partial<UserConfig> = {};
        if (Object.hasOwn(raw, 'defaultWorkspace')) patch.defaultWorkspace = defaultWorkspace;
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
      return toError(err);
    }
  },
};

export const userTools: Tool[] = [createUserTool, modifyUserTool, pairTool];
