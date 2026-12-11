import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceDefinition, WorkspaceInstance } from '@legion-collective/types';
import { LocalWorkspaceProvider } from './LocalWorkspaceProvider.js';

describe('LocalWorkspaceProvider', () => {
  let root: string;
  let provider: LocalWorkspaceProvider;
  let instance: WorkspaceInstance;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-local-'));
    provider = new LocalWorkspaceProvider('local', { collectiveRoot: root });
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

  it('advertises a static local provider', () => {
    expect(provider.capabilities).toMatchObject({
      static: true,
      create: false,
      destroy: false,
      start: false,
      stop: false,
      fs: true,
      exec: true,
    });
  });

  it('lists one instance rooted at the definition path', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
    };
    const refs = await provider.list(definition);
    expect(refs).toEqual([{ state: 'running', providerState: { path: join(root, 'team') } }]);
  });

  it('reads, writes, lists, and deletes workspace-relative paths', async () => {
    const session = await provider.open(instance);
    const written = await session.fs.write('a/b.txt', 'hello');
    expect(written.created).toBe(true);
    expect((await session.fs.read('a/b.txt')).data.toString()).toBe('hello');
    expect((await session.fs.list('.')).map((entry) => entry.name)).toContain('a');
    expect((await session.fs.stat('a/b.txt')).type).toBe('file');
    await session.fs.rename('a/b.txt', 'a/c.txt');
    await session.fs.delete('a/c.txt');
    await expect(session.fs.read('a/c.txt')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects paths outside the workspace root', async () => {
    const session = await provider.open(instance);
    await expect(session.fs.read('../escape')).rejects.toThrow('outside workspace');
  });

  it('supports revision-safe writes', async () => {
    const session = await provider.open(instance);
    await session.fs.write('note.txt', 'one');
    const revision = await session.fs.revision!('note.txt');
    await session.fs.conditionalWrite!('note.txt', 'two', revision);
    expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('two');
    await expect(session.fs.conditionalWrite!('note.txt', 'three', revision)).rejects.toMatchObject(
      {
        code: 'conflict',
      },
    );
  });
});
