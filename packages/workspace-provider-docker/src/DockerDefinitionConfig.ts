import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import type {
  DockerNetworkAttachment,
  DockerNetworkMode,
  WorkspaceDefinition,
} from '@legion-collective/types';
import { WorkspaceValidationError } from '@legion-collective/core';

export interface ResolvedDockerMount {
  type: 'bind' | 'volume';
  source?: string;
  name?: string;
  managed: boolean;
  target: string;
  readOnly: boolean;
}

export interface ResolvedDockerNetwork {
  mode: DockerNetworkMode;
  networks: DockerNetworkAttachment[];
  hostname?: string;
  domainname?: string;
  dns?: string[];
  dnsSearch?: string[];
  dnsOptions?: string[];
  extraHosts?: string[];
  macAddress?: string;
  ports: ResolvedPortBinding[];
  publishAllPorts: boolean;
}

export interface ResolvedPortBinding {
  containerPort: number;
  protocol: 'tcp' | 'udp' | 'sctp';
  hostIp?: string;
  hostPort?: number;
}

export interface ResolvedDockerDevice {
  source: string;
  target: string;
  permissions: string;
}

export interface ResolvedDockerDefinition {
  providerName: string;
  image: string;
  workspacePath: string;
  root: string;
  setup: string[];
  env: Record<string, string>;
  resources: { nanoCpus?: number; memoryBytes?: number };
  pullPolicy: 'never' | 'missing' | 'always';
  mounts: ResolvedDockerMount[];
  shell: { program: string; args: string[] };
  network: ResolvedDockerNetwork;
  user?: string;
  entrypoint?: string[];
  command?: string[];
  labels: Record<string, string>;
  privileged?: boolean;
  capAdd?: string[];
  capDrop?: string[];
  securityOpt?: string[];
  devices?: ResolvedDockerDevice[];
  readOnlyRootfs?: boolean;
  pidMode?: string;
  ipcMode?: string;
  utsMode?: string;
  usernsMode?: string;
  shmSize?: number;
  runtime?: string;
  init?: boolean;
  stopTimeout?: number;
  stopSignal?: string;
  setupTimeoutMs: number;
  hostConfig: Record<string, unknown>;
}

function fail(message: string): never {
  throw new WorkspaceValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) fail(`${field} must be a non-empty string`);
  return value;
}

function stringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    fail(`${field} must be an array of non-empty strings`);
  }
  return [...value] as string[];
}

function stringMap(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.values(value).some((v) => typeof v !== 'string')) {
    fail(`${field} must be an object of string values`);
  }
  return value as Record<string, string>;
}

function containerPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || !posix.isAbsolute(value)) {
    fail(`${field} must be an absolute container path`);
  }
  let normalized = posix.normalize(value);
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, '');
  if (normalized === '/') fail(`${field} must not be /`);
  return normalized;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') fail(`${field} must be a boolean`);
  return value;
}

function optionalPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    fail(`${field} must be a positive integer`);
  }
  return value;
}

function optionalNonNegativeInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(`${field} must be a non-negative integer`);
  }
  return value;
}

const MAC_ADDRESS_PATTERN = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
const RESERVED_LABEL_PREFIX = 'legion.workspace.';
const RESERVED_HOST_CONFIG_KEYS = [
  'AutoRemove',
  'Mounts',
  'Binds',
  'VolumesFrom',
  'NetworkMode',
  'PortBindings',
  'PublishAllPorts',
  'Dns',
  'DnsOptions',
  'DnsSearch',
  'ExtraHosts',
  'Links',
];
// Unicode simple folding matches Go encoding/json, including long s.
const RESERVED_HOST_CONFIG_PATTERN = new RegExp(
  `^(?:${RESERVED_HOST_CONFIG_KEYS.join('|')})$`,
  'iu',
);

function parseNetworkMode(value: unknown): DockerNetworkMode {
  if (value === undefined) return 'none';
  if (value === 'none' || value === 'bridge' || value === 'host' || value === 'custom') {
    return value;
  }
  if (typeof value === 'string' && value.startsWith('container:')) {
    const target = value.slice('container:'.length);
    if (!target.trim()) fail('network.mode container target must be non-empty');
    return value as `container:${string}`;
  }
  fail('network.mode must be one of none, bridge, host, custom, or container:<target>');
}

