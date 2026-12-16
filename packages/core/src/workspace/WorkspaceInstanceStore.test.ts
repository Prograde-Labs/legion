import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceInstance } from '@legion-collective/types';
import { FileStorage } from '../storage/FileStorage.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';

const instance = (id: string): WorkspaceInstance => ({
  id,
  definitionId: 'team',
  provider: 'local',
  state: 'running',
  creatorId: 'alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  providerState: { path: '/tmp/team' },
});

describe('WorkspaceInstanceStore', () => {
  it('round-trips instances through storage', async () => {
    const store = new WorkspaceInstanceStore(new MemoryStorage());
    expect(await store.list()).toEqual([]);
    await store.save(instance('ws-1'));
    expect(await store.get('ws-1')).toEqual(instance('ws-1'));
    expect(await store.list()).toEqual([instance('ws-1')]);
    await store.delete('ws-1');
    expect(await store.get('ws-1')).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('skips corrupt instance records in list() with a diagnostic', async () => {
    const storage = new MemoryStorage();
    await storage.writeJson('workspaces/instances/ws-1', instance('ws-1'));
    await storage.write('workspaces/instances/bad', '{not json');
    await storage.writeJson('workspaces/instances/malformed', { id: 'malformed' });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const store = new WorkspaceInstanceStore(storage);
      expect(await store.list()).toEqual([instance('ws-1')]);
      expect(diagnostic).toHaveBeenCalledWith(
        'workspace_instance_store_skip',
        expect.objectContaining({ id: 'bad' }),
      );
      expect(diagnostic).toHaveBeenCalledWith(
        'workspace_instance_store_skip',
        expect.objectContaining({ id: 'malformed' }),
      );
    } finally {
      diagnostic.mockRestore();
    }
  });

  it('saves atomically without leaving a temporary file behind', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legion-instances-'));
    try {
      const store = new WorkspaceInstanceStore(new FileStorage(root));
      await store.save(instance('ws-1'));
      expect((await readdir(join(root, 'workspaces', 'instances'))).sort()).toEqual(['ws-1']);
      expect(await store.get('ws-1')).toEqual(instance('ws-1'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
