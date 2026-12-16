import type { ParticipantConfig } from './participant.js';
import type { ProcessHandle, ProcessListFilter } from './process.js';

export interface WorkspaceSpec {
  /** Filesystem root of the workspace (local/ssh host or remote directory). */
  path?: string;
  /** Default working directory for exec, relative to the workspace root. */
  root?: string;
  /** Image/template hint for container and VM providers. */
  image?: string;
  /** Commands run at create/start. */
  setup?: string[];
  env?: Record<string, string>;
  resources?: { cpu?: number; memoryMb?: number; diskMb?: number };
}

export interface DockerMountBind {
  type: 'bind';
  source: string;
  target: string;
  readOnly?: boolean;
}

export interface DockerMountVolume {
  type: 'volume';
  name?: string;
  target: string;
  readOnly?: boolean;
}

export type DockerMount = DockerMountBind | DockerMountVolume;

export interface DockerShellConfig {
  program?: string;
  args?: string[];
}

export interface DockerNetworkAttachment {
  name: string;
  aliases?: string[];
  ipv4Address?: string;
  ipv6Address?: string;
  linkLocalIps?: string[];
  macAddress?: string;
  links?: string[];
  driverOpts?: Record<string, string>;
}

export interface DockerPortBinding {
  containerPort: number;
  protocol?: 'tcp' | 'udp' | 'sctp';
  hostIp?: string;
  hostPort?: number;
}

export type DockerNetworkMode = 'none' | 'bridge' | 'host' | `container:${string}` | 'custom';

export interface DockerNetworkConfig {
  mode?: DockerNetworkMode;
  networks?: DockerNetworkAttachment[];
  hostname?: string;
  domainname?: string;
  dns?: string[];
  dnsSearch?: string[];
  dnsOptions?: string[];
  extraHosts?: string[];
  macAddress?: string;
  ports?: DockerPortBinding[];
  publishAllPorts?: boolean;
}

export interface DockerDevice {
  source: string;
  target?: string;
  permissions?: string;
}

export interface DockerWorkspaceConfig {
  workspacePath?: string;
  pullPolicy?: 'never' | 'missing' | 'always';
  mounts?: DockerMount[];
  shell?: DockerShellConfig;
  network?: DockerNetworkConfig;
  user?: string;
  entrypoint?: string[];
  command?: string[];
  labels?: Record<string, string>;
  privileged?: boolean;
  capAdd?: string[];
  capDrop?: string[];
  securityOpt?: string[];
  devices?: DockerDevice[];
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
  setupTimeoutMs?: number;
  hostConfig?: Record<string, unknown>;
}

export interface WorkspaceProviderOverride {
  spec?: Partial<WorkspaceSpec>;
  config?: Record<string, unknown>;
}

export interface WorkspaceAcl {
  participants?: string[];
  groups?: string[];
}

export interface WorkspaceDefinition {
  id: string;
  name: string;
  description?: string;
  lifecycle: 'persistent' | 'ephemeral';
  spec: WorkspaceSpec;
  providers: Record<string, WorkspaceProviderOverride>;
  defaultProvider: string;
  access?: WorkspaceAcl;
  manage?: WorkspaceAcl;
  autoStart?: boolean;
  idleTimeoutMs?: number | null;
  idleTeardownMs?: number | null;
}

export type WorkspaceInstanceState =
  'creating' | 'starting' | 'running' | 'stopped' | 'destroying' | 'destroyed' | 'error';

export interface WorkspaceInstance {
  id: string;
  definitionId: string;
  provider: string;
  label?: string;
  state: WorkspaceInstanceState;
  creatorId: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  error?: string;
  providerState?: Record<string, unknown>;
  /** Only retained on removed instances whose historical processes still exist. */
  archivedProcessAccess?: { access?: WorkspaceAcl };
}

export interface WorkspaceProviderConfig {
  name: string;
  kind: string;
  module?: string;
  enabled?: boolean;
  options?: Record<string, unknown>;
}

export interface WorkspaceProviderCapabilities {
  static: boolean;
  create: boolean;
  destroy: boolean;
  start: boolean;
  stop: boolean;
  fs: boolean;
  exec: boolean;
  /** Supports managed long-running processes in addition to one-shot exec. */
  processes?: boolean;
  interactive: boolean;
  tty: boolean;
}

export interface WorkspaceProviderDescription {
  name: string;
  kind: string;
  capabilities: WorkspaceProviderCapabilities;
}

export interface WorkspaceSessionCapabilities {
  fs: boolean;
  exec: boolean;
  interactive: boolean;
  tty: boolean;
}

export interface WorkspaceEntry {
  name: string;
  type: 'file' | 'directory' | 'other';
}

export interface WorkspaceStat {
  type: 'file' | 'directory' | 'other';
  size: number;
  mtimeMs: number;
}

export interface WorkspaceReadResult {
  data: Buffer;
  totalBytes: number;
  from: number;
  revision?: string;
}

export interface WorkspaceWriteResult {
  created: boolean;
  revision?: string;
}

