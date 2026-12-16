import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { vi } from 'vitest';
import type {
  ParticipantConfig,
  WorkspaceDefinition,
  WorkspaceInstance,
} from '@legion-collective/types';
import { ProcessManager } from '@legion-collective/core';
import { MemoryStorage } from '@legion-collective/core';
import { createWorkspaceRegistry } from '@legion-collective/core';
import type { WorkspaceRegistry } from '@legion-collective/core';
import { DockerodeDockerClient } from './DockerodeDockerClient.js';
import { startDockerProcess } from './DockerProcessBackend.js';
import { DockerShellRunner } from './DockerShellRunner.js';
import { resolveDockerProviderOptions } from './DockerProviderOptions.js';

const enabled = process.env.LEGION_DOCKER_INTEGRATION === '1';
const describeDocker = enabled ? describe : describe.skip;
const image = process.env.LEGION_DOCKER_TEST_IMAGE ?? 'debian:bookworm-slim';
const socketPath = resolveDockerProviderOptions({}, process.env).socketPath;
const providerModule = '@legion-collective/workspace-provider-docker';
const alice = { id: 'alice', name: 'Alice', type: 'user', tools: {} } as ParticipantConfig;

let available = false;
beforeAll(async () => {
  if (!enabled) return;
  try {
    const client = new DockerodeDockerClient(socketPath);
    await client.ping();
    if (!(await client.inspectImage(image))) await client.pullImage(image);
    available = true;
  } catch {
    available = false;
  }
}, 120_000);

const dockerIt = (name: string, run: () => Promise<void>, timeoutMs = 30_000) =>
  it(
    name,
    async (ctx) => {
      if (!available) {
        ctx.skip();
        return;
      }
      await run();
    },
    timeoutMs,
  );

interface Harness {
  root: string;
  storage: MemoryStorage;
  registry: WorkspaceRegistry;
  processManager: ProcessManager;
  raw: import('dockerode').default;
  definitions: string[];
}

async function harness(options: { socketPath?: string } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'legion-docker-int-'));
  const storage = new MemoryStorage();
  const processManager = new ProcessManager({ storage, workspaceRoot: root });
  const registry = await createWorkspaceRegistry({
    collectiveRoot: root,
    storage,
    processManager,
    providers: [
      {
        name: 'docker',
        kind: 'docker',
        module: providerModule,
        options: { socketPath: options.socketPath ?? socketPath, allowedMountRoots: [root] },
      },
    ],
  });
  const Docker = (await import('dockerode')).default;
  const raw = new Docker({ socketPath: options.socketPath ?? socketPath });
  return { root, storage, registry, processManager, raw, definitions: [] };
}

async function cleanupTrackedContainers(h: Harness): Promise<void> {
  for (const definitionId of h.definitions) {
    const containers = await h.raw
      .listContainers({
        all: true,
        filters: { label: [`legion.workspace.definition=${definitionId}`] },
      })
      .catch(() => []);
    for (const container of containers) {
      const instanceKey = container.Labels?.['legion.workspace.instance-key'];
      await h.raw
        .getContainer(container.Id)
        .remove({ force: true, v: false })
        .catch(() => undefined);
      if (!instanceKey) continue;
      const volumes = await h.raw
        .listVolumes({
          filters: { label: [`legion.workspace.instance-key=${instanceKey}`] },
        })
        .catch(() => ({ Volumes: [] }));
      for (const volume of volumes.Volumes ?? []) {
        if (volume.Name) {
          await h.raw
            .getVolume(volume.Name)
            .remove()
            .catch(() => undefined);
        }
      }
    }
  }
}

async function closeHarness(h: Harness): Promise<void> {
  await h.registry.close();
  await h.processManager.shutdown();
  await cleanupTrackedContainers(h);
  await rm(h.root, { recursive: true, force: true });
}

