import type { Readable, Writable } from 'node:stream';

export interface DockerContainerSpec {
  name: string;
  image: string;
  user?: string;
  workingDir: string;
  env: string[];
  labels: Record<string, string>;
  entrypoint?: string[];
  command?: string[];
  hostname?: string;
  domainname?: string;
  macAddress?: string;
  stopSignal?: string;
  stopTimeout?: number;
  exposedPorts?: string[];
  hostConfig: Record<string, unknown>;
  networkingConfig?: { EndpointsConfig: Record<string, DockerEndpointConfig> };
}

export interface DockerEndpointConfig {
  Aliases?: string[];
  IPAMConfig?: { IPv4Address?: string; IPv6Address?: string; LinkLocalIPs?: string[] };
  MacAddress?: string;
  Links?: string[];
  DriverOpts?: Record<string, string>;
}

export interface DockerContainerInfo {
  id: string;
  name: string;
  running: boolean;
  status: string;
  labels: Record<string, string>;
  stopSignal?: string;
  stopTimeout?: number;
}

export interface DockerExecSpec {
  containerId: string;
  cmd: string[];
  workingDir?: string;
  env?: string[];
  user?: string;
  tty: boolean;
  attachStdin: boolean;
  consoleSize?: { cols: number; rows: number };
}

export interface DockerExecInfo {
  id: string;
  running: boolean;
  exitCode: number | null;
  /** Daemon namespace only; never use as a container signal target. */
  pid: number;
}

export interface DockerExecSession {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  close(): void;
}

export interface DockerArchiveStat {
  type: 'file' | 'directory' | 'other';
  size: number;
  mtimeMs: number;
}

export interface DockerClient {
  ping(): Promise<void>;
  inspectImage(image: string): Promise<{ id: string } | null>;
  pullImage(image: string, onProgress?: (event: unknown) => void): Promise<void>;
  createContainer(spec: DockerContainerSpec): Promise<{ id: string }>;
  inspectContainer(id: string): Promise<DockerContainerInfo | null>;
  startContainer(id: string): Promise<void>;
  stopContainer(id: string, opts?: { timeoutSeconds?: number; signal?: string }): Promise<void>;
  removeContainer(id: string, opts?: { force?: boolean }): Promise<void>;
  createVolume(name: string, labels?: Record<string, string>): Promise<void>;
  inspectVolume(name: string): Promise<{ name: string } | null>;
  removeVolume(name: string): Promise<void>;
  createExec(spec: DockerExecSpec): Promise<{ id: string }>;
  startExec(execId: string, opts: { tty: boolean; stdin: boolean }): Promise<DockerExecSession>;
  inspectExec(execId: string): Promise<DockerExecInfo>;
  resizeExec(execId: string, cols: number, rows: number): Promise<void>;
  streamArchive(containerId: string, path: string): Promise<Readable>;
  getArchive(containerId: string, path: string): Promise<Buffer>;
  putArchive(containerId: string, path: string, tar: Buffer): Promise<void>;
  headArchive(containerId: string, path: string): Promise<DockerArchiveStat | null>;
}