function resolvePorts(rawPorts: unknown): ResolvedPortBinding[] {
  if (rawPorts === undefined) return [];
  if (!Array.isArray(rawPorts)) fail('network.ports must be an array');
  const ports: ResolvedPortBinding[] = [];
  const seenExact = new Set<string>();
  const hostBindings = new Map<string, Array<{ hostIp: string | undefined }>>();

  rawPorts.forEach((rawPort, index) => {
    if (!isRecord(rawPort)) fail(`network.ports[${index}] must be an object`);

    const containerPort = rawPort.containerPort;
    if (
      typeof containerPort !== 'number' ||
      !Number.isInteger(containerPort) ||
      containerPort < 1 ||
      containerPort > 65535
    ) {
      fail(`network.ports[${index}].containerPort must be an integer between 1 and 65535`);
    }

    const rawProtocol = rawPort.protocol;
    let protocol: ResolvedPortBinding['protocol'] = 'tcp';
    if (rawProtocol !== undefined) {
      if (rawProtocol !== 'tcp' && rawProtocol !== 'udp' && rawProtocol !== 'sctp') {
        fail(`network.ports[${index}].protocol must be one of tcp, udp, sctp`);
      }
      protocol = rawProtocol;
    }

    const rawHostPort = rawPort.hostPort;
    let hostPort: number | undefined;
    if (rawHostPort !== undefined) {
      if (
        typeof rawHostPort !== 'number' ||
        !Number.isInteger(rawHostPort) ||
        rawHostPort < 1 ||
        rawHostPort > 65535
      ) {
        fail(`network.ports[${index}].hostPort must be an integer between 1 and 65535`);
      }
      hostPort = rawHostPort;
    }

    const hostIp = optionalString(rawPort.hostIp, `network.ports[${index}].hostIp`);

    const exactKey = JSON.stringify([containerPort, protocol, hostIp ?? null, hostPort ?? null]);
    if (seenExact.has(exactKey)) {
      fail(`duplicate port binding: ${containerPort}/${protocol}`);
    }
    seenExact.add(exactKey);

    if (hostPort !== undefined) {
      const key = `${protocol}:${hostPort}`;
      const bindings = hostBindings.get(key) ?? [];
      const isWildcard = (ip: string | undefined) =>
        ip === undefined || ip === '0.0.0.0' || ip === '::';
      for (const existing of bindings) {
        if (isWildcard(existing.hostIp) || isWildcard(hostIp) || existing.hostIp === hostIp) {
          fail(`duplicate host port binding: ${hostPort}/${protocol}`);
        }
      }
      bindings.push({ hostIp });
      hostBindings.set(key, bindings);
    }

    const binding: ResolvedPortBinding = { containerPort, protocol };
    if (hostIp !== undefined) binding.hostIp = hostIp;
    if (hostPort !== undefined) binding.hostPort = hostPort;
    ports.push(binding);
  });

  return ports;
}

