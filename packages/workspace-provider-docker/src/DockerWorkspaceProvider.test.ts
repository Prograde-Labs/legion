import { PassThrough, Readable } from 'node:stream';
import { vi } from 'vitest';
import type { ProcessManager } from '@legion-collective/core';
import type { WorkspaceDefinition, WorkspaceInstance } from '@legion-collective/types';
import type {
  DockerClient,
  DockerContainerInfo,
  DockerContainerSpec,
  DockerExecInfo,
  DockerExecSpec,
} from './DockerClient.js';
import { WorkspaceProviderReconcileError } from '@legion-collective/core';
import { DockerWorkspaceProvider } from './DockerWorkspaceProvider.js';

type ExecOutcome = { exitCode: number | null; stdout?: string; stderr?: string };

function fakeDocker() {
  const containers = new Map<string, DockerContainerInfo>();
  const volumes = new Set<string>();
  const images = new Set<string>();
  const execs = new Map<string, { spec: DockerExecSpec; outcome: ExecOutcome }>();
  const events: string[] = [];
  let seq = 0;
  let execOutcome = (_spec: DockerExecSpec): ExecOutcome => ({ exitCode: 0 });
  const client: DockerClient = {
    ping: vi.fn(async () => undefined),
    inspectImage: vi.fn(async (image) => {
      events.push(`inspect-image:${image}`);
      return images.has(image) ? { id: image } : null;
    }),
    pullImage: vi.fn(async (image) => {
      events.push(`pull:${image}`);
      images.add(image);
    }),
    createContainer: vi.fn(async (spec: DockerContainerSpec) => {
      events.push(`create-container:${spec.name}`);
      const id = `c${++seq}`;
      containers.set(id, {
        id,
        name: spec.name,
        running: false,
        status: 'created',
        labels: spec.labels,
      });
      return { id };
    }),
    inspectContainer: vi.fn(async (id) => containers.get(id) ?? null),
    startContainer: vi.fn(async (id) => {
      const current = containers.get(id)!;
      containers.set(id, { ...current, running: true, status: 'running' });
    }),
    stopContainer: vi.fn(async (id) => {
      const current = containers.get(id);
      if (current) containers.set(id, { ...current, running: false, status: 'exited' });
    }),
    removeContainer: vi.fn(async (id) => {
      containers.delete(id);
    }),
    createVolume: vi.fn(async (name) => {
      events.push(`create-volume:${name}`);
      volumes.add(name);
    }),
    inspectVolume: vi.fn(async (name) => (volumes.has(name) ? { name } : null)),
    removeVolume: vi.fn(async (name) => {
      events.push(`remove-volume:${name}`);
      volumes.delete(name);
    }),
    createExec: vi.fn(async (spec) => {
      const id = `e${++seq}`;
      execs.set(id, { spec, outcome: execOutcome(spec) });
      return { id };
    }),
    startExec: vi.fn(async (id) => {
      const record = execs.get(id)!;
      const script = record.spec.cmd.at(-1) ?? '';
      let outcome = record.outcome;
      if (script.includes('pwd -P')) {
        const quoted = script.match(/'([^']+)'/);
        outcome = {
          exitCode: 0,
          stdout: `${quoted?.[1] ?? record.spec.workingDir ?? '/workspace'}\n`,
        };
      } else if (script.includes('legion-probe-ok') && record.outcome.exitCode === 0) {
        outcome = { exitCode: 0, stdout: 'legion-probe-ok' };
      }
      return {
        stdin: new PassThrough(),
        stdout: Readable.from(
          [
            Buffer.from(
              (record.spec.cmd.includes('legion-exec') ? 'legion:10:12345\n' : '') +
                (outcome.stdout ?? ''),
            ),
          ],
          { objectMode: false },
        ),
        stderr: Readable.from(outcome.stderr ? [Buffer.from(outcome.stderr)] : []),
        close: () => undefined,
      };
    }),
    inspectExec: vi.fn(async (id): Promise<DockerExecInfo> => ({
      id,
      running: false,
      exitCode: execs.get(id)!.outcome.exitCode,
      pid: 10,
    })),
    resizeExec: vi.fn(async () => undefined),
    streamArchive: vi.fn(async () => Readable.from([])),
    getArchive: vi.fn(async () => Buffer.alloc(0)),
    putArchive: vi.fn(async () => undefined),
    headArchive: vi.fn(async () => null),
  };
  return {
    client,
    containers,
    volumes,
    images,
    execs,
    events,
    setExecOutcome: (fn: (spec: DockerExecSpec) => ExecOutcome) => {
      execOutcome = fn;
    },
  };
}

