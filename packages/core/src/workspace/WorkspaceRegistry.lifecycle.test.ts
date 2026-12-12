import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ParticipantConfig,
  WorkspaceDefinition,
  WorkspaceProvider,
} from '@legion-collective/types';
import { EventBus } from '../events/EventBus.js';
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

const flakyProvider: WorkspaceProvider = {
  name: 'flaky',
  kind: 'test',
  capabilities: {
    static: false,
    create: true,
    destroy: true,
    start: false,
    stop: false,
    fs: false,
    exec: false,
    interactive: false,
    tty: false,
  },
  async create() {
    return { state: 'stopped' };
  },
  async destroy() {
    throw new Error('boom');
  },
  async open() {
    throw new Error('not used');
  },
};

describe('WorkspaceRegistry lifecycle', () => {
  let root: string;
  let registry: WorkspaceRegistry;
  let definitions: WorkspaceDefinitionStore;
  let instances: WorkspaceInstanceStore;
  let eventBus: EventBus;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-lifecycle-'));
    definitions = new WorkspaceDefinitionStore(root);
    instances = new WorkspaceInstanceStore(new MemoryStorage());
    eventBus = new EventBus();
    registry = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions,
      instances,
      providers: new Map(),
      eventBus,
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

  it('rejects destroy on a static local provider', async () => {
    await registry.createDefinition(persistent(), participant());
    const [instance] = await registry.listInstances('team', participant());
    await expect(registry.destroyInstance(instance.id, participant())).rejects.toMatchObject({
      code: 'workspace_capability',
    });
    expect(await registry.listInstances('team', participant())).toHaveLength(1);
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

  it('deletes a definition and its persisted instances', async () => {
    await registry.createDefinition(ephemeral(), participant());
    const instance = await registry.createInstance('sandbox', participant());
    await registry.deleteDefinition('sandbox', participant());
    expect(await registry.getDefinition('sandbox', participant())).toBeUndefined();
    expect(await registry.listInstances('sandbox', participant())).toEqual([]);
    expect(await instances.list()).toEqual([]);
    expect(await definitions.read('sandbox')).toBeNull();
    expect(instance.id).toBeDefined();
  });

  it('converges definition deletion when provider teardown fails', async () => {
    const events: Array<{ event: string; payload: unknown }> = [];
    eventBus.onAny((event, payload) => events.push({ event, payload }));
    registry.registerProvider(flakyProvider);
    await registry.createDefinition(
      ephemeral({ id: 'flaky-ws', providers: { flaky: {} }, defaultProvider: 'flaky' }),
      participant(),
    );
    const instance = await registry.createInstance('flaky-ws', participant());
    await registry.deleteDefinition('flaky-ws', participant());
    expect(events).toContainEqual({
      event: 'workspace:instance-error',
      payload: expect.objectContaining({
        definitionId: 'flaky-ws',
        instanceId: instance.id,
        error: 'boom',
      }),
    });
    expect(await instances.list()).toEqual([]);
    expect(await definitions.read('flaky-ws')).toBeNull();
  });

  it('rejects the reserved collective id', async () => {
    await expect(
      registry.createDefinition(persistent({ id: 'collective' }), participant()),
    ).rejects.toMatchObject({ code: 'workspace_validation' });
  });

  it('rejects a duplicate definition id with a conflict', async () => {
    await registry.createDefinition(persistent(), participant());
    await expect(registry.createDefinition(persistent(), participant())).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await registry.listInstances('team', participant())).toHaveLength(1);
  });

  it('rejects a duplicate id persisted outside the registry', async () => {
    await definitions.save(persistent());
    await expect(registry.createDefinition(persistent(), participant())).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('deletes a definition without manage rights', async () => {
    await registry.createDefinition(
      ephemeral({ manage: { participants: ['bob'] } }),
      participant(),
    );
    await registry.deleteDefinition('sandbox', participant());
    expect(await registry.getDefinition('sandbox', participant())).toBeUndefined();
  });

  describe('modifyDefinition', () => {
    it('applies and persists a patch', async () => {
      await registry.createDefinition(ephemeral(), participant());
      const modified = await registry.modifyDefinition(
        'sandbox',
        { name: 'Renamed', description: 'updated' },
        participant(),
      );
      expect(modified.name).toBe('Renamed');
      expect(modified.description).toBe('updated');
      expect(await registry.getDefinition('sandbox', participant())).toMatchObject({
        name: 'Renamed',
        description: 'updated',
      });
      expect(await definitions.read('sandbox')).toMatchObject({ name: 'Renamed' });
    });

    it('keeps the definition id immutable', async () => {
      await registry.createDefinition(ephemeral(), participant());
      const modified = await registry.modifyDefinition(
        'sandbox',
        { id: 'other' } as Partial<WorkspaceDefinition>,
        participant(),
      );
      expect(modified.id).toBe('sandbox');
      expect(await registry.getDefinition('other', participant())).toBeUndefined();
    });

    it('rejects modifying the reserved collective id', async () => {
      await expect(
        registry.modifyDefinition('collective', { name: 'Renamed' }, participant()),
      ).rejects.toMatchObject({ code: 'workspace_validation' });
    });

    it('treats a hidden definition as not found', async () => {
      await registry.createDefinition(
        ephemeral({ access: { participants: ['bob'] } }),
        participant(),
      );
      await expect(
        registry.modifyDefinition('sandbox', { name: 'Renamed' }, participant()),
      ).rejects.toMatchObject({ code: 'workspace_not_found' });
    });

    it('allows modification without manage rights', async () => {
      await registry.createDefinition(
        ephemeral({ manage: { participants: ['bob'] } }),
        participant(),
      );
      const modified = await registry.modifyDefinition(
        'sandbox',
        { name: 'Renamed' },
        participant(),
      );
      expect(modified.name).toBe('Renamed');
    });

    it('rejects spec, providers, or defaultProvider changes while an instance exists', async () => {
      await registry.createDefinition(ephemeral(), participant());
      const instance = await registry.createInstance('sandbox', participant());
      for (const patch of [
        { spec: { path: 'other' } },
        { providers: { memory: { spec: { path: 'other' } } } },
        { defaultProvider: 'other' },
      ] as Partial<WorkspaceDefinition>[]) {
        await expect(
          registry.modifyDefinition('sandbox', patch, participant()),
        ).rejects.toMatchObject({ code: 'conflict' });
      }
      await registry.destroyInstance(instance.id, participant());
      const modified = await registry.modifyDefinition(
        'sandbox',
        { spec: { path: 'other' } },
        participant(),
      );
      expect(modified.spec).toEqual({ path: 'other' });
    });

    it('rejects spec changes for a persistent definition while its instance exists', async () => {
      await registry.createDefinition(persistent(), participant());
      await expect(
        registry.modifyDefinition('team', { spec: { path: 'other' } }, participant()),
      ).rejects.toMatchObject({ code: 'conflict' });
    });

    it('rejects a lifecycle change', async () => {
      await registry.createDefinition(ephemeral(), participant());
      await expect(
        registry.modifyDefinition('sandbox', { lifecycle: 'persistent' }, participant()),
      ).rejects.toMatchObject({ code: 'workspace_validation' });
      expect((await registry.getDefinition('sandbox', participant()))?.lifecycle).toBe('ephemeral');
    });

    it('rejects an invalid patch and leaves the definition unchanged', async () => {
      await registry.createDefinition(ephemeral(), participant());
      await expect(
        registry.modifyDefinition('sandbox', { name: '' }, participant()),
      ).rejects.toMatchObject({ code: 'workspace_validation' });
      expect((await registry.getDefinition('sandbox', participant()))?.name).toBe('Sandbox');
    });
  });
});
