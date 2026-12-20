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
import {
  middlewareSchema,
  requireTargetParticipant,
  targetEnvironment,
  validateEnabledMiddleware,
  validateMiddleware,
} from './management-tools.js';
import { validateEffectiveParticipant } from '../collective/participant-merge.js';
import { validateExternalTemplate } from '../external/prompt.js';
import { ExternalTokenStore } from '../external/ExternalTokenStore.js';

function requireCollective(context: ToolContext) {
  if (!context.collective) throw new Error('collective unavailable in context');
  return context.collective;
}

const harnessSchema = {
  type: 'object',
  properties: {
    adapter: { type: 'string' },
    command: { type: 'string', nullable: true },
    model: { type: 'string', nullable: true },
    timeoutMs: { type: 'integer', nullable: true },
    promptTemplate: { type: 'string', nullable: true },
    approvalPromptTemplate: { type: 'string', nullable: true },
    systemPrompt: { type: 'string', nullable: true },
    systemPromptMode: { type: 'string', enum: ['append', 'replace'], nullable: true },
    mcp: {
      type: 'object',
      nullable: true,
      properties: {
        serverName: { type: 'string', nullable: true },
        instructions: { type: 'string', nullable: true },
      },
    },
    options: { type: 'object', nullable: true },
  },
  required: ['adapter'],
} as const;

type HarnessOptionalKey =
  | 'command'
  | 'model'
  | 'timeoutMs'
  | 'promptTemplate'
  | 'approvalPromptTemplate'
  | 'systemPrompt'
  | 'systemPromptMode'
  | 'options';

interface ParsedHarness {
  harness: ExternalHarnessConfig;
  cleared: HarnessOptionalKey[];
  mcp?: {
    provided: boolean;
    clear: boolean;
    cleared: Array<'serverName' | 'instructions'>;
  };
}

function parseHarnessInternal(value: unknown, allowNull: boolean): ParsedHarness {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('harness must be an object');
  }
  const raw = value as Record<string, unknown>;
  const adapter = typeof raw.adapter === 'string' ? raw.adapter.trim() : '';
  if (adapter === '') throw new Error('external.harness.adapter is required');
  const harness: ExternalHarnessConfig = { adapter };
  const cleared: HarnessOptionalKey[] = [];
  const isCleared = (field: string, fieldValue: unknown): boolean => {
    if (fieldValue !== null) return false;
    if (!allowNull) return false;
    cleared.push(field as HarnessOptionalKey);
    return true;
  };
  if (raw.command !== undefined && !isCleared('command', raw.command)) {
    if (typeof raw.command !== 'string' || raw.command.trim() === '') {
      throw new Error('external.harness.command must be a non-empty string');
    }
    harness.command = raw.command.trim();
  }
  if (raw.model !== undefined && !isCleared('model', raw.model)) {
    if (typeof raw.model !== 'string' || raw.model.trim() === '') {
      throw new Error('external.harness.model must be a non-empty string');
    }
    harness.model = raw.model.trim();
  }
  if (raw.timeoutMs !== undefined && !isCleared('timeoutMs', raw.timeoutMs)) {
    if (
      typeof raw.timeoutMs !== 'number' ||
      !Number.isInteger(raw.timeoutMs) ||
      raw.timeoutMs < 1
    ) {
      throw new Error('external.harness.timeoutMs must be a positive integer');
    }
    harness.timeoutMs = raw.timeoutMs;
  }
  if (raw.promptTemplate !== undefined && !isCleared('promptTemplate', raw.promptTemplate)) {
    if (typeof raw.promptTemplate !== 'string') {
      throw new Error('external.harness.promptTemplate must be a non-empty string');
    }
    const problem = validateExternalTemplate(raw.promptTemplate, 'prompt');
    if (problem) throw new Error(`external.harness.${problem}`);
    harness.promptTemplate = raw.promptTemplate;
  }
  if (
    raw.approvalPromptTemplate !== undefined &&
    !isCleared('approvalPromptTemplate', raw.approvalPromptTemplate)
  ) {
    if (typeof raw.approvalPromptTemplate !== 'string') {
      throw new Error('external.harness.approvalPromptTemplate must be a non-empty string');
    }
    const problem = validateExternalTemplate(raw.approvalPromptTemplate, 'approval');
    if (problem) throw new Error(`external.harness.${problem}`);
    harness.approvalPromptTemplate = raw.approvalPromptTemplate;
  }
  if (raw.systemPrompt !== undefined && !isCleared('systemPrompt', raw.systemPrompt)) {
    if (typeof raw.systemPrompt !== 'string') {
      throw new Error('external.harness.systemPrompt must be a string');
    }
    harness.systemPrompt = raw.systemPrompt;
  }
  if (raw.systemPromptMode !== undefined && !isCleared('systemPromptMode', raw.systemPromptMode)) {
    if (raw.systemPromptMode !== 'append' && raw.systemPromptMode !== 'replace') {
      throw new Error('external.harness.systemPromptMode must be "append" or "replace"');
    }
    harness.systemPromptMode = raw.systemPromptMode;
  }
  let mcpInfo: ParsedHarness['mcp'];
  if (raw.mcp === null && allowNull) {
    mcpInfo = { provided: true, clear: true, cleared: [] };
  } else if (raw.mcp !== undefined) {
    if (typeof raw.mcp !== 'object' || raw.mcp === null || Array.isArray(raw.mcp)) {
      throw new Error('external.harness.mcp must be an object');
    }
    const mcpRaw = raw.mcp as Record<string, unknown>;
    const mcp: NonNullable<ExternalHarnessConfig['mcp']> = {};
    const clearedMcp: Array<'serverName' | 'instructions'> = [];
    if (mcpRaw.serverName === null && allowNull) clearedMcp.push('serverName');
    else if (mcpRaw.serverName !== undefined) {
      if (
        typeof mcpRaw.serverName !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(mcpRaw.serverName.trim())
      ) {
        throw new Error('external.harness.mcp.serverName must match ^[A-Za-z0-9][A-Za-z0-9_-]*$');
      }
      mcp.serverName = mcpRaw.serverName.trim();
    }
    if (mcpRaw.instructions === null && allowNull) clearedMcp.push('instructions');
    else if (mcpRaw.instructions !== undefined) {
      if (typeof mcpRaw.instructions !== 'string') {
        throw new Error('external.harness.mcp.instructions must be a string');
      }
      mcp.instructions = mcpRaw.instructions;
    }
    harness.mcp = mcp;
    mcpInfo = { provided: true, clear: false, cleared: clearedMcp };
  }
  if (raw.options !== undefined && !isCleared('options', raw.options)) {
    if (typeof raw.options !== 'object' || raw.options === null || Array.isArray(raw.options)) {
      throw new Error('external.harness.options must be an object');
    }
    harness.options = raw.options as Record<string, unknown>;
  }
  return { harness, cleared, ...(mcpInfo === undefined ? {} : { mcp: mcpInfo }) };
}