export interface WorkspaceExecOpts {
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  shell?: boolean;
  tty?: boolean;
  cols?: number;
  rows?: number;
  name?: string;
  participantId?: string;
}

export interface WorkspaceExecResult {
  processId: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface WorkspaceOutputChunk {
  data: Buffer;
  totalBytes: number;
  from: number;
}

export interface WorkspaceFs {
  list(path: string): Promise<WorkspaceEntry[]>;
  read(
    path: string,
    options?: { maxBytes?: number; revision?: boolean },
  ): Promise<WorkspaceReadResult>;
  stat(path: string): Promise<WorkspaceStat>;
  write(path: string, data: Buffer | string): Promise<WorkspaceWriteResult>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  delete(path: string): Promise<void>;
  revision?(path: string): Promise<string>;
  conditionalWrite?(
    path: string,
    data: Buffer | string,
    revision: string,
  ): Promise<WorkspaceWriteResult>;
}

export interface WorkspaceExec {
  exec(command: string, opts?: WorkspaceExecOpts): Promise<WorkspaceExecResult>;
  start?(command: string, opts?: WorkspaceExecOpts): Promise<ProcessHandle>;
  readOutput?(
    processId: string,
    opts?: { bytes?: number; from?: number },
  ): Promise<WorkspaceOutputChunk>;
  writeInput?(processId: string, data: string, eof?: boolean): Promise<void>;
  stop?(
    processId: string,
    opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number },
  ): Promise<void>;
  list?(filter?: ProcessListFilter): Promise<ProcessHandle[]>;
  delete?(processId: string): Promise<void>;
}

export interface WorkspaceSession {
  readonly instanceId: string;
  /** Root namespace for workspace-relative paths and `pathPrefix` scopes. */
  readonly rootPath: string;
  readonly capabilities: WorkspaceSessionCapabilities;
  readonly fs: WorkspaceFs;
  readonly exec?: WorkspaceExec;
}

export interface ProviderInstanceRef {
  label?: string;
  state?: WorkspaceInstanceState;
  providerState?: Record<string, unknown>;
}

export interface CreateOpts {
  creatorId: string;
  label?: string;
}

export interface WorkspaceProvider {
  readonly name: string;
  readonly kind: string;
  readonly capabilities: WorkspaceProviderCapabilities;
  validateDefinition?(definition: WorkspaceDefinition, providerName: string): void;
  list?(definition: WorkspaceDefinition): Promise<ProviderInstanceRef[]>;
  create?(definition: WorkspaceDefinition, opts: CreateOpts): Promise<ProviderInstanceRef>;
  destroy?(instance: WorkspaceInstance): Promise<void>;
  start?(instance: WorkspaceInstance): Promise<ProviderInstanceRef | void>;
  stop?(instance: WorkspaceInstance): Promise<void>;
  open(instance: WorkspaceInstance): Promise<WorkspaceSession>;
}

export interface WorkspaceDefaultDescription {
  instanceId: string;
  definitionId?: string;
  rootPath: string;
  legacy: boolean;
}

export interface WorkspaceRegistryLike {
  resolve(participant: ParticipantConfig, requested?: string): Promise<WorkspaceSession>;
  /** Select an accessible instance without opening or starting it. */
  resolveInstanceId(participant: ParticipantConfig, requested?: string): string;
  canAccessArchivedProcesses?(workspaceId: string, participant: ParticipantConfig): boolean;
  describeDefault(
    participant: ParticipantConfig,
    workspace?: string,
  ): Promise<WorkspaceDefaultDescription>;
  listDefinitions(participant: ParticipantConfig): Promise<WorkspaceDefinition[]>;
  listProviders(): WorkspaceProviderDescription[];
  getDefinition(
    id: string,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition | undefined>;
  listInstances(definitionId: string, participant: ParticipantConfig): Promise<WorkspaceInstance[]>;
  createInstance(
    definitionId: string,
    participant: ParticipantConfig,
    opts?: { provider?: string; label?: string },
  ): Promise<WorkspaceInstance>;
  destroyInstance(instanceId: string, participant: ParticipantConfig): Promise<void>;
  startInstance(instanceId: string, participant: ParticipantConfig): Promise<WorkspaceInstance>;
  stopInstance(instanceId: string, participant: ParticipantConfig): Promise<WorkspaceInstance>;
  createDefinition(
    definition: WorkspaceDefinition,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition>;
  modifyDefinition(
    id: string,
    patch: Partial<WorkspaceDefinition>,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition>;
  deleteDefinition(id: string, participant: ParticipantConfig): Promise<void>;
}

/**
 * ACL rule: absent = open; `[]` = nobody; participants and groups are unioned.
 * An empty object (`{}`) has both lists absent and is open.
 */
export function workspaceAclAllows(
  acl: WorkspaceAcl | undefined,
  participant: Pick<ParticipantConfig, 'id' | 'groups'>,
): boolean {
  if (!acl) return true;
  if (acl.participants === undefined && acl.groups === undefined) return true;
  if (acl.participants?.includes(participant.id)) return true;
  if (acl.groups && participant.groups) {
    return participant.groups.some((group) => acl.groups!.includes(group));
  }
  return false;
}
