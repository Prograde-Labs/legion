import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from '../tools/Tool.js';
import { LocalWorkspaceSession } from '../workspace/providers/LocalWorkspaceProvider.js';
import { ProcessManager } from './ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { executeCommandTool, getProcessTool, startProcessTool } from './process-tools.js';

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

  it('tags capability errors with the workspace_capability code', async () => {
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
    expect(result.data).toMatchObject({ code: 'workspace_capability' });
  });

  it('reports an inaccessible workspace as workspace_not_found', async () => {
    const ctx = {
      participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
      conversationId: 'conv',
      workspaceRoot: '/legacy',
      resolveWorkspace: async (id?: string) => {
        throw Object.assign(new Error(`Workspace not found: ${id}`), {
          code: 'workspace_not_found',
        });
      },
    } as unknown as ToolContext;
    const result = await executeCommandTool.execute({ command: 'true', workspace: 'hidden' }, ctx);
    expect(result.status).toBe('error');
    expect(result.data).toMatchObject({ code: 'workspace_not_found' });
  });

  it('checks workspace access for a process handle', async () => {
    const ctx = {
      participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
      conversationId: 'conv',
      workspaceRoot: '/legacy',
      processManager: {
        inspect: async () => ({ id: 'proc-1', workspaceId: 'hidden', status: 'running' }),
      },
      resolveWorkspace: async (id?: string) => {
        throw Object.assign(new Error(`Workspace not found: ${id}`), {
          code: 'workspace_not_found',
        });
      },
    } as unknown as ToolContext;
    const result = await getProcessTool.execute({ id: 'proc-1' }, ctx);
    expect(result.status).toBe('error');
    expect(result.data).toMatchObject({ code: 'workspace_not_found' });
  });
});