function resolveNetwork(
  rawNetworkValue: unknown,
  utsMode: string | undefined,
): ResolvedDockerNetwork {
  if (rawNetworkValue !== undefined && !isRecord(rawNetworkValue)) {
    fail('network must be an object');
  }
  const raw: Record<string, unknown> = rawNetworkValue ?? {};
  const mode = parseNetworkMode(raw.mode);

  const forbidden = (fields: string[]) => {
    for (const field of fields) {
      if (raw[field] !== undefined) {
        fail(`network.${field} is not allowed with network mode '${mode}'`);
      }
    }
  };

  if (mode === 'none') {
    forbidden([
      'networks',
      'hostname',
      'domainname',
      'dns',
      'dnsSearch',
      'dnsOptions',
      'extraHosts',
      'macAddress',
      'ports',
      'publishAllPorts',
    ]);
  } else if (mode === 'bridge') {
    forbidden(['networks']);
  } else if (mode === 'host') {
    forbidden([
      'networks',
      'dns',
      'dnsSearch',
      'dnsOptions',
      'extraHosts',
      'macAddress',
      'ports',
      'publishAllPorts',
    ]);
    if (utsMode === 'host') forbidden(['hostname', 'domainname']);
  } else if (mode === 'custom') {
    if (raw.macAddress !== undefined) {
      fail('network.macAddress is not allowed with custom network mode');
    }
  } else if (mode.startsWith('container:')) {
    forbidden([
      'networks',
      'hostname',
      'domainname',
      'dns',
      'dnsSearch',
      'dnsOptions',
      'extraHosts',
      'macAddress',
      'ports',
      'publishAllPorts',
    ]);
  }

  const hostname = optionalString(raw.hostname, 'network.hostname');
  const domainname = optionalString(raw.domainname, 'network.domainname');
  const dns = stringArray(raw.dns, 'network.dns');
  const dnsSearch = stringArray(raw.dnsSearch, 'network.dnsSearch');
  const dnsOptions = stringArray(raw.dnsOptions, 'network.dnsOptions');
  const extraHosts = stringArray(raw.extraHosts, 'network.extraHosts');
  const macAddress = optionalString(raw.macAddress, 'network.macAddress');
  if (macAddress !== undefined && !MAC_ADDRESS_PATTERN.test(macAddress)) {
    fail('network.macAddress must be a valid MAC address');
  }
  const publishAllPortsValue = raw.publishAllPorts;
  if (publishAllPortsValue !== undefined && typeof publishAllPortsValue !== 'boolean') {
    fail('network.publishAllPorts must be a boolean');
  }
  const publishAllPorts = publishAllPortsValue ?? false;

  let networks: DockerNetworkAttachment[] = [];
  if (mode === 'custom') {
    if (!Array.isArray(raw.networks) || raw.networks.length === 0) {
      fail("network mode 'custom' requires a non-empty networks array");
    }
    const names = new Set<string>();
    const ipv4Addresses = new Set<string>();
    const ipv6Addresses = new Set<string>();
    const macAddresses = new Set<string>();

    networks = raw.networks.map((rawAttachment, index): DockerNetworkAttachment => {
      if (!isRecord(rawAttachment)) fail(`network.networks[${index}] must be an object`);
      const name = optionalString(rawAttachment.name, `network.networks[${index}].name`);
      if (name === undefined) fail(`network.networks[${index}].name is required`);
      if (names.has(name)) fail(`duplicate network name: ${name}`);
      names.add(name);

      const attachment: DockerNetworkAttachment = { name };

      const aliases = stringArray(rawAttachment.aliases, `network.networks[${index}].aliases`);
      if (aliases !== undefined) attachment.aliases = aliases;
      const linkLocalIps = stringArray(
        rawAttachment.linkLocalIps,
        `network.networks[${index}].linkLocalIps`,
      );
      if (linkLocalIps !== undefined) attachment.linkLocalIps = linkLocalIps;
      const links = stringArray(rawAttachment.links, `network.networks[${index}].links`);
      if (links !== undefined) attachment.links = links;

      const ipv4Address = optionalString(
        rawAttachment.ipv4Address,
        `network.networks[${index}].ipv4Address`,
      );
      if (ipv4Address !== undefined) {
        if (ipv4Addresses.has(ipv4Address)) {
          fail(`duplicate network IPv4 address across attachments: ${ipv4Address}`);
        }
        ipv4Addresses.add(ipv4Address);
        attachment.ipv4Address = ipv4Address;
      }

      const ipv6Address = optionalString(
        rawAttachment.ipv6Address,
        `network.networks[${index}].ipv6Address`,
      );
      if (ipv6Address !== undefined) {
        if (ipv6Addresses.has(ipv6Address)) {
          fail(`duplicate network IPv6 address across attachments: ${ipv6Address}`);
        }
        ipv6Addresses.add(ipv6Address);
        attachment.ipv6Address = ipv6Address;
      }

      const attachmentMac = optionalString(
        rawAttachment.macAddress,
        `network.networks[${index}].macAddress`,
      );
      if (attachmentMac !== undefined) {
        if (!MAC_ADDRESS_PATTERN.test(attachmentMac)) {
          fail(`network.networks[${index}].macAddress must be a valid MAC address`);
        }
        const macKey = attachmentMac.toLowerCase();
        if (macAddresses.has(macKey)) {
          fail(`duplicate network MAC address across attachments: ${attachmentMac}`);
        }
        macAddresses.add(macKey);
        attachment.macAddress = attachmentMac;
      }

      const driverOpts = stringMap(
        rawAttachment.driverOpts,
        `network.networks[${index}].driverOpts`,
      );
      if (driverOpts !== undefined) attachment.driverOpts = driverOpts;

      return attachment;
    });
  }

  const ports = resolvePorts(raw.ports);

  const network: ResolvedDockerNetwork = {
    mode,
    networks,
    ports,
    publishAllPorts,
  };
  if (hostname !== undefined) network.hostname = hostname;
  if (domainname !== undefined) network.domainname = domainname;
  if (dns !== undefined) network.dns = dns;
  if (dnsSearch !== undefined) network.dnsSearch = dnsSearch;
  if (dnsOptions !== undefined) network.dnsOptions = dnsOptions;
  if (extraHosts !== undefined) network.extraHosts = extraHosts;
  if (macAddress !== undefined) network.macAddress = macAddress;
  return network;
}

