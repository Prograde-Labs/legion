import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type {
  ParticipantConfig,
  WorkspaceDefinition,
  WorkspaceProvider,
  WorkspaceSession,
} from '@legion-collective/types';
import { ProcessManager } from '../process/ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { WorkspaceProviderUnavailableError } from './errors.js';
import { WorkspaceRegistry } from './WorkspaceRegistry.js';

const alice = { id: 'alice', name: 'Alice', type: 'user', tools: {} } as ParticipantConfig;

function provider(overrides: Partial<WorkspaceProvider> = {}): WorkspaceProvider {
  return {
    name: 'hooks',
    kind: 'test',
    capabilities: {
      static: false,
      create: true,
      destroy: true,
      start: true,
      stop: true,
      fs: true,
      exec: true,
      processes: true,
      interactive: true,
      tty: true,
    },
    async create() {
      return { state: 'stopped', providerState: { containerId: 'c1' } };
    },
    async destroy() {},
    async start() {
      return { providerState: { setupComplete: true } };
    },
    async stop() {},
    async open(): Promise<WorkspaceSession> {
      return {
        instanceId: 'ws',
        rootPath: '/workspace',
        capabilities: { fs: true, exec: true, interactive: true, tty: true },
        fs: {} as WorkspaceSession['fs'],
      };
    },
    ...overrides,
  };
}

const ephemeral = (name: string): WorkspaceDefinition => ({
  id: 'sandbox',
  name: 'Sandbox',
  lifecycle: 'ephemeral',
  spec: {},
  providers: { [name]: {} },
  defaultProvider: name,
});

async function setup(providerImpl: WorkspaceProvider) {
  const root = await mkdtemp(join(tmpdir(), 'legion-hooks-'));
  const instances = new WorkspaceInstanceStore(new MemoryStorage());
  const processManager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  const registry = new WorkspaceRegistry({
    collectiveRoot: root,
    definitions: new WorkspaceDefinitionStore(root),
    instances,
    providers: new Map([[providerImpl.name, providerImpl]]),
    processManager,
  });
  await registry.load();
  return { root, registry, instances, processManager };
}

it('calls validateDefinition for registered provider override keys', async () => {
  const validateDefinition = vi.fn(() => {
    throw new Error('invalid docker config');
  });
  const impl = provider({ name: 'docker', validateDefinition });
  const { root, registry, processManager } = await setup(impl);
  try {
    await expect(registry.createDefinition(ephemeral('docker'), alice)).rejects.toThrow(
      'invalid docker config',
    );
    expect(validateDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sandbox' }),
      'docker',
    );
  } finally {
    await registry.close();
    await processManager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('revalidates provider definitions on modify, create, and start', async () => {
  let failure: string | undefined;
  const validateDefinition = vi.fn(() => {
    if (failure) throw new Error(failure);
  });
  const impl = provider({ validateDefinition });
  const { root, registry, processManager } = await setup(impl);
  try {
    await registry.createDefinition(ephemeral('hooks'), alice);
    expect(validateDefinition).toHaveBeenCalledTimes(1);

    await registry.modifyDefinition('sandbox', { description: 'updated' }, alice);
    expect(validateDefinition).toHaveBeenCalledTimes(2);

    failure = 'invalid at create';
    await expect(registry.createInstance('sandbox', alice)).rejects.toThrow('invalid at create');
    expect(validateDefinition).toHaveBeenCalledTimes(3);

    failure = undefined;
    const created = await registry.createInstance('sandbox', alice);
    expect(validateDefinition).toHaveBeenCalledTimes(4);
    failure = 'invalid at start';
    await expect(registry.startInstance(created.id, alice)).rejects.toThrow('invalid at start');
    expect(validateDefinition).toHaveBeenCalledTimes(5);
    expect((await registry.listInstances('sandbox', alice))[0]?.state).toBe('stopped');
  } finally {
    await registry.close();
    await processManager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('rolls back provider resources when instance persistence fails', async () => {
  const destroy = vi.fn(async () => undefined);
  const impl = provider({ destroy });
  const { root, registry, instances, processManager } = await setup(impl);
  try {
    await registry.createDefinition(ephemeral('hooks'), alice);
    vi.spyOn(instances, 'save').mockRejectedValueOnce(new Error('disk full'));
    await expect(registry.createInstance('sandbox', alice)).rejects.toThrow('disk full');
    expect(destroy).toHaveBeenCalledWith(
      expect.objectContaining({ providerState: { containerId: 'c1' } }),
    );
  } finally {
    await registry.close();
    await processManager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('allows explicit start from error and persists returned providerState', async () => {
  const start = vi
    .fn<WorkspaceProvider['start']>()
    .mockRejectedValueOnce(new Error('daemon down'))
    .mockResolvedValueOnce({ providerState: { setupComplete: true } });
  const impl = provider({ start });
  const { root, registry, processManager } = await setup(impl);
  try {
    await registry.createDefinition(ephemeral('hooks'), alice);
    const created = await registry.createInstance('sandbox', alice);
    await expect(registry.startInstance(created.id, alice)).rejects.toThrow('daemon down');
    const failed = (await registry.listInstances('sandbox', alice))[0]!;
    expect(failed.state).toBe('error');
    const started = await registry.startInstance(created.id, alice);
    expect(started.state).toBe('running');
    expect(started.providerState).toEqual({ setupComplete: true });
  } finally {
    await registry.close();
    await processManager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  [new WorkspaceProviderUnavailableError('daemon offline'), 'error'],
  [Object.assign(new Error('duplicate SDK'), { code: 'workspace_provider_unavailable' }), 'error'],
  [
    Object.assign(new Error('unsupported'), { code: 'workspace_provider_state', state: 'error' }),
    'error',
  ],
  [
    Object.assign(new Error('invalid'), { code: 'workspace_provider_state', state: 'running' }),
    'stopped',
  ],
] as const)('reconciles provider failure %s', async (failure, state) => {
  const unavailable = provider({
    async open() {
      throw failure;
    },
  });
  const root = await mkdtemp(join(tmpdir(), 'legion-hooks-'));
  const storage = new MemoryStorage();
  try {
    const defs = new WorkspaceDefinitionStore(root);
    await defs.save({
      id: 'team',
      name: 'Team',
      lifecycle: 'persistent',
      spec: {},
      providers: { hooks: {} },
      defaultProvider: 'hooks',
    });
    const instances = new WorkspaceInstanceStore(storage);
    await instances.save({
      id: 'ws-1',
      definitionId: 'team',
      provider: 'hooks',
      state: 'running',
      creatorId: 'alice',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const registry = new WorkspaceRegistry({
      collectiveRoot: root,
      definitions: defs,
      instances,
      providers: new Map([['hooks', unavailable]]),
    });
    await registry.load();
    expect((await instances.get('ws-1'))?.state).toBe(state);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