async function createStarted(
  h: Harness,
  config: Record<string, unknown>,
  spec: Record<string, unknown> = {},
): Promise<{
  definitionId: string;
  instance: WorkspaceInstance;
  session: Awaited<ReturnType<WorkspaceRegistry['resolve']>>;
}> {
  const id = `int-${randomBytes(4).toString('hex')}`;
  h.definitions.push(id);
  const definition: WorkspaceDefinition = {
    id,
    name: 'Integration',
    lifecycle: 'ephemeral',
    spec: { image, env: {}, setup: [], ...spec },
    providers: {
      docker: { config: { pullPolicy: 'never', network: { mode: 'none' }, ...config } },
    },
    defaultProvider: 'docker',
  };
  await h.registry.createDefinition(definition, alice);
  const created = await h.registry.createInstance(id, alice);
  try {
    await h.registry.startInstance(created.id, alice);
  } catch (error) {
    await cleanupWorkspace(h, created.id);
    throw error;
  }
  const session = await h.registry.resolve(alice, created.id);
  const instance = (await h.registry.listInstances(id, alice))[0]!;
  return { definitionId: id, instance, session };
}

async function cleanupWorkspace(h: Harness, instanceId: string): Promise<void> {
  await h.registry.destroyInstance(instanceId, alice).catch(() => undefined);
}