function resolveMounts(rawMounts: unknown, workspacePath: string): ResolvedDockerMount[] {
  if (rawMounts === undefined) {
    return [{ type: 'volume', managed: true, target: workspacePath, readOnly: false }];
  }
  if (!Array.isArray(rawMounts)) fail('mounts must be an array');

  const targets = new Set<string>();
  return rawMounts.map((rawMount, index): ResolvedDockerMount => {
    if (!isRecord(rawMount)) fail(`mounts[${index}] must be an object`);
    const target = containerPath(rawMount.target, `mounts[${index}].target`);
    if (targets.has(target)) fail(`duplicate mount target: ${target}`);
    targets.add(target);

    const rawReadOnly = rawMount.readOnly;
    if (rawReadOnly !== undefined && typeof rawReadOnly !== 'boolean') {
      fail(`mounts[${index}].readOnly must be a boolean`);
    }
    const readOnly = rawReadOnly ?? false;

    if (rawMount.type === 'bind') {
      const rawSource = rawMount.source;
      if (typeof rawSource !== 'string' || !rawSource.trim() || !posix.isAbsolute(rawSource)) {
        fail(`mounts[${index}].source must be an absolute path`);
      }
      const source = posix.normalize(rawSource);
      return { type: 'bind', source, managed: false, target, readOnly };
    }

    if (rawMount.type === 'volume') {
      const rawName = rawMount.name;
      if (rawName === undefined) {
        return { type: 'volume', managed: true, target, readOnly };
      }
      if (typeof rawName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(rawName)) {
        fail(`mounts[${index}].name must be a valid volume name`);
      }
      if (rawName.startsWith('legion-ws-')) {
        fail(`volume mount name must not use the legion-ws- prefix: ${rawName}`);
      }
      return { type: 'volume', name: rawName, managed: false, target, readOnly };
    }

    fail(`mounts[${index}].type must be 'bind' or 'volume'`);
  });
}

function resolveDevices(value: unknown): ResolvedDockerDevice[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail('devices must be an array');
  return value.map((rawDevice, index): ResolvedDockerDevice => {
    if (!isRecord(rawDevice)) fail(`devices[${index}] must be an object`);
    const source = optionalString(rawDevice.source, `devices[${index}].source`);
    if (source === undefined) fail(`devices[${index}].source is required`);
    const target = optionalString(rawDevice.target, `devices[${index}].target`) ?? source;
    const rawPermissions = rawDevice.permissions;
    let permissions = 'rwm';
    if (rawPermissions !== undefined) {
      if (
        typeof rawPermissions !== 'string' ||
        rawPermissions.length === 0 ||
        !/^[rwm]+$/.test(rawPermissions) ||
        new Set(rawPermissions).size !== rawPermissions.length
      ) {
        fail(`devices[${index}].permissions must contain unique characters from r, w, m`);
      }
      permissions = rawPermissions;
    }
    return { source, target, permissions };
  });
}