function parseHarness(value: unknown): ExternalHarnessConfig {
  return parseHarnessInternal(value, false).harness;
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
      middleware: middlewareSchema,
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
      const middleware = raw.middleware;
      if (middleware !== undefined && !Array.isArray(middleware)) {
        throw new Error('middleware must be an array when provided');
      }
      const tools = (raw.tools ?? {}) as Record<string, unknown>;
      if (raw.tools !== undefined) {
        const validated = validateToolsMap(context.toolRegistry, raw.tools as never);
        if (!validated.ok) throw new Error(validated.error);
      }
      const collective = requireCollective(context);
      const environment = targetEnvironment(context, raw.environment);
      const validatedMiddleware =
        middleware === undefined
          ? undefined
          : await validateEnabledMiddleware(validateMiddleware(middleware), context);
      const common = commonParticipantFields(raw);
      if (common.contacts !== undefined) {
        await validateContactIds(collective, common.contacts, [id], environment);
      }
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
        ...(validatedMiddleware === undefined
          ? {}
          : { middleware: validatedMiddleware, middlewareRevision: 0 }),
      };
      const errors = validateEffectiveParticipant(config);
      if (errors.length > 0) throw new Error(errors.join('; '));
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
      const cleared = environment === null ? undefined : null;
      const patch: Record<string, unknown> = {};
      if (raw.name !== undefined) patch.name = raw.name;
      if (raw.tools !== undefined) patch.tools = raw.tools;
      if (raw.harness !== undefined) {
        const parsed = parseHarnessInternal(raw.harness, true);
        const merged: ExternalHarnessConfig = { ...existing.harness, ...parsed.harness };
        for (const key of parsed.cleared) delete merged[key];
        if (parsed.mcp?.clear) {
          delete merged.mcp;
        } else if (parsed.mcp?.provided) {
          const mcp = { ...(existing.harness.mcp ?? {}), ...(parsed.harness.mcp ?? {}) };
          for (const key of parsed.mcp.cleared) delete mcp[key];
          if (Object.keys(mcp).length > 0) merged.mcp = mcp;
          else delete merged.mcp;
        }
        patch.harness = merged;
      }
      if (Object.hasOwn(raw, 'approvalAuthority')) {
        patch.approvalAuthority =
          raw.approvalAuthority === null
            ? cleared
            : validateApprovalAuthority(raw.approvalAuthority);
      }
      if (Object.hasOwn(raw, 'defaultWorkspace')) {
        patch.defaultWorkspace = parseDefaultWorkspace(raw.defaultWorkspace) ?? cleared;
      }
      if (Object.hasOwn(raw, 'workspaceRoot')) {
        if (raw.workspaceRoot === null || raw.workspaceRoot === '') {
          patch.workspaceRoot = cleared;
        } else {
          const value = String(raw.workspaceRoot).trim();
          const problem = await workspaceRootError(
            value,
            context.collectiveWorkspaceRoot ?? context.workspaceRoot,
          );
          if (problem) throw new Error(problem);
          patch.workspaceRoot = value;
        }
      }
      if (Object.hasOwn(raw, 'groups')) {
        patch.groups = raw.groups === null ? cleared : parseGroups(raw.groups);
      }
      if (Object.hasOwn(raw, 'contacts')) {
        patch.contacts = raw.contacts === null ? cleared : parseContacts(raw.contacts);
      }
      if (Object.hasOwn(raw, 'contactGroups')) {
        patch.contactGroups =
          raw.contactGroups === null ? cleared : parseGroups(raw.contactGroups, 'contactGroups');
      }
      if (Array.isArray(patch.contacts)) {
        await validateContactIds(collective, patch.contacts as string[], [id], environment);
      }
      await collective.update(id, patch, { environment });
      return { status: 'success', data: { id } };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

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

export const externalAgentTools: Tool[] = [createExternalAgentTool, modifyExternalAgentTool];

externalAgentTools.push(issueExternalAgentTokenTool, revokeExternalAgentTokenTool);