describeDocker('Docker workspace provider integration', () => {
  dockerIt(
    'does not launch commands after a traced TTY header or a lost setup header',
    async () => {
      const h = await harness();
      try {
        const { instance } = await createStarted(h, {});
        const containerId = instance.providerState!.containerId as string;
        const client = new DockerodeDockerClient(socketPath);
        const start = client.startExec.bind(client);
        const started = vi.spyOn(client, 'startExec');
        const command = 'touch /tmp/untracked; exec sleep 30';
        const tracing = new DockerShellRunner(client, containerId, {
          program: '/bin/sh',
          args: ['-xc'],
        });
        await expect(
          startDockerProcess(
            client,
            containerId,
            { containerId, cmd: ['sh', '-c', command], tty: true, attachStdin: true },
            { output: vi.fn(), exited: vi.fn(), error: vi.fn() },
            tracing,
          ),
        ).rejects.toThrow(/invalid in-container/);

        started.mockImplementationOnce(async (id, opts) => {
          const session = await start(id, opts);
          session.stdout.resume();
          return { ...session, stdout: new PassThrough() };
        });
        const runner = new DockerShellRunner(client, containerId, {
          program: '/bin/sh',
          args: ['-c'],
        });
        await expect(runner.run(command, { timeoutMs: 10000 })).rejects.toThrow('identity timeout');
        for (const [id] of started.mock.calls) {
          await vi.waitFor(async () => expect((await client.inspectExec(id)).running).toBe(false), {
            timeout: 3000,
          });
        }
        expect(await client.headArchive(containerId, '/tmp/untracked')).toBeNull();
        const payload = Buffer.from('hello\nsecond line\0');
        const result = await runner.run('cat', { stdin: payload, timeoutMs: 2000 });
        expect(result.stdout).toEqual(payload);
        await cleanupWorkspace(h, instance.id);
      } finally {
        await closeHarness(h);
      }
    },
  );

  dockerIt('stops the reported container PID and escalates timed out execs', async () => {
    const h = await harness();
    try {
      const { session, instance } = await createStarted(h, {});
      const exec = session.exec!;
      const handle = await exec.start!('sh', {
        args: ['-c', 'echo $$ > pid; exec sleep 30'],
        tty: true,
      });
      const pid = Number((await session.fs.read('pid')).data.toString());
      expect(handle.pid).toBe(pid);
      expect((await exec.readOutput!(handle.id)).data.toString()).toBe('');
      await exec.stop!(handle.id, { graceMs: 250 });
      expect((await exec.exec('test', { args: ['!', '-d', `/proc/${pid}`] })).exitCode).toBe(0);
      const result = await exec.exec('sh', {
        args: ['-c', `trap '' TERM; echo $$; exec sleep 30`],
        timeoutMs: 300,
      });
      expect(result.timedOut).toBe(true);
      expect(result.stdout.trim()).toMatch(/^\d+$/);
      expect(
        (await exec.exec('test', { args: ['!', '-d', `/proc/${result.stdout.trim()}`] })).exitCode,
      ).toBe(0);
      await cleanupWorkspace(h, instance.id);
    } finally {
      await closeHarness(h);
    }
  });
  dockerIt(
    'terminates a TERM-resistant setup command on timeout',
    async () => {
      const h = await harness();
      try {
        await expect(
          createStarted(h, { setupTimeoutMs: 300 }, { setup: [`trap '' TERM; exec sleep 20`] }),
        ).rejects.toThrow('timed out after 300ms');
      } finally {
        await closeHarness(h);
      }
    },
    15000,
  );
  dockerIt('cleans up the abandoned Docker exec on reopen', async () => {
    const h = await harness();
    const pm = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
    try {
      const { session, instance } = await createStarted(h, {});
      const handle = await session.exec!.start!('sleep', { args: ['30'] });
      await pm.reconcileOnStartup();
      const registry = await createWorkspaceRegistry({
        collectiveRoot: h.root,
        storage: h.storage,
        processManager: pm,
        providers: [
          { name: 'docker', kind: 'docker', module: providerModule, options: { socketPath } },
        ],
      });
      try {
        expect(
          (await session.exec!.exec('test', { args: ['!', '-d', `/proc/${handle.pid}`] })).exitCode,
        ).toBe(0);
        expect((await h.processManager.inspect(handle.id))?.status).not.toBe('running');
      } finally {
        await registry.close();
      }
      await cleanupWorkspace(h, instance.id);
    } finally {
      await pm.shutdown();
      await closeHarness(h);
    }
  });
  dockerIt(
    'covers lifecycle, setup-once, filesystem, exec, processes, and managed-volume cleanup',
    async () => {
      const h = await harness();
      try {
        const { definitionId, instance, session } = await createStarted(
          h,
          { mounts: undefined },
          { setup: ['printf ready >> setup.txt'], env: { FOO: 'bar' } },
        );
        expect((await session.fs.read('setup.txt')).data.toString()).toBe('ready');
        expect((await session.fs.write('dir/a.txt', 'hello')).created).toBe(true);
        expect((await session.fs.read('dir/a.txt')).data.toString()).toBe('hello');
        expect((await session.fs.list('.')).map((entry) => entry.name)).toContain('dir');
        await session.fs.rename('dir/a.txt', 'dir/b.txt');
        const rev = await session.fs.revision!('dir/b.txt');
        await session.fs.conditionalWrite!('dir/b.txt', 'two', rev);
        await expect(session.fs.conditionalWrite!('dir/b.txt', 'three', rev)).rejects.toMatchObject(
          { code: 'conflict' },
        );
        await session.fs.delete('dir/b.txt');
        const oneShot = await session.exec!.exec('printf', {
          args: ['$FOO'],
          shell: true,
          env: { FOO: 'exec' },
          participantId: alice.id,
        });
        expect(oneShot).toMatchObject({ exitCode: 0, stdout: 'exec' });
        const process = await session.exec!.start('sh', {
          args: ['-c', 'read line; printf "got:%s" "$line"'],
          participantId: alice.id,
        });
        await session.exec!.writeInput!(process.id, 'hello\n', true);
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect((await session.exec!.readOutput!(process.id)).data.toString()).toContain(
          'got:hello',
        );

        const state = instance.providerState as { containerId: string; managedVolumes: string[] };
        await h.registry.stopInstance(instance.id, alice);
        await h.registry.startInstance(instance.id, alice);
        expect((await session.fs.read('setup.txt')).data.toString()).toBe('ready');
        await cleanupWorkspace(h, instance.id);
        await expect(h.raw.getContainer(state.containerId).inspect()).rejects.toMatchObject({
          statusCode: 404,
        });
        await expect(h.raw.getVolume(state.managedVolumes[0]!).inspect()).rejects.toMatchObject({
          statusCode: 404,
        });
      } finally {
        await closeHarness(h);
      }
    },
  );

  dockerIt(
    'preserves explicit volumes and binds, enforces read-only, and removes only managed volumes',
    async () => {
      const h = await harness();
      const explicit = `legion-int-explicit-${randomBytes(4).toString('hex')}`;
      try {
        const bindDir = join(h.root, 'bind');
        await mkdir(join(bindDir, 'cache'), { recursive: true });
        await writeFile(join(bindDir, 'host.txt'), 'host');
        const { instance, session } = await createStarted(h, {
          workspacePath: '/workspace',
          mounts: [
            { type: 'bind', source: bindDir, target: '/workspace', readOnly: true },
            { type: 'volume', name: explicit, target: '/workspace/cache' },
          ],
        });
        expect((await session.fs.read('host.txt')).data.toString()).toBe('host');
        await expect(session.fs.write('host.txt', 'changed')).rejects.toThrow();
        for (let index = 0; index < 10; index += 1) {
          const value = `cache-${index}`;
          await expect(session.fs.write('cache/ok.txt', value)).resolves.toEqual({
            created: index === 0,
          });
          expect((await session.fs.read('cache/ok.txt')).data.toString()).toBe(value);
        }
        const cacheRevision = await session.fs.revision!('cache/ok.txt');
        await session.fs.conditionalWrite!('cache/ok.txt', 'cache-final', cacheRevision);
        expect((await session.fs.read('cache/ok.txt')).data.toString()).toBe('cache-final');
        expect((await session.fs.list('cache')).map((entry) => entry.name)).toEqual(['ok.txt']);
        const state = instance.providerState as { managedVolumes: string[] };
        expect(state.managedVolumes).toEqual([]);
        await cleanupWorkspace(h, instance.id);
        await expect(h.raw.getVolume(explicit).inspect()).resolves.toMatchObject({
          Name: explicit,
        });
        expect(await readFile(join(bindDir, 'host.txt'), 'utf8')).toBe('host');
      } finally {
        await closeHarness(h);
        await h.raw
          .getVolume(explicit)
          .remove()
          .catch(() => undefined);
      }
    },
    30_000,
  );

  dockerIt(
    'supports bridge/custom networking and exposed port bindings, and rejects incompatible network modes',
    async () => {
      const h = await harness();
      const customNetwork = `legion-int-net-${randomBytes(4).toString('hex')}`;
      try {
        await h.raw.createNetwork({ Name: customNetwork, Driver: 'bridge' });
        const bridge = await createStarted(h, {
          network: { mode: 'bridge', ports: [{ containerPort: 80, protocol: 'tcp' }] },
        });
        const bridgeInfo = await h.raw
          .getContainer(bridge.instance.providerState!.containerId as string)
          .inspect();
        expect(bridgeInfo.HostConfig.NetworkMode).toBe('bridge');
        expect(bridgeInfo.HostConfig.PortBindings['80/tcp']).toEqual([
          { HostIp: '', HostPort: '' },
        ]);
        await cleanupWorkspace(h, bridge.instance.id);

        const custom = await createStarted(h, {
          network: { mode: 'custom', networks: [{ name: customNetwork, aliases: ['api'] }] },
        });
        const customInfo = await h.raw
          .getContainer(custom.instance.providerState!.containerId as string)
          .inspect();
        expect(customInfo.HostConfig.NetworkMode).toBe(customNetwork);
        expect(customInfo.NetworkSettings.Networks[customNetwork].Aliases).toContain('api');
        await cleanupWorkspace(h, custom.instance.id);

        const id = `int-bad-${randomBytes(4).toString('hex')}`;
        await expect(
          h.registry.createDefinition(
            {
              id,
              name: 'Bad',
              lifecycle: 'ephemeral',
              spec: { image },
              providers: {
                docker: { config: { network: { mode: 'host', ports: [{ containerPort: 80 }] } } },
              },
              defaultProvider: 'docker',
            },
            alice,
          ),
        ).rejects.toMatchObject({ code: 'workspace_validation' });
      } finally {
        await closeHarness(h);
        await h.raw
          .getNetwork(customNetwork)
          .remove()
          .catch(() => undefined);
      }
    },
  );

  dockerIt('reconciles running/stopped/missing containers across restarts', async () => {
    const h = await harness();
    const openRegistry = async (pm: ProcessManager) =>
      createWorkspaceRegistry({
        collectiveRoot: h.root,
        storage: h.storage,
        processManager: pm,
        providers: [
          {
            name: 'docker',
            kind: 'docker',
            module: providerModule,
            options: { socketPath, allowedMountRoots: [h.root] },
          },
        ],
      });
    try {
      const { instance } = await createStarted(h, {});
      const state = instance.providerState as { containerId: string };
      await h.registry.close();
      await h.processManager.shutdown();

      const pm2 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
      const registry2 = await openRegistry(pm2);
      expect((await registry2.listInstances(instance.definitionId, alice))[0]?.state).toBe(
        'running',
      );
      await h.raw.getContainer(state.containerId).stop();
      await registry2.close();
      await pm2.shutdown();

      const pm3 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
      const registry3 = await openRegistry(pm3);
      expect((await registry3.listInstances(instance.definitionId, alice))[0]?.state).toBe(
        'stopped',
      );
      await registry3.startInstance(instance.id, alice);
      await registry3.close();
      await pm3.shutdown();

      await h.raw.getContainer(state.containerId).remove({ force: true });
      const pm4 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
      const registry4 = await openRegistry(pm4);
      const missing = (await registry4.listInstances(instance.definitionId, alice))[0]!;
      expect(missing.state).toBe('stopped');
      expect(missing.error).toContain('missing');
      await expect(registry4.startInstance(instance.id, alice)).rejects.toThrow('missing');
      await expect(h.raw.getContainer(state.containerId).inspect()).rejects.toMatchObject({
        statusCode: 404,
      });
      await registry4.destroyInstance(instance.id, alice);
      await registry4.close();
      await pm4.shutdown();
    } finally {
      await closeHarness(h);
    }
  });

  dockerIt(
    'maps daemon unavailability during reconciliation to an error state and provider-unavailable errors',
    async () => {
      const h = await harness();
      try {
        const { instance } = await createStarted(h, {});
        await h.registry.close();
        await h.processManager.shutdown();

        const pm2 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
        const badSocket = join(h.root, 'missing-docker.sock');
        const registry2 = await createWorkspaceRegistry({
          collectiveRoot: h.root,
          storage: h.storage,
          processManager: pm2,
          providers: [
            {
              name: 'docker',
              kind: 'docker',
              module: providerModule,
              options: { socketPath: badSocket, allowedMountRoots: [h.root] },
            },
          ],
        });
        const errored = (await registry2.listInstances(instance.definitionId, alice))[0]!;
        expect(errored.state).toBe('error');
        expect(errored.error).toContain('Docker daemon unavailable');
        await registry2.close();
        await pm2.shutdown();

        const pm3 = new ProcessManager({ storage: h.storage, workspaceRoot: h.root });
        const registry3 = await createWorkspaceRegistry({
          collectiveRoot: h.root,
          storage: h.storage,
          processManager: pm3,
          providers: [
            {
              name: 'docker',
              kind: 'docker',
              module: providerModule,
              options: { socketPath, allowedMountRoots: [h.root] },
            },
          ],
        });
        await registry3.destroyInstance(instance.id, alice);
        await registry3.close();
        await pm3.shutdown();
      } finally {
        await closeHarness(h);
      }
    },
  );
});
