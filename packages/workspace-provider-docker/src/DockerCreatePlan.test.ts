import type { WorkspaceDefinition } from '@legion-collective/types';
import { resolveDockerDefinition } from './DockerDefinitionConfig.js';
import { buildDockerCreatePlan } from './DockerCreatePlan.js';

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

function plan(config: Record<string, unknown>, spec: Record<string, unknown> = { image: 'img:1' }) {
  const resolved = resolveDockerDefinition(def(config, spec), 'docker');
  return buildDockerCreatePlan(resolved, {
    providerName: 'docker',
    definitionId: 'dev',
    providerKey: 'key1',
  });
}

it('builds safe defaults, managed workspace volume, labels, and keep-alive command', () => {
  const result = plan({});
  expect(result.containerName).toBe('legion-ws-key1');
  expect(result.container).toMatchObject({
    name: 'legion-ws-key1',
    image: 'img:1',
    workingDir: '/workspace',
    entrypoint: [],
    labels: {
      'legion.workspace.managed': 'true',
      'legion.workspace.provider': 'docker',
      'legion.workspace.definition': 'dev',
      'legion.workspace.instance-key': 'key1',
    },
    hostConfig: {
      AutoRemove: false,
      RestartPolicy: { Name: 'no' },
      Privileged: false,
      NetworkMode: 'none',
      PublishAllPorts: false,
      Mounts: [
        { Type: 'volume', Source: 'legion-ws-key1-0', Target: '/workspace', ReadOnly: false },
      ],
    },
  });
  expect(result.container.command).toEqual([
    '/bin/sh',
    '-c',
    "trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done",
  ]);
  expect(result.managedVolumes).toEqual(['legion-ws-key1-0']);
  expect(result.volumes).toEqual([{ kind: 'managed', name: 'legion-ws-key1-0', mountIndex: 0 }]);
});

it('keeps explicit volumes and bind mounts, and only managed volumes are deletable', () => {
  const result = plan({
    mounts: [
      { type: 'bind', source: '/srv/data', target: '/data', readOnly: true },
      { type: 'volume', name: 'shared-cache', target: '/cache' },
      { type: 'volume', target: '/tmp/work' },
    ],
  });
  expect(result.container.hostConfig.Mounts).toEqual([
    { Type: 'bind', Source: '/srv/data', Target: '/data', ReadOnly: true },
    { Type: 'volume', Source: 'shared-cache', Target: '/cache', ReadOnly: false },
    { Type: 'volume', Source: 'legion-ws-key1-2', Target: '/tmp/work', ReadOnly: false },
  ]);
  expect(result.managedVolumes).toEqual(['legion-ws-key1-2']);
  expect(result.volumes).toEqual([
    { kind: 'explicit', name: 'shared-cache', mountIndex: 1 },
    { kind: 'managed', name: 'legion-ws-key1-2', mountIndex: 2 },
  ]);
});

it('preserves configured mount order for nested mounts', () => {
  const result = plan({
    mounts: [
      { type: 'bind', source: '/srv/workspace', target: '/workspace', readOnly: true },
      { type: 'volume', name: 'cache', target: '/workspace/cache' },
    ],
  });
  expect(result.container.hostConfig.Mounts).toEqual([
    { Type: 'bind', Source: '/srv/workspace', Target: '/workspace', ReadOnly: true },
    { Type: 'volume', Source: 'cache', Target: '/workspace/cache', ReadOnly: false },
  ]);
});

it('applies hostConfig first, then explicit structured fields, and always owns mounts/network keys', () => {
  const result = plan({
    privileged: false,
    hostConfig: { Privileged: true, NanoCpus: 9, Tmpfs: { '/tmp': 'size=1m' } },
  });
  expect(result.container.hostConfig).toMatchObject({
    Privileged: false,
    NanoCpus: 9,
    Tmpfs: { '/tmp': 'size=1m' },
  });
  const resource = plan(
    { hostConfig: { NanoCpus: 9 } },
    { image: 'img:1', resources: { cpu: 2, memoryMb: 64 } },
  );
  expect(resource.container.hostConfig).toMatchObject({
    NanoCpus: 2_000_000_000,
    Memory: 64 * 1024 * 1024,
  });
});

it('applies standard entrypoint/command override semantics when either is supplied', () => {
  const commandOnly = plan({ command: ['sleep', '60'] });
  expect(commandOnly.container.command).toEqual(['sleep', '60']);
  expect('entrypoint' in commandOnly.container).toBe(false);
  const entrypointOnly = plan({ entrypoint: ['/init'] });
  expect(entrypointOnly.container.entrypoint).toEqual(['/init']);
  expect('command' in entrypointOnly.container).toBe(false);
});

it('wires bridge/custom networking, exposed ports, and endpoint settings', () => {
  const bridge = plan({
    network: {
      mode: 'bridge',
      hostname: 'dev',
      macAddress: '02:42:00:00:00:01',
      ports: [
        { containerPort: 80, hostIp: '127.0.0.1', hostPort: 8080 },
        { containerPort: 53, protocol: 'udp' },
      ],
    },
  });
  expect(bridge.container).toMatchObject({
    hostname: 'dev',
    macAddress: '02:42:00:00:00:01',
    exposedPorts: ['80/tcp', '53/udp'],
  });
  expect(bridge.container.hostConfig).toMatchObject({
    NetworkMode: 'bridge',
    PortBindings: {
      '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }],
      '53/udp': [{ HostPort: '' }],
    },
  });

  const custom = plan({
    network: {
      mode: 'custom',
      networks: [
        { name: 'front', aliases: ['api'], ipv4Address: '172.20.0.5' },
        { name: 'back', macAddress: '02:42:00:00:00:02' },
      ],
    },
  });
  expect(custom.container.hostConfig.NetworkMode).toBe('front');
  expect(custom.container.networkingConfig).toEqual({
    EndpointsConfig: {
      front: {
        Aliases: ['api'],
        IPAMConfig: { IPv4Address: '172.20.0.5' },
      },
      back: { MacAddress: '02:42:00:00:00:02' },
    },
  });
});
