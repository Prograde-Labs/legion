import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ParticipantConfig } from '@legion-collective/types';
import { ProcessManager } from '../process/ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { createWorkspaceRegistry } from './createWorkspaceRegistry.js';

describe('createWorkspaceRegistry', () => {
  const participant = {
    id: 'alice',
    name: 'Alice',
    type: 'user',
    tools: {},
  } as ParticipantConfig;

  it('registers the built-in local provider and resolves the collective root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legion-create-'));
    try {
      const processManager = new ProcessManager({
        storage: new MemoryStorage(),
        workspaceRoot: root,
      });
      const registry = await createWorkspaceRegistry({
        collectiveRoot: root,
        storage: new MemoryStorage(),
        processManager,
      });
      const session = await registry.resolve(participant);
      expect(session.instanceId).toBe('collective-local');
      expect(session.rootPath).toBe(root);
      await registry.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the built-in local provider when config reuses a reserved name', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legion-create-'));
    try {
      const processManager = new ProcessManager({
        storage: new MemoryStorage(),
        workspaceRoot: root,
      });
      const registry = await createWorkspaceRegistry({
        collectiveRoot: root,
        storage: new MemoryStorage(),
        processManager,
        providers: [
          { name: 'local', kind: 'memory' },
          { name: 'mystery', kind: 'unknown' },
        ],
      });
      const session = await registry.resolve(participant);
      expect(session.instanceId).toBe('collective-local');
      expect(session.rootPath).toBe(root);
      await registry.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('registers configured Docker providers without connecting to the daemon', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legion-create-'));
    try {
      const processManager = new ProcessManager({
        storage: new MemoryStorage(),
        workspaceRoot: root,
      });
      const registry = await createWorkspaceRegistry({
        collectiveRoot: root,
        storage: new MemoryStorage(),
        processManager,
        providers: [
          { name: 'docker', kind: 'docker', options: { socketPath: join(root, 'docker.sock') } },
          {
            name: 'docker-b',
            kind: 'docker',
            options: { socketPath: join(root, 'docker-b.sock') },
          },
        ],
      });
      const providers = registry.listProviders();
      expect(providers.filter((item) => item.kind === 'docker').map((item) => item.name)).toEqual([
        'docker',
        'docker-b',
      ]);
      expect(providers.find((item) => item.name === 'docker')?.capabilities).toMatchObject({
        create: true,
        start: true,
        stop: true,
        destroy: true,
        fs: true,
        exec: true,
        processes: true,
        interactive: true,
        tty: true,
      });
      await registry.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects invalid Docker provider options with the provider name', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legion-create-'));
    try {
      const processManager = new ProcessManager({
        storage: new MemoryStorage(),
        workspaceRoot: root,
      });
      await expect(
        createWorkspaceRegistry({
          collectiveRoot: root,
          storage: new MemoryStorage(),
          processManager,
          providers: [{ name: 'docker', kind: 'docker', options: { socketPath: 'relative.sock' } }],
        }),
      ).rejects.toThrow("Invalid workspace provider 'docker' options");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
