import type { ToolContext } from '../tools/Tool.js';
import { FileConversationStore } from '../conversation/FileConversationStore.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import type {
  ToolResult,
  WorkspaceDefinition,
  WorkspaceInstance,
  WorkspaceRegistryLike,
} from '@legion-collective/types';
import {
  listWorkspacesTool,
  getWorkspaceTool,
  createWorkspaceInstanceTool,
  destroyWorkspaceInstanceTool,
  startWorkspaceInstanceTool,
  stopWorkspaceInstanceTool,
  createWorkspaceDefinitionTool,
  modifyWorkspaceDefinitionTool,
  deleteWorkspaceDefinitionTool,
  workspaceTools,
} from './workspace-tools.js';

const definition: WorkspaceDefinition = {
  id: 'team',
  name: 'Team',
  lifecycle: 'persistent',
  spec: { path: 'team' },
  providers: { local: {} },
  defaultProvider: 'local',
};

const instance: WorkspaceInstance = {
  id: 'ws-1',
  definitionId: 'team',
  provider: 'local',
  state: 'running',
  creatorId: 'alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function context(registry: Partial<WorkspaceRegistryLike>): ToolContext {
  return {
    participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
    conversationId: 'conv',
    workspaceRoot: '/tmp',
    workspaceRegistry: registry as WorkspaceRegistryLike,
  } as unknown as ToolContext;
}

function asResult(value: unknown): ToolResult {
  return value as ToolResult;
}

