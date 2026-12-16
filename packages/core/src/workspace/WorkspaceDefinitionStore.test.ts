import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceDefinition } from '@legion-collective/types';
import { WorkspaceValidationError } from './errors.js';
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

  const writeRaw = async (id: string, contents: string): Promise<void> => {
    const dir = join(root, '.legion', 'workspaces', 'definitions');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${id}.json`), contents, 'utf8');
  };

  it('throws WorkspaceValidationError when a definition file has no name', async () => {
    await writeRaw(
      'team',
      '{"id":"team","lifecycle":"persistent","spec":{},"providers":{},"defaultProvider":"local"}',
    );
    await expect(store.read('team')).rejects.toBeInstanceOf(WorkspaceValidationError);
  });

  it('throws WorkspaceValidationError when a definition file has no id', async () => {
    await writeRaw(
      'team',
      '{"name":"Team","lifecycle":"persistent","spec":{},"providers":{"local":{}},"defaultProvider":"local"}',
    );
    await expect(store.read('team')).rejects.toBeInstanceOf(WorkspaceValidationError);
  });

  it('throws WorkspaceValidationError when a definition file is not a JSON object', async () => {
    await writeRaw('team', '[]');
    await expect(store.read('team')).rejects.toBeInstanceOf(WorkspaceValidationError);
  });

  it('throws WorkspaceValidationError when the file id does not match', async () => {
    await writeRaw('team', JSON.stringify(base({ id: 'other' })));
    await expect(store.read('team')).rejects.toBeInstanceOf(WorkspaceValidationError);
  });

  it('skips malformed definitions in list() with a diagnostic', async () => {
    await store.save(base({ id: 'good' }));
    await writeRaw('team', '{"id":"team"}');
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await store.list()).toEqual([base({ id: 'good' })]);
      expect(diagnostic).toHaveBeenCalledWith(
        'workspace_definition_store_skip',
        expect.objectContaining({ id: 'team' }),
      );
    } finally {
      diagnostic.mockRestore();
    }
  });

  it('saves atomically without leaving a temporary file behind', async () => {
    await store.save(base());
    const dir = join(root, '.legion', 'workspaces', 'definitions');
    expect((await readdir(dir)).sort()).toEqual(['team.json']);
    expect(await store.read('team')).toEqual(base());
  });
});
