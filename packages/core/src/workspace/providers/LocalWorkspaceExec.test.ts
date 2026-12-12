import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceInstance } from '@legion-collective/types';
import { ProcessManager } from '../../process/ProcessManager.js';
import { MemoryStorage } from '../../storage/MemoryStorage.js';
import { LocalWorkspaceProvider } from './LocalWorkspaceProvider.js';

describe('local workspace exec', () => {
  let root: string;
  let processManager: ProcessManager;
  let instance: WorkspaceInstance;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-exec-'));
    processManager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
    instance = {
      id: 'ws-1',
      definitionId: 'team',
      provider: 'local',
      state: 'running',
      creatorId: 'alice',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      providerState: { path: root },
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('executes synchronously with the session root as cwd', async () => {
    const provider = new LocalWorkspaceProvider('local', { collectiveRoot: root, processManager });
    const session = await provider.open(instance);
    const result = await session.exec!.exec('printf', {
      args: ['hello'],
      participantId: 'alice',
    });
    expect(result.stdout).toBe('hello');
    expect(result.exitCode).toBe(0);
  });

  it('tags long-running process handles with the workspace id', async () => {
    const provider = new LocalWorkspaceProvider('local', { collectiveRoot: root, processManager });
    const session = await provider.open(instance);
    const handle = await session.exec!.start('sleep', {
      args: ['0.05'],
      participantId: 'alice',
    });
    expect(handle.workspaceId).toBe('ws-1');
    await session.exec!.stop(handle.id);
  });

  it('lists only handles for its workspace', async () => {
    const provider = new LocalWorkspaceProvider('local', { collectiveRoot: root, processManager });
    const session = await provider.open(instance);
    const otherSession = await provider.open({ ...instance, id: 'ws-2' });
    const own = await session.exec!.start('sleep', { args: ['5'], participantId: 'alice' });
    const foreign = await otherSession.exec!.start('sleep', {
      args: ['5'],
      participantId: 'alice',
    });

    const handles = await session.exec!.list!();
    expect(handles.length).toBe(1);
    expect(handles[0].id).toBe(own.id);
    expect(handles.every((handle) => handle.workspaceId === 'ws-1')).toBe(true);

    await session.exec!.stop(own.id);
    await otherSession.exec!.stop(foreign.id);
  });
});