function provider(fake = fakeDocker(), processManager = {} as ProcessManager) {
  return {
    fake,
    provider: new DockerWorkspaceProvider(
      'docker',
      { socketPath: '/tmp/docker.sock', allowedMountRoots: [] },
      { processManager, clientFactory: () => fake.client },
    ),
  };
}

const definition = (
  config: Record<string, unknown> = {},
  spec: Record<string, unknown> = {},
): WorkspaceDefinition => ({
  id: 'dev',
  name: 'Dev',
  lifecycle: 'ephemeral',
  spec: { image: 'img:1', ...spec },
  providers: { docker: { config } },
  defaultProvider: 'docker',
});

const instance = (providerState: Record<string, unknown>): WorkspaceInstance => ({
  id: 'ws-1',
  definitionId: 'dev',
  provider: 'docker',
  state: 'stopped',
  creatorId: 'alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  providerState,
});

it('creates stopped instance state in validate -> pull -> volume -> container order', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(definition(), { creatorId: 'alice' });
  expect(ref.state).toBe('stopped');
  expect(ref.providerState).toMatchObject({
    containerName: expect.stringMatching(/^legion-ws-/),
    workspacePath: '/workspace',
    managedVolumes: [expect.stringContaining('legion-ws-')],
    setupComplete: false,
    root: '',
    shell: { program: '/bin/sh', args: ['-c'] },
    env: {},
    setup: [],
    setupTimeoutMs: 600000,
  });
  expect(fake.events).toEqual([
    'inspect-image:img:1',
    'pull:img:1',
    expect.stringContaining('create-volume:legion-ws-'),
    expect.stringContaining('create-container:legion-ws-'),
  ]);
  expect(fake.volumes.size).toBe(1);
  expect(fake.containers.size).toBe(1);
});

it('rolls back managed volumes when container creation fails', async () => {
  const { fake, provider: docker } = provider();
  vi.mocked(fake.client.createContainer).mockRejectedValueOnce(new Error('create failed'));
  await expect(docker.create(definition(), { creatorId: 'alice' })).rejects.toThrow(
    'create failed',
  );
  expect(fake.volumes.size).toBe(0);
  expect(fake.events.some((event) => event.startsWith('remove-volume:legion-ws-'))).toBe(true);
});

it('runs setup once and returns updated providerState; repeat start skips setup', async () => {
  const { fake, provider: docker } = provider();
  fake.setExecOutcome((spec) => {
    const script = spec.cmd.at(-1) ?? '';
    return { exitCode: 0, stdout: script.includes('legion-probe-ok') ? 'legion-probe-ok' : '' };
  });
  const ref = await docker.create(definition({ mounts: [] }), { creatorId: 'alice' });
  const ws = instance(ref.providerState!);
  const first = await docker.start!(ws);
  expect(first).toMatchObject({ providerState: { setupComplete: true } });
  expect(fake.events.filter((event) => event.startsWith('create-container:'))).toHaveLength(1);
  const startsBefore = vi.mocked(fake.client.startContainer).mock.calls.length;
  const execsBefore = vi.mocked(fake.client.createExec).mock.calls.length;
  await docker.start!({ ...ws, providerState: (first as any).providerState });
  expect(vi.mocked(fake.client.startContainer).mock.calls.length).toBe(startsBefore);
  expect(vi.mocked(fake.client.createExec).mock.calls.length).toBe(execsBefore);
});

it('fails start clearly for missing containers and never recreates one', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(definition(), { creatorId: 'alice' });
  fake.containers.clear();
  await expect(docker.start!(instance(ref.providerState!))).rejects.toThrow('missing');
  expect(fake.containers.size).toBe(0);
  expect(vi.mocked(fake.client.createContainer)).toHaveBeenCalledTimes(1);
});