export function resolveDockerDefinition(
  definition: WorkspaceDefinition,
  providerName: string,
): ResolvedDockerDefinition {
  const provider = definition.providers?.[providerName];
  const rawProviderSpec = provider?.spec;
  if (rawProviderSpec !== undefined && !isRecord(rawProviderSpec)) {
    fail(`providers.${providerName}.spec must be an object`);
  }
  const rawConfig = provider?.config;
  if (rawConfig !== undefined && !isRecord(rawConfig)) {
    fail(`providers.${providerName}.config must be an object`);
  }
  const config: Record<string, unknown> = rawConfig ?? {};
  const spec: Record<string, unknown> = {
    ...(definition.spec as Record<string, unknown>),
    ...(rawProviderSpec ?? {}),
  };

  const rawImage = spec.image;
  if (typeof rawImage !== 'string' || !rawImage.trim()) {
    fail('spec.image is required');
  }
  const image = rawImage;

  const workspacePath =
    config.workspacePath === undefined
      ? '/workspace'
      : containerPath(config.workspacePath, 'workspacePath');

  const rawRoot = spec.root ?? '';
  if (typeof rawRoot !== 'string') fail('spec.root must be a relative path');
  let root = posix.normalize(rawRoot);
  if (root.length > 1) root = root.replace(/\/+$/, '');
  if (root === '.') root = '';
  if (
    posix.isAbsolute(rawRoot) ||
    posix.isAbsolute(root) ||
    root === '..' ||
    root.startsWith('../')
  ) {
    fail('spec.root must be a relative path inside the workspace');
  }

  const setup = stringArray(spec.setup, 'spec.setup') ?? [];
  const env = stringMap(spec.env, 'spec.env') ?? {};

  const resources: { nanoCpus?: number; memoryBytes?: number } = {};
  const rawResources = spec.resources;
  if (rawResources !== undefined) {
    if (!isRecord(rawResources)) fail('spec.resources must be an object');
    const rawCpu = rawResources.cpu;
    if (rawCpu !== undefined) {
      if (typeof rawCpu !== 'number' || !Number.isFinite(rawCpu) || rawCpu <= 0) {
        fail('spec.resources.cpu must be a positive number');
      }
      resources.nanoCpus = Math.round(rawCpu * 1e9);
    }
    const rawMemoryMb = rawResources.memoryMb;
    if (rawMemoryMb !== undefined) {
      if (typeof rawMemoryMb !== 'number' || !Number.isInteger(rawMemoryMb) || rawMemoryMb <= 0) {
        fail('spec.resources.memoryMb must be a positive integer');
      }
      resources.memoryBytes = rawMemoryMb * 1024 * 1024;
    }
  }

  const rawPullPolicy = config.pullPolicy;
  let pullPolicy: 'never' | 'missing' | 'always';
  if (rawPullPolicy === undefined) {
    pullPolicy = 'missing';
  } else if (
    rawPullPolicy === 'never' ||
    rawPullPolicy === 'missing' ||
    rawPullPolicy === 'always'
  ) {
    pullPolicy = rawPullPolicy;
  } else {
    fail('pullPolicy must be one of never, missing, always');
  }

  const mounts = resolveMounts(config.mounts, workspacePath);

  const rawShell = config.shell;
  if (rawShell !== undefined && !isRecord(rawShell)) fail('shell must be an object');
  const shellRaw: Record<string, unknown> = rawShell ?? {};
  const shell = {
    program: optionalString(shellRaw.program, 'shell.program') ?? '/bin/sh',
    args: stringArray(shellRaw.args, 'shell.args') ?? ['-c'],
  };

  const user = optionalString(config.user, 'user');
  const entrypoint = stringArray(config.entrypoint, 'entrypoint');
  const command = stringArray(config.command, 'command');

  const labelsValue = stringMap(config.labels, 'labels') ?? {};
  for (const key of Object.keys(labelsValue)) {
    if (key.startsWith(RESERVED_LABEL_PREFIX)) {
      fail(`labels must not use reserved label prefix '${RESERVED_LABEL_PREFIX}': ${key}`);
    }
  }
  const labels = { ...labelsValue };

  const privileged = optionalBoolean(config.privileged, 'privileged');
  const capAdd = stringArray(config.capAdd, 'capAdd');
  const capDrop = stringArray(config.capDrop, 'capDrop');
  const securityOpt = stringArray(config.securityOpt, 'securityOpt');
  const devices = resolveDevices(config.devices);
  const readOnlyRootfs = optionalBoolean(config.readOnlyRootfs, 'readOnlyRootfs');
  const pidMode = optionalString(config.pidMode, 'pidMode');
  const ipcMode = optionalString(config.ipcMode, 'ipcMode');
  const utsMode = optionalString(config.utsMode, 'utsMode');
  const usernsMode = optionalString(config.usernsMode, 'usernsMode');
  const shmSize = optionalPositiveInteger(config.shmSize, 'shmSize');
  const runtime = optionalString(config.runtime, 'runtime');
  const init = optionalBoolean(config.init, 'init');
  const stopTimeout = optionalNonNegativeInteger(config.stopTimeout, 'stopTimeout');
  const stopSignal = optionalString(config.stopSignal, 'stopSignal');
  const setupTimeoutMs = optionalPositiveInteger(config.setupTimeoutMs, 'setupTimeoutMs') ?? 600000;

  const rawHostConfig = config.hostConfig;
  let hostConfig: Record<string, unknown> = {};
  if (rawHostConfig !== undefined) {
    if (!isRecord(rawHostConfig)) fail('hostConfig must be an object');
    for (const key of Object.keys(rawHostConfig)) {
      if (RESERVED_HOST_CONFIG_PATTERN.test(key)) {
        fail(`hostConfig.${key} is a reserved provider-owned key`);
      }
    }
    hostConfig = { ...rawHostConfig };
  }

  const network = resolveNetwork(config.network, utsMode);

  const resolved: ResolvedDockerDefinition = {
    providerName,
    image,
    workspacePath,
    root,
    setup,
    env,
    resources,
    pullPolicy,
    mounts,
    shell,
    network,
    labels,
    setupTimeoutMs,
    hostConfig,
  };
  if (user !== undefined) resolved.user = user;
  if (entrypoint !== undefined) resolved.entrypoint = entrypoint;
  if (command !== undefined) resolved.command = command;
  if (privileged !== undefined) resolved.privileged = privileged;
  if (capAdd !== undefined) resolved.capAdd = capAdd;
  if (capDrop !== undefined) resolved.capDrop = capDrop;
  if (securityOpt !== undefined) resolved.securityOpt = securityOpt;
  if (devices !== undefined) resolved.devices = devices;
  if (readOnlyRootfs !== undefined) resolved.readOnlyRootfs = readOnlyRootfs;
  if (pidMode !== undefined) resolved.pidMode = pidMode;
  if (ipcMode !== undefined) resolved.ipcMode = ipcMode;
  if (utsMode !== undefined) resolved.utsMode = utsMode;
  if (usernsMode !== undefined) resolved.usernsMode = usernsMode;
  if (shmSize !== undefined) resolved.shmSize = shmSize;
  if (runtime !== undefined) resolved.runtime = runtime;
  if (init !== undefined) resolved.init = init;
  if (stopTimeout !== undefined) resolved.stopTimeout = stopTimeout;
  if (stopSignal !== undefined) resolved.stopSignal = stopSignal;
  return resolved;
}

