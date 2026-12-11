import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceDefinition } from '@legion-collective/types';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';

const base = (overrides: Partial<WorkspaceDefinition> = {}): WorkspaceDefinition => ({
  id: 'team',
  name: 'Team',
  lifecycle: 'persistent',
  spec: { path: 'team' },
  providers: { local: {} },
  defaultProvider: 'local',
  ...overrides,
});

describe('WorkspaceDefinitionStore', () => {
  let root: string;
  let store: WorkspaceDefinitionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-defs-'));
    store = new WorkspaceDefinitionStore(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('returns an empty list when the directory is missing', async () => {
    expect(await store.list()).toEqual([]);
  });

  it('saves, lists, reads, and deletes a definition', async () => {
    await store.save(base());
    expect(await store.list()).toEqual([base()]);
    expect(await store.read('team')).toEqual(base());
    await store.delete('team');
    expect(await store.read('team')).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('rejects an invalid id', async () => {
    await expect(store.save(base({ id: '../escape' }))).rejects.toThrow(
      'Invalid workspace definition id',
    );
  });

  it('rejects a defaultProvider that is not declared', async () => {
    await expect(store.save(base({ defaultProvider: 'docker' }))).rejects.toThrow(
      "defaultProvider 'docker' is not declared in providers",
    );
  });
});