it('reconciles running, stopped, missing, unsupported, and unavailable containers', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(definition(), { creatorId: 'alice' });
  const ws = instance(ref.providerState!);
  const [id] = [...fake.containers.keys()];
  await expect(docker.open(ws)).rejects.toMatchObject({
    code: 'workspace_provider_state',
    state: 'stopped',
    message: '',
  });
  fake.containers.set(id!, { ...fake.containers.get(id)!, running: true, status: 'running' });
  await expect(docker.open(ws)).resolves.toMatchObject({ rootPath: '/workspace' });
  fake.containers.set(id!, { ...fake.containers.get(id)!, running: false, status: 'exited' });
  await expect(docker.open(ws)).rejects.toMatchObject({
    code: 'workspace_provider_state',
    state: 'stopped',
    message: '',
  });
  fake.containers.set(id!, { ...fake.containers.get(id)!, running: true, status: 'paused' });
  await expect(docker.open(ws)).rejects.toMatchObject({
    code: 'workspace_provider_state',
    state: 'error',
  });
  fake.containers.clear();
  await expect(docker.open(ws)).rejects.toMatchObject({
    state: 'stopped',
    message: expect.stringContaining('missing'),
  });
  vi.mocked(fake.client.inspectContainer).mockRejectedValueOnce(
    Object.assign(new Error('down'), { code: 'ENOENT' }),
  );
  await expect(docker.open(ws)).rejects.toMatchObject({
    code: 'workspace_provider_unavailable',
  });
});

it('destroy is idempotent and removes only managed volumes', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(
    definition({
      mounts: [
        { type: 'volume', name: 'shared-explicit', target: '/shared' },
        { type: 'volume', target: '/cache' },
      ],
    }),
    { creatorId: 'alice' },
  );
  const state = ref.providerState as any;
  expect(state.managedVolumes).toHaveLength(1);
  expect(fake.volumes.has('shared-explicit')).toBe(true);
  fake.containers.clear();
  await docker.destroy!(instance(ref.providerState!));
  expect(fake.volumes.has('shared-explicit')).toBe(true);
  expect(fake.volumes.has(state.managedVolumes[0])).toBe(false);
  await expect(docker.destroy!(instance(ref.providerState!))).resolves.toBeUndefined();
});

it('open rejects malformed provider state with a reconcile error preserving parse detail', async () => {
  const { provider: docker } = provider();
  const error = await docker.open(instance({ providerKey: 'k' })).catch((caught) => caught);
  expect(error).toBeInstanceOf(WorkspaceProviderReconcileError);
  expect(error).toMatchObject({
    code: 'workspace_provider_state',
    state: 'error',
    message: expect.stringContaining('Invalid Docker provider state'),
  });
});

it('rejects containers with mismatched ownership labels without adopting them', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(definition(), { creatorId: 'alice' });
  const [id] = [...fake.containers.keys()];
  fake.containers.set(id!, {
    ...fake.containers.get(id)!,
    running: true,
    status: 'running',
    labels: {
      ...fake.containers.get(id)!.labels,
      'legion.workspace.instance-key': 'someone-else',
    },
  });
  await expect(docker.open(instance(ref.providerState!))).rejects.toMatchObject({
    code: 'workspace_provider_state',
    state: 'error',
    message: expect.stringContaining('not owned'),
  });
  await expect(docker.start!(instance(ref.providerState!))).rejects.toMatchObject({
    code: 'workspace_capability',
    message: expect.stringContaining('refusing to adopt'),
  });
  expect(fake.containers.has(id!)).toBe(true);
});

it('signals abandoned processes once per container when opening a running workspace', async () => {
  const fake = fakeDocker();
  const processManager = {
    list: vi.fn(async () => [
      { id: 'p1', pid: 42, backendIdentity: 'docker:abc:12345' },
      { id: 'legacy', pid: 42 },
      { id: 'p2', pid: 0 },
    ]),
  } as unknown as ProcessManager;
  const docker = new DockerWorkspaceProvider(
    'docker',
    { socketPath: '/tmp/docker.sock', allowedMountRoots: [] },
    { processManager, clientFactory: () => fake.client },
  );
  const ref = await docker.create(definition(), { creatorId: 'alice' });
  const [id] = [...fake.containers.keys()];
  fake.containers.set(id!, { ...fake.containers.get(id)!, running: true, status: 'running' });
  const ws = instance(ref.providerState!);
  const inspect = fake.client.inspectExec;
  let checks = 0;
  fake.client.inspectExec = async (execId) =>
    execId === 'abc'
      ? { id: execId, pid: 999, running: ++checks === 1, exitCode: null }
      : inspect(execId);
  await docker.open(ws);
  await docker.open(ws);
  expect(checks).toBe(2);
  expect(processManager.list).toHaveBeenCalledTimes(1);
  expect(processManager.list).toHaveBeenCalledWith({
    workspaceId: 'ws-1',
    status: 'abandoned',
    limit: 1000,
  });
  const kills = [...fake.execs.values()].filter((entry) =>
    (entry.spec.cmd.at(-1) ?? '').includes('kill -s KILL 42'),
  );
  expect(kills).toHaveLength(1);
});

