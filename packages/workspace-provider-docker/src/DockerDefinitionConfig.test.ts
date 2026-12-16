import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceDefinition } from '@legion-collective/types';
import { WorkspaceValidationError } from '@legion-collective/core';
import { assertBindAllowed, resolveDockerDefinition } from './DockerDefinitionConfig.js';

const def = (
  config: Record<string, unknown>,
  spec: Record<string, unknown> = {},
): WorkspaceDefinition =>
  ({
    id: 'dev',
    name: 'Dev',
    lifecycle: 'ephemeral',
    spec,
    providers: { docker: { config } },
    defaultProvider: 'docker',
  }) as WorkspaceDefinition;

it('applies defaults and injects one managed workspace volume', () => {
  const resolved = resolveDockerDefinition(def({}, { image: 'node:22-slim' }), 'docker');
  expect(resolved).toMatchObject({
    image: 'node:22-slim',
    workspacePath: '/workspace',
    root: '',
    pullPolicy: 'missing',
    shell: { program: '/bin/sh', args: ['-c'] },
    setupTimeoutMs: 600000,
    mounts: [{ type: 'volume', managed: true, target: '/workspace', readOnly: false }],
    network: { mode: 'none', networks: [], ports: [], publishAllPorts: false },
    labels: {},
    hostConfig: {},
  });
});

