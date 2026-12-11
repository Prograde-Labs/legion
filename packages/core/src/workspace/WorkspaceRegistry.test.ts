import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ParticipantConfig, WorkspaceDefinition } from '@legion-collective/types';
import { ProcessManager } from '../process/ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { LocalWorkspaceProvider } from './providers/LocalWorkspaceProvider.js';
import { WorkspaceRegistry } from './WorkspaceRegistry.js';

const participant = (overrides: Partial<ParticipantConfig> = {}): ParticipantConfig =>
  ({
    id: 'alice',
    name: 'Alice',
    type: 'user',
    tools: {},
    groups: ['eng'],
    ...overrides,
  }) as ParticipantConfig;

describe('WorkspaceRegistry resolution', () => {
  let root: string;
  let registry: WorkspaceRegistry;
  let definitions: WorkspaceDefinitionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-registry-'));
    definitions = new WorkspaceDefinitionStore(root);
    registry = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions,
      instances: new WorkspaceInstanceStore(new MemoryStorage()),
      providers: new Map(),
    });
    registry.registerProvider(new LocalWorkspaceProvider('local', { collectiveRoot: root }));
    await registry.load();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('falls back to the collective local session', async () => {
    const session = await registry.resolve(participant());
    expect(session.instanceId).toBe('collective-local');
    expect(session.rootPath).toBe(root);
  });

  it('resolves a legacy participant workspaceRoot to a transient local session', async () => {
    const session = await registry.resolve(participant({ workspaceRoot: 'projects/a' }));
    expect(session.instanceId).toBe(`legacy:${join(root, 'projects/a')}`);
    expect(session.rootPath).toBe(join(root, 'projects/a'));
  });

  it('resolves a legacy collective workspaceRoot when the participant has none', async () => {
    const legacy = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions,
      instances: new WorkspaceInstanceStore(new MemoryStorage()),
      providers: new Map(),
      legacyWorkspaceRoot: 'shared',
    });
    legacy.registerProvider(new LocalWorkspaceProvider('local', { collectiveRoot: root }));
    await legacy.load();
    const session = await legacy.resolve(participant());
    expect(session.rootPath).toBe(join(root, 'shared'));
  });

  it('round-trips a participant legacy workspaceRoot by its issued instance id', async () => {
    const owner = participant({ workspaceRoot: 'a' });
    const session = await registry.resolve(owner);
    expect(session.instanceId).toBe(`legacy:${join(root, 'a')}`);
    const again = await registry.resolve(owner, session.instanceId);
    expect(again.rootPath).toBe(join(root, 'a'));
  });

  it('round-trips a collective legacy workspaceRoot by its issued instance id', async () => {
    const legacy = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions,
      instances: new WorkspaceInstanceStore(new MemoryStorage()),
      providers: new Map(),
      legacyWorkspaceRoot: 'shared',
    });
    legacy.registerProvider(new LocalWorkspaceProvider('local', { collectiveRoot: root }));
    await legacy.load();
    const session = await legacy.resolve(participant());
    expect(session.instanceId).toBe(`legacy:${join(root, 'shared')}`);
    const again = await legacy.resolve(participant(), session.instanceId);
    expect(again.rootPath).toBe(join(root, 'shared'));
  });

  it('rejects a legacy instance id outside the participant or collective roots', async () => {
    await expect(
      registry.resolve(participant({ workspaceRoot: 'a' }), `legacy:${join(root, 'elsewhere')}`),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });
  });

  it('treats an inaccessible explicit default as not found, not as a fallback', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
      access: { participants: ['bob'] },
    };
    await definitions.save(definition);
    await registry.load();
    const instance = (await registry.listInstances('team', participant({ id: 'bob' })))[0];
    await expect(
      registry.resolve(participant({ defaultWorkspace: instance.id })),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });
  });

  it('resolves a definition alias when it has exactly one accessible instance', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
    };
    await definitions.save(definition);
    await registry.load();
    const session = await registry.resolve(participant(), 'team');
    expect(session.rootPath).toBe(join(root, 'team'));
  });

  it('matches a group ACL', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
      access: { groups: ['eng'] },
    };
    await definitions.save(definition);
    await registry.load();
    await expect(registry.resolve(participant(), 'team')).resolves.toBeDefined();
  });

  it('loads past corrupt definition files instead of failing startup', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
    };
    await definitions.save(definition);
    await writeFile(join(root, '.legion', 'workspaces', 'definitions', 'broken.json'), '{not json');
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(registry.load()).resolves.toBeUndefined();
      expect(await registry.getDefinition('team', participant())).toEqual(definition);
      expect(await registry.getDefinition('broken', participant())).toBeUndefined();
      expect(diagnostic).toHaveBeenCalledWith(
        'workspace_definition_store_skip',
        expect.objectContaining({ id: 'broken' }),
      );
    } finally {
      diagnostic.mockRestore();
    }
  });

  it('loads past corrupt instance records instead of failing startup', async () => {
    const storage = new MemoryStorage();
    await storage.write('workspaces/instances/bad', '{not json');
    const legacy = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions,
      instances: new WorkspaceInstanceStore(storage),
      providers: new Map(),
    });
    legacy.registerProvider(new LocalWorkspaceProvider('local', { collectiveRoot: root }));
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(legacy.load()).resolves.toBeUndefined();
      expect(await legacy.listInstances('team', participant())).toEqual([]);
      expect(diagnostic).toHaveBeenCalledWith(
        'workspace_instance_store_skip',
        expect.objectContaining({ id: 'bad' }),
      );
    } finally {
      diagnostic.mockRestore();
    }
  });

  it('allows an absolute exec cwd outside the collective root for the default session', async () => {
    const processManager = new ProcessManager({
      storage: new MemoryStorage(),
      workspaceRoot: root,
    });
    const legacy = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions,
      instances: new WorkspaceInstanceStore(new MemoryStorage()),
      providers: new Map(),
    });
    legacy.registerProvider(
      new LocalWorkspaceProvider('local', { collectiveRoot: root, processManager }),
    );
    await legacy.load();
    const session = await legacy.resolve(participant());
    const outside = await mkdtemp(join(tmpdir(), 'legion-outside-'));
    try {
      const result = await session.exec!.exec('pwd', { cwd: outside });
      expect(result.stdout.trim()).toBe(outside);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('hides a workspace from a participant outside its ACL', async () => {
    const definition: WorkspaceDefinition = {
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: { path: 'team' },
      providers: { local: {} },
      defaultProvider: 'local',
      access: { participants: ['bob'] },
    };
    await definitions.save(definition);
    await registry.load();
    await expect(registry.resolve(participant(), 'team')).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
  });
});
