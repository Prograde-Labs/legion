import type { DockerContainerSpec, DockerEndpointConfig } from './DockerClient.js';
import type { ResolvedDockerDefinition } from './DockerDefinitionConfig.js';

const KEEP_ALIVE = "trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done";

export interface DockerVolumeRequest {
  kind: 'managed' | 'explicit';
  name: string;
  mountIndex: number;
}

export interface DockerCreatePlan {
  containerName: string;
  container: DockerContainerSpec;
  volumes: DockerVolumeRequest[];
  managedVolumes: string[];
}

export function buildDockerCreatePlan(
  resolved: ResolvedDockerDefinition,
  context: { providerName: string; definitionId: string; providerKey: string },
): DockerCreatePlan {
  const containerName = `legion-ws-${context.providerKey}`;
  const volumes: DockerVolumeRequest[] = [];
  const managedVolumes: string[] = [];
  const mounts = resolved.mounts.map((mount, index) => {
    if (mount.type === 'bind') {
      return {
        Type: 'bind',
        Source: mount.source!,
        Target: mount.target,
        ReadOnly: mount.readOnly,
      };
    }
    const name = mount.name ?? `legion-ws-${context.providerKey}-${index}`;
    const managed = mount.name === undefined;
    volumes.push({ kind: managed ? 'managed' : 'explicit', name, mountIndex: index });
    if (managed) managedVolumes.push(name);
    return { Type: 'volume', Source: name, Target: mount.target, ReadOnly: mount.readOnly };
  });

  // Docker's archive API resolves paths against HostConfig.Mounts in order, so a
  // nested mount must precede its parent (e.g. a writable volume inside a
  // read-only bind mount). Keep unrelated mounts in their configured order.
  const orderedMounts: typeof mounts = [];
  for (const mount of mounts) {
    const ancestorIndex = orderedMounts.findIndex((existing) => {
      const parent = existing.Target.replace(/\/+$/, '');
      return parent !== '' && mount.Target.startsWith(`${parent}/`);
    });
    if (ancestorIndex === -1) orderedMounts.push(mount);
    else orderedMounts.splice(ancestorIndex, 0, mount);
  }

  const hostConfig: Record<string, unknown> = {
    AutoRemove: false,
    RestartPolicy: { Name: 'no' },
    Privileged: false,
    ...resolved.hostConfig,
  };
  const setIfDefined = (key: string, value: unknown) => {
    if (value !== undefined) hostConfig[key] = value;
  };
  setIfDefined('Privileged', resolved.privileged);
  setIfDefined('CapAdd', resolved.capAdd);
  setIfDefined('CapDrop', resolved.capDrop);
  setIfDefined('SecurityOpt', resolved.securityOpt);
  setIfDefined(
    'Devices',
    resolved.devices?.map((device) => ({
      PathOnHost: device.source,
      PathInContainer: device.target,
      CgroupPermissions: device.permissions,
    })),
  );
  setIfDefined('ReadonlyRootfs', resolved.readOnlyRootfs);
  setIfDefined('PidMode', resolved.pidMode);
  setIfDefined('IpcMode', resolved.ipcMode);
  setIfDefined('UtsMode', resolved.utsMode);
  setIfDefined('UsernsMode', resolved.usernsMode);
  setIfDefined('ShmSize', resolved.shmSize);
  setIfDefined('Runtime', resolved.runtime);
  setIfDefined('Init', resolved.init);
  setIfDefined('NanoCpus', resolved.resources.nanoCpus);
  setIfDefined('Memory', resolved.resources.memoryBytes);

  const network = resolved.network;
  const exposed = new Set<string>();
  if ((network.mode === 'bridge' || network.mode === 'custom') && network.ports.length > 0) {
    hostConfig.PortBindings = {};
    const bindings = hostConfig.PortBindings as Record<string, Array<Record<string, string>>>;
    for (const port of network.ports) {
      const key = `${port.containerPort}/${port.protocol}`;
      exposed.add(key);
      const entry: Record<string, string> = {
        HostPort: port.hostPort === undefined ? '' : String(port.hostPort),
      };
      if (port.hostIp) entry.HostIp = port.hostIp;
      (bindings[key] ??= []).push(entry);
    }
  }
  hostConfig.NetworkMode = network.mode === 'custom' ? network.networks[0]!.name : network.mode;
  hostConfig.PublishAllPorts = network.publishAllPorts;
  setIfDefined('Dns', network.dns);
  setIfDefined('DnsSearch', network.dnsSearch);
  setIfDefined('DnsOptions', network.dnsOptions);
  setIfDefined('ExtraHosts', network.extraHosts);
  hostConfig.Mounts = orderedMounts;

  let networkingConfig: DockerContainerSpec['networkingConfig'];
  if (network.mode === 'custom') {
    const EndpointsConfig: Record<string, DockerEndpointConfig> = {};
    for (const attachment of network.networks) {
      EndpointsConfig[attachment.name] = {
        ...(attachment.aliases ? { Aliases: attachment.aliases } : {}),
        ...(attachment.ipv4Address || attachment.ipv6Address || attachment.linkLocalIps
          ? {
              IPAMConfig: {
                ...(attachment.ipv4Address ? { IPv4Address: attachment.ipv4Address } : {}),
                ...(attachment.ipv6Address ? { IPv6Address: attachment.ipv6Address } : {}),
                ...(attachment.linkLocalIps ? { LinkLocalIPs: attachment.linkLocalIps } : {}),
              },
            }
          : {}),
        ...(attachment.macAddress ? { MacAddress: attachment.macAddress } : {}),
        ...(attachment.links ? { Links: attachment.links } : {}),
        ...(attachment.driverOpts ? { DriverOpts: attachment.driverOpts } : {}),
      };
    }
    networkingConfig = { EndpointsConfig };
  }

  const keepAlive = resolved.entrypoint === undefined && resolved.command === undefined;
  const entrypoint = keepAlive ? [] : resolved.entrypoint;
  const command = keepAlive
    ? [resolved.shell.program, ...resolved.shell.args, KEEP_ALIVE]
    : resolved.command;
  const labels = {
    ...resolved.labels,
    'legion.workspace.managed': 'true',
    'legion.workspace.provider': context.providerName,
    'legion.workspace.definition': context.definitionId,
    'legion.workspace.instance-key': context.providerKey,
  };
  const container: DockerContainerSpec = {
    name: containerName,
    image: resolved.image,
    ...(resolved.user ? { user: resolved.user } : {}),
    workingDir: resolved.workspacePath,
    env: Object.entries(resolved.env).map(([key, value]) => `${key}=${value}`),
    labels,
    ...(entrypoint !== undefined ? { entrypoint } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(network.hostname ? { hostname: network.hostname } : {}),
    ...(network.domainname ? { domainname: network.domainname } : {}),
    ...(network.mode === 'bridge' && network.macAddress ? { macAddress: network.macAddress } : {}),
    ...(resolved.stopSignal ? { stopSignal: resolved.stopSignal } : {}),
    ...(resolved.stopTimeout !== undefined ? { stopTimeout: resolved.stopTimeout } : {}),
    ...(exposed.size > 0 ? { exposedPorts: [...exposed] } : {}),
    hostConfig,
    ...(networkingConfig ? { networkingConfig } : {}),
  };
  return { containerName, container, volumes, managedVolumes };
}
