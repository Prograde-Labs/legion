import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceDefinition, WorkspaceInstance } from '@legion-collective/types';
import { ProcessManager } from '../../process/ProcessManager.js';
import { MemoryStorage } from '../../storage/MemoryStorage.js';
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

  it('accepts only one concurrent save against the same revision', async () => {
    const first = await provider.open(instance);
    const second = await provider.open(instance);
    await first.fs.write('note.txt', 'original');
    const revision = await first.fs.revision!('note.txt');
    const results = await Promise.allSettled([
      first.fs.conditionalWrite!('note.txt', 'first update', revision),
      second.fs.conditionalWrite!('note.txt', 'second update', revision),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'conflict' }),
    });
  });

  it('merges per-provider spec overrides over the common spec', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team', root: 'common' },
      providers: { local: { spec: { path: 'override', root: 'specific' } } },
      defaultProvider: 'local',
    };
    const refs = await provider.list(definition);
    expect(refs).toEqual([
      {
        state: 'running',
        providerState: { path: join(root, 'override'), root: 'specific' },
      },
    ]);
  });

  it('rejects an exec cwd outside the workspace root', async () => {
    const processManager = new ProcessManager({
      storage: new MemoryStorage(),
      workspaceRoot: root,
    });
    const execProvider = new LocalWorkspaceProvider('local', {
      collectiveRoot: root,
      processManager,
    });
    const session = await execProvider.open(instance);
    await expect(session.exec!.exec('pwd', { cwd: '../..' })).rejects.toThrow('outside workspace');
  });

  it('allows an absolute exec cwd outside the root when confinement is disabled', async () => {
    const processManager = new ProcessManager({
      storage: new MemoryStorage(),
      workspaceRoot: root,
    });
    const execProvider = new LocalWorkspaceProvider('local', {
      collectiveRoot: root,
      processManager,
    });
    const outside = await mkdtemp(join(tmpdir(), 'legion-outside-'));
    try {
      const session = await execProvider.open({
        ...instance,
        providerState: { path: root, confineCwd: false },
      });
      const result = await session.exec!.exec('pwd', { cwd: outside });
      expect(result.stdout.trim()).toBe(outside);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('applies the definition exec root as the default cwd', async () => {
    const processManager = new ProcessManager({
      storage: new MemoryStorage(),
      workspaceRoot: root,
    });
    const execProvider = new LocalWorkspaceProvider('local', {
      collectiveRoot: root,
      processManager,
    });
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team', root: 'sub' },
      providers: { local: {} },
      defaultProvider: 'local',
    };
    const refs = await execProvider.list(definition);
    expect(refs).toEqual([
      {
        state: 'running',
        providerState: { path: join(root, 'team'), root: 'sub' },
      },
    ]);
    const target = join(root, 'team', 'sub');
    await mkdir(target, { recursive: true });
    const session = await execProvider.open({ ...instance, providerState: refs[0]!.providerState });
    const result = await session.exec!.exec('pwd', { participantId: 'alice' });
    expect(result.stdout.trim()).toBe(target);
  });

  it('allows a top-level entry whose name starts with dots', async () => {
    const session = await provider.open(instance);
    await session.fs.write('..cache/hit.txt', 'ok');
    expect((await session.fs.list('.')).map((entry) => entry.name)).toContain('..cache');
    expect((await session.fs.list('..cache')).map((entry) => entry.name)).toEqual(['hit.txt']);
    expect((await session.fs.stat('..cache')).type).toBe('directory');
  });
});