export function validateDockerDefinition(
  definition: WorkspaceDefinition,
  providerName: string,
): void {
  resolveDockerDefinition(definition, providerName);
}

async function canonicalWithNearestAncestor(input: string): Promise<string> {
  let current = resolve(input);
  const tail: string[] = [];
  while (true) {
    try {
      const canonical = await realpath(current);
      return tail.length ? resolve(canonical, ...tail.reverse()) : canonical;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        const detail = error instanceof Error ? error.message : String(error);
        fail(`failed to resolve bind mount path '${input}'${code ? ` (${code})` : ''}: ${detail}`);
      }
      const parent = dirname(current);
      if (parent === current) return resolve(input);
      tail.push(basename(current));
      current = parent;
    }
  }
}

export async function assertBindAllowed(
  source: string,
  allowedMountRoots: string[],
): Promise<void> {
  if (!posix.isAbsolute(source)) fail(`bind mount source must be absolute: ${source}`);
  if (allowedMountRoots.length === 0) {
    fail(`bind mount '${source}' is not allowed: no bind mount roots are configured`);
  }
  const canonicalSource = await canonicalWithNearestAncestor(source);
  for (const root of allowedMountRoots) {
    const canonicalRoot = await canonicalWithNearestAncestor(root);
    const rel = relative(canonicalRoot, canonicalSource);
    if (rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))) return;
  }
  fail(`bind mount '${source}' is not allowed by allowedMountRoots`);
}