describe('workspace tools', () => {
  it('exports all workspace tools', () => {
    expect(workspaceTools.map((tool) => tool.name)).toEqual([
      'list_workspaces',
      'get_workspace',
      'get_current_workspace',
      'set_workspace',
      'create_workspace_instance',
      'destroy_workspace_instance',
      'start_workspace_instance',
      'stop_workspace_instance',
      'create_workspace_definition',
      'modify_workspace_definition',
      'delete_workspace_definition',
    ]);
  });

  it('changes only the caller’s workspace for the current conversation and can clear it', async () => {
    const store = new FileConversationStore(new MemoryStorage());
    const conversation = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: 'm1',
      messages: {
        m1: {
          id: 'm1',
          parentId: null,
          conversationId: '',
          senderId: 'alice',
          recipientId: 'bob',
          role: 'user',
          content: 'hello',
          status: 'active',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      },
      workspaceByParticipant: { bob: 'ws-2' },
    });
    const ctx = {
      ...context({ resolve: async () => ({ instanceId: 'ws-1' }) as never }),
      conversationId: conversation.id,
      conversationStore: store,
    };
    const tool = workspaceTools.find(({ name }) => name === 'set_workspace');
    expect(await tool?.execute({ workspace: 'ws-1' }, ctx)).toMatchObject({ status: 'success' });
    expect((await store.load(conversation.id))?.workspaceByParticipant).toEqual({
      alice: 'ws-1',
      bob: 'ws-2',
    });
    expect(await tool?.execute({ workspace: null }, ctx)).toMatchObject({ status: 'success' });
    expect((await store.load(conversation.id))?.workspaceByParticipant).toEqual({ bob: 'ws-2' });
  });

  it('lists visible definitions and the default workspace', async () => {
    const registry: Partial<WorkspaceRegistryLike> = {
      listDefinitions: async () => [definition],
      listInstances: async () => [instance],
      listProviders: () => [],
      describeDefault: async () => ({
        instanceId: 'ws-1',
        definitionId: 'team',
        rootPath: '/tmp/team',
        legacy: false,
      }),
    };
    const result = asResult(await listWorkspacesTool.execute({}, context(registry)));
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({
      workspaces: [{ definition, instances: [{ id: 'ws-1' }], canManage: true }],
      providers: [],
      default: { instanceId: 'ws-1', rootPath: '/tmp/team' },
    });
  });

  it('reports a default resolution failure without failing the listing', async () => {
    const registry: Partial<WorkspaceRegistryLike> = {
      listDefinitions: async () => [definition],
      listInstances: async () => [],
      listProviders: () => [],
      describeDefault: async () => {
        throw Object.assign(new Error('no default'), { code: 'workspace_not_found' });
      },
    };
    const result = asResult(await listWorkspacesTool.execute({}, context(registry)));
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({
      workspaces: [{ definition, instances: [] }],
      default: null,
      defaultError: 'no default',
    });
  });

  it('surfaces manage denial as a structured error', async () => {
    const registry: Partial<WorkspaceRegistryLike> = {
      createInstance: async () => {
        throw Object.assign(new Error('cannot manage'), { code: 'workspace_forbidden' });
      },
    };
    const result = asResult(
      await createWorkspaceInstanceTool.execute({ definitionId: 'team' }, context(registry)),
    );
    expect(result.status).toBe('error');
    expect(result.data).toMatchObject({ code: 'workspace_forbidden' });
  });

  it('reports a missing registry', async () => {
    const result = asResult(
      await listWorkspacesTool.execute({}, {
        ...context({}),
        workspaceRegistry: undefined,
      } as ToolContext),
    );
    expect(result.status).toBe('error');
    expect(result.error).toContain('registry unavailable');
  });

  it('gets a workspace definition and its instances', async () => {
    const registry: Partial<WorkspaceRegistryLike> = {
      getDefinition: async (id) => (id === 'team' ? definition : undefined),
      listInstances: async () => [instance],
    };
    const result = asResult(await getWorkspaceTool.execute({ id: 'team' }, context(registry)));
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({
      definition,
      instances: [{ id: 'ws-1' }],
    });
  });

  it('reports a hidden workspace as not found', async () => {
    const registry: Partial<WorkspaceRegistryLike> = {
      getDefinition: async () => undefined,
    };
    const result = asResult(await getWorkspaceTool.execute({ id: 'secret' }, context(registry)));
    expect(result.status).toBe('error');
    expect(result.data).toMatchObject({ code: 'workspace_not_found' });
  });

  it('creates a workspace instance with optional provider and label', async () => {
    const createInstance = vi.fn(async () => instance);
    const registry: Partial<WorkspaceRegistryLike> = { createInstance };
    const result = asResult(
      await createWorkspaceInstanceTool.execute(
        { definitionId: 'team', provider: 'local', label: 'work' },
        context(registry),
      ),
    );
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({ id: 'ws-1' });
    expect(createInstance).toHaveBeenCalledWith('team', expect.objectContaining({ id: 'alice' }), {
      provider: 'local',
      label: 'work',
    });
  });

  it('destroys a workspace instance', async () => {
    const destroyInstance = vi.fn(async () => undefined);
    const registry: Partial<WorkspaceRegistryLike> = { destroyInstance };
    const result = asResult(
      await destroyWorkspaceInstanceTool.execute({ id: 'ws-1' }, context(registry)),
    );
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({ id: 'ws-1' });
    expect(destroyInstance).toHaveBeenCalledWith('ws-1', expect.objectContaining({ id: 'alice' }));
  });

  it('starts and stops workspace instances', async () => {
    const startInstance = vi.fn(async () => ({ ...instance, state: 'running' }));
    const stopInstance = vi.fn(async () => ({ ...instance, state: 'stopped' }));
    const registry: Partial<WorkspaceRegistryLike> = { startInstance, stopInstance };
    const started = asResult(
      await startWorkspaceInstanceTool.execute({ id: 'ws-1' }, context(registry)),
    );
    const stopped = asResult(
      await stopWorkspaceInstanceTool.execute({ id: 'ws-1' }, context(registry)),
    );
    expect(started.status).toBe('success');
    expect(started.data).toMatchObject({ state: 'running' });
    expect(stopped.status).toBe('success');
    expect(stopped.data).toMatchObject({ state: 'stopped' });
  });

  it('creates, modifies, and deletes workspace definitions', async () => {
    const createDefinition = vi.fn(async () => definition);
    const modifyDefinition = vi.fn(async () => ({ ...definition, name: 'Renamed' }));
    const deleteDefinition = vi.fn(async () => undefined);
    const registry: Partial<WorkspaceRegistryLike> = {
      createDefinition,
      modifyDefinition,
      deleteDefinition,
    };

    const created = asResult(
      await createWorkspaceDefinitionTool.execute({ definition }, context(registry)),
    );
    const modified = asResult(
      await modifyWorkspaceDefinitionTool.execute(
        { id: 'team', patch: { name: 'Renamed' } },
        context(registry),
      ),
    );
    const deleted = asResult(
      await deleteWorkspaceDefinitionTool.execute({ id: 'team' }, context(registry)),
    );

    expect(created.status).toBe('success');
    expect(created.data).toMatchObject({ id: 'team' });
    expect(modified.status).toBe('success');
    expect(modified.data).toMatchObject({ name: 'Renamed' });
    expect(deleted.status).toBe('success');
    expect(deleted.data).toMatchObject({ id: 'team' });
    expect(createDefinition).toHaveBeenCalledWith(
      definition,
      expect.objectContaining({ id: 'alice' }),
    );
    expect(modifyDefinition).toHaveBeenCalledWith(
      'team',
      { name: 'Renamed' },
      expect.objectContaining({ id: 'alice' }),
    );
    expect(deleteDefinition).toHaveBeenCalledWith('team', expect.objectContaining({ id: 'alice' }));
  });

  it('surfaces validation failures with their workspace code', async () => {
    const registry: Partial<WorkspaceRegistryLike> = {
      createDefinition: async () => {
        throw Object.assign(new Error('bad definition'), { code: 'workspace_validation' });
      },
    };
    const result = asResult(
      await createWorkspaceDefinitionTool.execute({ definition }, context(registry)),
    );
    expect(result.status).toBe('error');
    expect(result.error).toBe('bad definition');
    expect(result.data).toMatchObject({ code: 'workspace_validation' });
  });
});
