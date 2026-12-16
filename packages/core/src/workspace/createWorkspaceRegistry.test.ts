import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
          { name: 'mystery', kind: 'unknown', enabled: false },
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

  it('registers an enabled external provider resolved from its configured module', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legion-create-'));
    try {
      const modulePath = join(root, 'external-provider.mjs');
      await writeFile(
        modulePath,
        `export function createProvider(context) {
          return {
            name: context.name,
            kind: context.kind,
            capabilities: {
              static: false,
              create: true,
              destroy: true,
              start: true,
              stop: true,
              fs: true,
              exec: true,
              interactive: true,
              tty: true,
            },
            async create() { return { providerState: {} }; },
            async destroy() {},
            async start() {},
            async stop() {},
            async open() { throw new Error('unused'); },
          };
        }\n`,
        'utf8',
      );
      const processManager = new ProcessManager({
        storage: new MemoryStorage(),
        workspaceRoot: root,
      });
      const registry = await createWorkspaceRegistry({
        collectiveRoot: root,
        storage: new MemoryStorage(),
        processManager,
        providers: [
          {
            name: 'external',
            kind: 'fixture',
            module: modulePath,
            options: { answer: 42 },
          },
        ],
      });
      const providers = registry.listProviders();
      expect(providers.find((item) => item.name === 'external')).toMatchObject({
        name: 'external',
        kind: 'fixture',
        capabilities: {
          create: true,
          fs: true,
          exec: true,
          interactive: true,
          tty: true,
        },
      });
      await registry.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects an enabled non-built-in provider without module', async () => {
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
          providers: [{ name: 'mystery', kind: 'unknown' }],
        }),
      ).rejects.toMatchObject({
        name: 'WorkspaceValidationError',
        message: expect.stringMatching(/workspace provider 'mystery'.*requires.*module/i),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
