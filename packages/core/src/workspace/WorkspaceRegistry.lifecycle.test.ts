import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ParticipantConfig, WorkspaceDefinition } from '@legion-collective/types';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { InMemoryWorkspaceProvider } from './providers/InMemoryWorkspaceProvider.js';
import { LocalWorkspaceProvider } from './providers/LocalWorkspaceProvider.js';
import { WorkspaceRegistry } from './WorkspaceRegistry.js';

const participant = (overrides: Partial<ParticipantConfig> = {}): ParticipantConfig =>
  ({ id: 'alice', name: 'Alice', type: 'user', tools: {}, ...overrides }) as ParticipantConfig;

const persistent = (overrides: Partial<WorkspaceDefinition> = {}): WorkspaceDefinition => ({
  id: 'team',
  name: 'Team',
  lifecycle: 'persistent',
  spec: { path: 'team' },
  providers: { local: {} },
  defaultProvider: 'local',
  ...overrides,
});

const ephemeral = (overrides: Partial<WorkspaceDefinition> = {}): WorkspaceDefinition => ({
  id: 'sandbox',
  name: 'Sandbox',
  lifecycle: 'ephemeral',
  spec: {},
  providers: { memory: {} },
  defaultProvider: 'memory',
  ...overrides,
});

describe('WorkspaceRegistry lifecycle', () => {
  let root: string;
  let registry: WorkspaceRegistry;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-lifecycle-'));
    registry = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions: new WorkspaceDefinitionStore(root),
      instances: new WorkspaceInstanceStore(new MemoryStorage()),
      providers: new Map(),
    });
    registry.registerProvider(new LocalWorkspaceProvider('local', { collectiveRoot: root }));
    registry.registerProvider(new InMemoryWorkspaceProvider('memory'));
    await registry.load();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates a persistent definition with one running local instance', async () => {
    await registry.createDefinition(persistent(), participant());
    const instances = await registry.listInstances('team', participant());
    expect(instances).toHaveLength(1);
    expect(instances[0].state).toBe('running');
    expect(instances[0].provider).toBe('local');
  });

  it('creates an ephemeral definition with no instances', async () => {
    await registry.createDefinition(ephemeral(), participant());
    expect(await registry.listInstances('sandbox', participant())).toEqual([]);
  });

  it('runs the full ephemeral lifecycle', async () => {
    await registry.createDefinition(ephemeral(), participant());
    const created = await registry.createInstance('sandbox', participant());
    expect(created.state).toBe('stopped');
    const started = await registry.startInstance(created.id, participant());
    expect(started.state).toBe('running');
    const stopped = await registry.stopInstance(created.id, participant());
    expect(stopped.state).toBe('stopped');
    await registry.destroyInstance(created.id, participant());
    expect(await registry.listInstances('sandbox', participant())).toEqual([]);
  });

  it('rejects start/stop on a static local provider', async () => {
    await registry.createDefinition(persistent(), participant());
    const [instance] = await registry.listInstances('team', participant());
    await expect(registry.startInstance(instance.id, participant())).rejects.toMatchObject({
      code: 'workspace_capability',
    });
    await expect(registry.stopInstance(instance.id, participant())).rejects.toMatchObject({
      code: 'workspace_capability',
    });
  });

  it('requires manage rights for instance creation', async () => {
    await registry.createDefinition(
      ephemeral({ manage: { participants: ['bob'] } }),
      participant(),
    );
    await expect(registry.createInstance('sandbox', participant())).rejects.toMatchObject({
      code: 'workspace_forbidden',
    });
  });

  it('rejects a second instance for a persistent definition', async () => {
    await registry.createDefinition(persistent(), participant());
    await expect(registry.createInstance('team', participant())).rejects.toMatchObject({
      code: 'workspace_capability',
    });
  });

  it('deletes a definition and its instances', async () => {
    await registry.createDefinition(ephemeral(), participant());
    const instance = await registry.createInstance('sandbox', participant());
    await registry.deleteDefinition('sandbox', participant());
    expect(await registry.getDefinition('sandbox', participant())).toBeUndefined();
    expect(await registry.listInstances('sandbox', participant())).toEqual([]);
    expect(instance.id).toBeDefined();
  });

  it('rejects the reserved collective id', async () => {
    await expect(
      registry.createDefinition(persistent({ id: 'collective' }), participant()),
    ).rejects.toMatchObject({ code: 'workspace_validation' });
  });
});
