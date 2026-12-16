import type {
  ToolResult,
  WorkspaceDefaultDescription,
  WorkspaceDefinition,
  WorkspaceInstance,
  WorkspaceRegistryLike,
} from '@legion-collective/types';
import { workspaceAclAllows } from '@legion-collective/types';
import { getConversationParticipants } from '../conversation/conversation-metadata.js';
import type { Tool, ToolContext } from '../tools/Tool.js';
import { conversationWorkspaceId } from './conversation-workspace.js';
import {
  WorkspaceForbiddenError,
  WorkspaceNotFoundError,
  WorkspaceValidationError,
} from './errors.js';

function registry(context: ToolContext): WorkspaceRegistryLike {
  if (!context.workspaceRegistry) throw new Error('workspace registry unavailable');
  return context.workspaceRegistry;
}

/** Structured tool error; preserves a workspace error code when the cause has one. */
function toolError(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string } | null)?.code;
  return {
    status: 'error',
    error: message,
    ...(typeof code === 'string' ? { data: { code } } : {}),
  };
}

function ok(data: unknown, content: string): ToolResult {
  return { status: 'success', data, content };
}

export const listWorkspacesTool: Tool = {
  name: 'list_workspaces',
  description:
    'List visible workspace definitions and instances, available providers, and the resolved default workspace.',
  parameters: { type: 'object', properties: {} },
  async execute(_args, context): Promise<ToolResult> {
    try {
      const reg = registry(context);
      const definitions = await reg.listDefinitions(context.participant);
      const workspaces: Array<{
        definition: WorkspaceDefinition;
        instances: WorkspaceInstance[];
        canManage: boolean;
      }> = [];
      for (const definition of definitions) {
        workspaces.push({
          definition,
          instances: await reg.listInstances(definition.id, context.participant),
          canManage: workspaceAclAllows(definition.manage, context.participant),
        });
      }
      let defaultWorkspace: WorkspaceDefaultDescription | undefined;
      let defaultError: string | undefined;
      try {
        defaultWorkspace = await reg.describeDefault(
          context.participant,
          await conversationWorkspaceId(context),
        );
      } catch (err) {
        defaultError = err instanceof Error ? err.message : String(err);
      }
      const instanceCount = workspaces.reduce((total, entry) => total + entry.instances.length, 0);
      return ok(
        {
          workspaces,
          providers: reg.listProviders(),
          default: defaultWorkspace ?? null,
          ...(defaultError ? { defaultError } : {}),
        },
        `${workspaces.length} workspace definition(s), ${instanceCount} instance(s).` +
          (defaultError ? ` Default unavailable: ${defaultError}` : ''),
      );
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
    properties: { id: { type: 'string', description: 'Workspace definition id' } },
    required: ['id'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const reg = registry(context);
      const id = (args as { id: string }).id;
      const definition = await reg.getDefinition(id, context.participant);
      if (!definition) throw new WorkspaceNotFoundError(id);
      const instances = await reg.listInstances(definition.id, context.participant);
      return ok(
        { definition, instances },
        `${definition.name} (${definition.id}): ${instances.length} instance(s).`,
      );
    } catch (err) {
      return toolError(err);
    }
  },
};

export const getCurrentWorkspaceTool: Tool = {
  name: 'get_current_workspace',
  description:
    'Get the workspace instance ID you would use in this conversation when a tool call omits workspace, without opening or starting it.',
  parameters: { type: 'object', properties: {} },
  async execute(_args, context): Promise<ToolResult> {
    try {
      const workspace = registry(context).resolveInstanceId(
        context.participant,
        await conversationWorkspaceId(context),
      );
      return ok({ workspace }, `Your current workspace is ${workspace}.`);
    } catch (err) {
      return toolError(err);
    }
  },
};

export const setWorkspaceTool: Tool = {
  name: 'set_workspace',
  description:
    'Set your default workspace for this conversation only. Pass null to restore your configured default. An explicit workspace on a tool call still takes precedence.',
  parameters: {
    type: 'object',
    properties: {
      workspace: {
        type: ['string', 'null'],
        description:
          'Workspace instance ID or unambiguous definition ID; null clears the override.',
      },
    },
    required: ['workspace'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const workspace = (args as { workspace?: unknown } | null)?.workspace;
      if (workspace !== null && (typeof workspace !== 'string' || !workspace.trim()))
        throw new WorkspaceValidationError('workspace must be a non-empty instance ID or null');
      const { conversationId, conversationStore, participant, signal } = context;
      if (!conversationId || !conversationStore)
        throw new WorkspaceValidationError('set_workspace requires a saved conversation');
      const conversation = await conversationStore.load(conversationId);
      if (!conversation || !getConversationParticipants(conversation).includes(participant.id))
        throw new WorkspaceForbiddenError('You are not a participant in this conversation');

      const instanceId =
        workspace === null
          ? null
          : (
              await (context.resolveWorkspace?.(workspace) ??
                registry(context).resolve(participant, workspace))
            ).instanceId;
      await conversationStore.mutate(
        conversationId,
        (current) => {
          if (!getConversationParticipants(current).includes(participant.id))
            throw new WorkspaceForbiddenError('You are not a participant in this conversation');
          const overrides = { ...current.workspaceByParticipant };
          if (instanceId === null) delete overrides[participant.id];
          const workspaceByParticipant =
            instanceId === null
              ? Object.keys(overrides).length
                ? overrides
                : undefined
              : { ...overrides, [participant.id]: instanceId };
          return { ...current, workspaceByParticipant };
        },
        { signal },
      );
      return ok(
        { workspace: instanceId },
        instanceId === null
          ? 'Cleared your workspace override for this conversation.'
          : `Your workspace for this conversation is now ${instanceId}.`,
      );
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
  content: (data: unknown) => string,
): Tool {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        definitionId: { type: 'string', description: 'Workspace definition id' },
        id: { type: 'string', description: 'Workspace instance id' },
        provider: { type: 'string', description: 'Provider override for create' },
        label: { type: 'string', description: 'Optional instance label' },
      },
    },
    async execute(args, context): Promise<ToolResult> {
      try {
        const data = await run(registry(context), args as Record<string, unknown>, context);
        return ok(data, content(data));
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
  (data) => `Created workspace instance ${(data as { id: string }).id}.`,
);

export const destroyWorkspaceInstanceTool = instanceTool(
  'destroy_workspace_instance',
  'Destroy a workspace instance. Requires manage rights.',
  async (reg, args, context) => {
    await reg.destroyInstance(args.id as string, context.participant);
    return { id: args.id };
  },
  (data) => `Destroyed workspace instance ${(data as { id: string }).id}.`,
);

export const startWorkspaceInstanceTool = instanceTool(
  'start_workspace_instance',
  'Start a stopped workspace instance. Requires manage rights.',
  (reg, args, context) => reg.startInstance(args.id as string, context.participant),
  (data) => `Workspace instance ${(data as { id: string }).id} is running.`,
);

export const stopWorkspaceInstanceTool = instanceTool(
  'stop_workspace_instance',
  'Stop a running workspace instance. Requires manage rights.',
  (reg, args, context) => reg.stopInstance(args.id as string, context.participant),
  (data) => `Workspace instance ${(data as { id: string }).id} is stopped.`,
);

export const createWorkspaceDefinitionTool: Tool = {
  name: 'create_workspace_definition',
  description: 'Create a workspace definition. Gated by tool policy only.',
  parameters: {
    type: 'object',
    properties: {
      definition: {
        type: 'object',
        description: 'Workspace definition (id, name, lifecycle, spec, providers, defaultProvider)',
      },
    },
    required: ['definition'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const definition = (args as { definition: WorkspaceDefinition }).definition;
      const created = await registry(context).createDefinition(definition, context.participant);
      return ok(created, `Created workspace definition ${created.id}.`);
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
    properties: {
      id: { type: 'string', description: 'Workspace definition id' },
      patch: { type: 'object', description: 'Partial definition fields to apply' },
    },
    required: ['id', 'patch'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const { id, patch } = args as { id: string; patch: Partial<WorkspaceDefinition> };
      const modified = await registry(context).modifyDefinition(id, patch, context.participant);
      return ok(modified, `Modified workspace definition ${modified.id}.`);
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
    properties: { id: { type: 'string', description: 'Workspace definition id' } },
    required: ['id'],
  },
  async execute(args, context): Promise<ToolResult> {
    try {
      const id = (args as { id: string }).id;
      await registry(context).deleteDefinition(id, context.participant);
      return ok({ id }, `Deleted workspace definition ${id}.`);
    } catch (err) {
      return toolError(err);
    }
  },
};

export const workspaceTools: Tool[] = [
  listWorkspacesTool,
  getWorkspaceTool,
  getCurrentWorkspaceTool,
  setWorkspaceTool,
  createWorkspaceInstanceTool,
  destroyWorkspaceInstanceTool,
  startWorkspaceInstanceTool,
  stopWorkspaceInstanceTool,
  createWorkspaceDefinitionTool,
  modifyWorkspaceDefinitionTool,
  deleteWorkspaceDefinitionTool,
];