it('stops the container and reports setup failures without marking setup complete', async () => {
  const { fake, provider: docker } = provider();
  fake.setExecOutcome((spec) => {
    const script = spec.cmd.at(-1) ?? '';
    if (script.includes('legion-probe-ok')) return { exitCode: 0, stdout: 'legion-probe-ok' };
    if (script === 'false') return { exitCode: 3, stderr: 'setup exploded' };
    return { exitCode: 0 };
  });
  const ref = await docker.create(definition({ mounts: [] }, { setup: ['true', 'false'] }), {
    creatorId: 'alice',
  });
  await expect(docker.start!(instance(ref.providerState!))).rejects.toMatchObject({
    code: 'workspace_capability',
    message: expect.stringMatching(/index 1.*setup exploded/),
  });
  const [id] = [...fake.containers.keys()];
  expect(vi.mocked(fake.client.stopContainer)).toHaveBeenCalledWith(id, {});
  expect(fake.containers.get(id!)?.running).toBe(false);
});

it('reports missing shell utilities during the start probe', async () => {
  const { fake, provider: docker } = provider();
  fake.setExecOutcome((spec) => {
    const script = spec.cmd.at(-1) ?? '';
    if (script.includes('legion-probe-ok')) {
      return { exitCode: 127, stderr: 'missing: mv readlink' };
    }
    return { exitCode: 0 };
  });
  const ref = await docker.create(definition({ mounts: [] }), { creatorId: 'alice' });
  await expect(docker.start!(instance(ref.providerState!))).rejects.toMatchObject({
    code: 'workspace_capability',
    message: expect.stringMatching(/\/bin\/sh.*-c.*mv readlink/),
  });
});

it('stops running containers with inspected timeout and signal and skips stopped ones', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(definition(), { creatorId: 'alice' });
  const [id] = [...fake.containers.keys()];
  fake.containers.set(id!, {
    ...fake.containers.get(id)!,
    running: true,
    status: 'running',
    stopSignal: 'SIGTERM',
    stopTimeout: 5,
  });
  await docker.stop!(instance(ref.providerState!));
  expect(vi.mocked(fake.client.stopContainer)).toHaveBeenCalledWith(id, {
    timeoutSeconds: 5,
    signal: 'SIGTERM',
  });
  expect(fake.containers.get(id!)?.running).toBe(false);
  vi.mocked(fake.client.stopContainer).mockClear();
  await docker.stop!(instance(ref.providerState!));
  expect(vi.mocked(fake.client.stopContainer)).not.toHaveBeenCalled();
});

it('attempts every destroy removal and throws the first failure', async () => {
  const { fake, provider: docker } = provider();
  const ref = await docker.create(definition({ mounts: [{ type: 'volume', target: '/cache' }] }), {
    creatorId: 'alice',
  });
  const state = ref.providerState as { managedVolumes: string[] };
  vi.mocked(fake.client.removeContainer).mockRejectedValueOnce(new Error('container failure'));
  vi.mocked(fake.client.removeVolume).mockRejectedValueOnce(new Error('volume failure'));
  await expect(docker.destroy!(instance(ref.providerState!))).rejects.toThrow('container failure');
  expect(vi.mocked(fake.client.removeVolume)).toHaveBeenCalledWith(state.managedVolumes[0]);
});

it('validates definitions and refuses missing images when pullPolicy is never', async () => {
  const { fake, provider: docker } = provider();
  expect(() => docker.validateDefinition(definition({ pullPolicy: 'bogus' }), 'docker')).toThrow(
    'pullPolicy',
  );
  await expect(
    docker.create(definition({ pullPolicy: 'never' }), { creatorId: 'alice' }),
  ).rejects.toMatchObject({
    code: 'workspace_capability',
    message: expect.stringContaining("pullPolicy is 'never'"),
  });
  expect(fake.containers.size).toBe(0);
  expect(fake.volumes.size).toBe(0);
  expect(vi.mocked(fake.client.pullImage)).not.toHaveBeenCalled();
});

it('rejects disallowed bind mounts before any daemon work', async () => {
  const { fake, provider: docker } = provider();
  await expect(
    docker.create(
      definition({ mounts: [{ type: 'bind', source: '/tmp/legion-bind', target: '/bind' }] }),
      { creatorId: 'alice' },
    ),
  ).rejects.toMatchObject({ code: 'workspace_validation' });
  expect(vi.mocked(fake.client.inspectImage)).not.toHaveBeenCalled();
  expect(vi.mocked(fake.client.createContainer)).not.toHaveBeenCalled();
});
