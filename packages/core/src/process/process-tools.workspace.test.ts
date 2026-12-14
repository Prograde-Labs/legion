import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from '../tools/Tool.js';
import { LocalWorkspaceSession } from '../workspace/providers/LocalWorkspaceProvider.js';
import { ProcessManager } from './ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import {
  executeCommandTool,
  getProcessTool,
  listProcessesTool,
  readProcessOutputTool,
  startProcessTool,
} from './process-tools.js';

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

  it('preserves legacy absolute cwd for an omitted workspace', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'legion-proc-outside-'));
    try {
      const ctx = {
        participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
        conversationId: 'conv',
        workspaceRoot: root,
        processManager,
      } as unknown as ToolContext;
      const result = await executeCommandTool.execute({ command: 'pwd', cwd: outside }, ctx);
      expect(result.status).toBe('success');
      expect((result.data as { stdout: string }).stdout.trim()).toBe(outside);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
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
    expect(result).toEqual({ status: 'error', error: 'Process proc-1 not found' });
  });

  it('uses the eager session for a matching handle on a resolver-less host', async () => {
    const session = {
      instanceId: 'ws-1',
      rootPath: root,
      capabilities: { fs: true, exec: true, interactive: false, tty: false },
      fs: {} as never,
      exec: {
        readOutput: async () => ({ data: Buffer.from('eager'), totalBytes: 5, from: 0 }),
      },
    };
    const ctx = {
      participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
      conversationId: 'conv',
      workspaceRoot: '/legacy',
      workspace: session,
      processManager: {
        inspect: async () => ({ id: 'proc-1', workspaceId: 'ws-1', status: 'running' }),
      },
    } as unknown as ToolContext;
    const result = await readProcessOutputTool.execute({ id: 'proc-1' }, ctx);
    expect(result.status).toBe('success');
    expect((result.data as { data: string }).data).toBe('eager');
  });

  it('rejects a handle outside the eager workspace on a resolver-less host', async () => {
    const session = {
      instanceId: 'ws-1',
      rootPath: root,
      capabilities: { fs: true, exec: true, interactive: false, tty: false },
      fs: {} as never,
      exec: { readOutput: async () => ({ data: Buffer.from('eager'), totalBytes: 5, from: 0 }) },
    };
    const ctx = {
      participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
      conversationId: 'conv',
      workspaceRoot: '/legacy',
      workspace: session,
      processManager: {
        inspect: async () => ({ id: 'proc-1', workspaceId: 'ws-2', status: 'running' }),
      },
    } as unknown as ToolContext;
    const result = await getProcessTool.execute({ id: 'proc-1' }, ctx);
    expect(result).toEqual({ status: 'error', error: 'Process proc-1 not found' });
  });

  it('lists only handles tagged with the session id when exec has no list', async () => {
    await processManager.start({ command: 'true', cwd: root, workspaceId: 'ws-1' }, 'alice');
    await processManager.start({ command: 'true', cwd: root, workspaceId: 'ws-2' }, 'alice');
    const session = {
      instanceId: 'ws-1',
      rootPath: root,
      capabilities: { fs: true, exec: true, interactive: false, tty: false },
      fs: {} as never,
      exec: {
        exec: async () => ({
          processId: 'ws-1:x',
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 0,
          timedOut: false,
        }),
      },
    };
    const ctx = {
      participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
      conversationId: 'conv',
      workspaceRoot: '/legacy',
      processManager,
      resolveWorkspace: async () => session,
    } as unknown as ToolContext;
    const result = await listProcessesTool.execute({ workspace: 'ws-1' }, ctx);
    expect(result.status).toBe('success');
    const handles = result.data as { workspaceId?: string }[];
    expect(handles).toHaveLength(1);
    expect(handles[0].workspaceId).toBe('ws-1');
  });

  it('keeps untagged history in the collective workspace', async () => {
    const started = await processManager.execute({ command: 'true', cwd: root }, 'alice');
    const session = new LocalWorkspaceSession('collective-local', root, processManager);
    const ctx = { processManager, resolveWorkspace: async () => session } as unknown as ToolContext;
    const result = await listProcessesTool.execute({ status: 'exited' }, ctx);
    expect(result).toMatchObject({ status: 'success', data: [{ id: started.processId }] });
  });
});
