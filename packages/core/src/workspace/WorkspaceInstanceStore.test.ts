import type { WorkspaceInstance } from '@legion-collective/types';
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
});