it('keeps mounts: [] as rootfs-only and validates volume names/targets', () => {
  expect(resolveDockerDefinition(def({ mounts: [] }, { image: 'x' }), 'docker').mounts).toEqual([]);
  expect(() =>
    resolveDockerDefinition(
      def({ mounts: [{ type: 'volume', name: 'legion-ws-x', target: '/a' }] }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('must not use the legion-ws- prefix');
  expect(() =>
    resolveDockerDefinition(
      def({ mounts: [{ type: 'volume', target: '/' }] }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('target');
  expect(() =>
    resolveDockerDefinition(
      def(
        {
          mounts: [
            { type: 'volume', target: '/a' },
            { type: 'bind', source: '/srv/a', target: '/a/' },
          ],
        },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('duplicate mount target');
});

it('validates image, workspacePath, root, resources, shell, devices, and hostConfig reservations', () => {
  expect(() => resolveDockerDefinition(def({}, {}), 'docker')).toThrow('spec.image is required');
  expect(() =>
    resolveDockerDefinition(def({ workspacePath: '/' }, { image: 'x' }), 'docker'),
  ).toThrow('workspacePath');
  expect(() =>
    resolveDockerDefinition(def({ workspacePath: 'rel' }, { image: 'x' }), 'docker'),
  ).toThrow('workspacePath');
  expect(() =>
    resolveDockerDefinition(def({}, { image: 'x', root: '../escape' }), 'docker'),
  ).toThrow('spec.root');
  expect(() =>
    resolveDockerDefinition(def({}, { image: 'x', resources: { cpu: 0 } }), 'docker'),
  ).toThrow('cpu');
  expect(() =>
    resolveDockerDefinition(def({}, { image: 'x', resources: { memoryMb: 1.5 } }), 'docker'),
  ).toThrow('memoryMb');
  expect(() =>
    resolveDockerDefinition(def({ shell: { program: '' } }, { image: 'x' }), 'docker'),
  ).toThrow('shell.program');
  expect(() =>
    resolveDockerDefinition(
      def({ devices: [{ source: '/dev/a', permissions: 'rr' }] }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('permissions');
  expect(() =>
    resolveDockerDefinition(def({ hostConfig: { NetworkMode: 'host' } }, { image: 'x' }), 'docker'),
  ).toThrow('NetworkMode');
  expect(() =>
    resolveDockerDefinition(
      def({ labels: { 'legion.workspace.managed': 'false' } }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('reserved');
});

it('enforces the network mode companion matrix and port validation', () => {
  expect(resolveDockerDefinition(def({}, { image: 'x' }), 'docker').network.mode).toBe('none');
  for (const forbidden of [
    { hostname: 'x' },
    { dns: ['1.1.1.1'] },
    { ports: [{ containerPort: 80 }] },
    { publishAllPorts: true },
    { networks: [{ name: 'n' }] },
  ]) {
    expect(() =>
      resolveDockerDefinition(
        def({ network: { mode: 'none', ...forbidden } }, { image: 'x' }),
        'docker',
      ),
    ).toThrow();
  }
  expect(() =>
    resolveDockerDefinition(
      def({ network: { mode: 'host', ports: [{ containerPort: 80 }] } }, { image: 'x' }),
      'docker',
    ),
  ).toThrow();
  expect(() =>
    resolveDockerDefinition(
      def({ network: { mode: 'container:c1', hostname: 'x' } }, { image: 'x' }),
      'docker',
    ),
  ).toThrow();
  expect(() =>
    resolveDockerDefinition(
      def({ network: { mode: 'custom', networks: [] } }, { image: 'x' }),
      'docker',
    ),
  ).toThrow('custom');
  expect(() =>
    resolveDockerDefinition(
      def(
        { network: { mode: 'custom', networks: [{ name: 'n', aliases: ['a'] }, { name: 'n' }] } },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('duplicate network');
  expect(() =>
    resolveDockerDefinition(
      def(
        { network: { mode: 'custom', networks: [{ name: 'n' }], macAddress: '02:42:00:00:00:01' } },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('macAddress');
  expect(() =>
    resolveDockerDefinition(
      def(
        { network: { mode: 'bridge', ports: [{ containerPort: 80, protocol: 'icmp' }] } },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('protocol');
  expect(() =>
    resolveDockerDefinition(
      def(
        {
          network: {
            mode: 'bridge',
            ports: [
              { containerPort: 80 },
              { containerPort: 81, hostPort: 8080 },
              { containerPort: 82, hostPort: 8080 },
            ],
          },
        },
        { image: 'x' },
      ),
      'docker',
    ),
  ).toThrow('host port');
});

it('resolves custom networks and bridge ports into normalized resolved values', () => {
  const custom = resolveDockerDefinition(
    def(
      {
        workspacePath: '/work',
        pullPolicy: 'always',
        shell: { program: '/bin/bash' },
        network: {
          mode: 'custom',
          hostname: 'dev',
          networks: [{ name: 'backend', aliases: ['api'], ipv4Address: '172.20.0.10' }],
          ports: [{ containerPort: 80, hostPort: 8080, hostIp: '127.0.0.1' }],
        },
      },
      { image: 'img:1', root: 'app', env: { A: '1' }, resources: { cpu: 2, memoryMb: 256 } },
    ),
    'docker',
  );
  expect(custom.network).toMatchObject({
    mode: 'custom',
    hostname: 'dev',
    networks: [{ name: 'backend', aliases: ['api'], ipv4Address: '172.20.0.10' }],
    ports: [{ containerPort: 80, protocol: 'tcp', hostPort: 8080, hostIp: '127.0.0.1' }],
  });
  expect(custom.resources).toEqual({ nanoCpus: 2_000_000_000, memoryBytes: 256 * 1024 * 1024 });
  expect(custom.shell).toEqual({ program: '/bin/bash', args: ['-c'] });
  expect(custom.root).toBe('app');
});

it('enforces the bind allowlist lexically and through existing symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-bind-'));
  try {
    const allowed = join(root, 'allowed');
    const outside = join(root, 'outside');
    await mkdir(allowed);
    await mkdir(outside);
    await symlink(outside, join(allowed, 'escape'));
    await assertBindAllowed(join(allowed, 'new', 'dir'), [allowed]);
    await assertBindAllowed(allowed, [allowed]);
    await expect(assertBindAllowed(join(outside, 'x'), [allowed])).rejects.toThrow('not allowed');
    await expect(assertBindAllowed(join(allowed, 'escape', 'x'), [allowed])).rejects.toThrow(
      'not allowed',
    );
    await expect(assertBindAllowed('/etc/passwd', [])).rejects.toThrow('no bind mount roots');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('fails closed when bind path canonicalization hits an unexpected realpath error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-bind-loop-'));
  try {
    const allowed = join(root, 'allowed');
    await mkdir(allowed);
    await symlink(join(allowed, 'loop-b'), join(allowed, 'loop-a'));
    await symlink(join(allowed, 'loop-a'), join(allowed, 'loop-b'));
    const error = await assertBindAllowed(join(allowed, 'loop-a', 'x'), [allowed]).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(WorkspaceValidationError);
    expect((error as Error).message).toContain('ELOOP');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['bInDs', 'Bindſ', 'mounts', 'VOLUMESFROM', 'autoREMOVE', 'networkMode', 'PortBindingS'])(
  'rejects reserved hostConfig.%s',
  (key) => {
    expect(() =>
      resolveDockerDefinition(def({ hostConfig: { [key]: true } }, { image: 'x' }), 'docker'),
    ).toThrow('reserved');
  },
);
