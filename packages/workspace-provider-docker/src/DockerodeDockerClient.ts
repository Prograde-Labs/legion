import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import Docker from 'dockerode';
import type {
  DockerArchiveStat,
  DockerClient,
  DockerContainerInfo,
  DockerContainerSpec,
  DockerExecInfo,
  DockerExecSession,
  DockerExecSpec,
} from './DockerClient.js';

function statusCode(error: unknown): number | undefined {
  const value =
    (error as { statusCode?: unknown; status?: unknown } | null)?.statusCode ??
    (error as { status?: unknown } | null)?.status;
  return typeof value === 'number' ? value : undefined;
}

async function nullable<T>(operation: () => Promise<T>): Promise<T | null> {
  try {
    return await operation();
  } catch (error) {
    if (statusCode(error) === 404) return null;
    throw error;
  }
}

async function ignoreNotFound(operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (statusCode(error) !== 404) throw error;
  }
}

function parseTarNumber(header: Buffer, start: number, end: number): number {
  const text = header.subarray(start, end).toString('latin1').replace(/\0/g, '').trim();
  if (text.length === 0) return 0;
  const value = Number.parseInt(text, 8);
  return Number.isNaN(value) ? 0 : value;
}

function parseTarHeader(header: Buffer): DockerArchiveStat {
  const typeflag = header[156];
  const type =
    typeflag === 0 || typeflag === 0x30 ? 'file' : typeflag === 0x35 ? 'directory' : 'other';
  return {
    type,
    size: parseTarNumber(header, 124, 136),
    mtimeMs: parseTarNumber(header, 136, 148) * 1000,
  };
}

async function readTarHeader(stream: Readable): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;

    const cleanup = () => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
    };

    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buffer);
      length += buffer.length;
      if (length >= 512) {
        cleanup();
        stream.destroy();
        resolve(Buffer.concat(chunks).subarray(0, 512));
      }
    };

    const onEnd = () => {
      cleanup();
      if (length < 512) {
        reject(new Error('Archive stream ended before a complete tar header was received'));
        return;
      }
      resolve(Buffer.concat(chunks).subarray(0, 512));
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

export class DockerodeDockerClient implements DockerClient {
  private readonly docker: Docker;

  constructor(
    socketPath: string,
    dockerFactory: (options: { socketPath: string }) => Docker = (options) => new Docker(options),
  ) {
    this.docker = dockerFactory({ socketPath });
  }

  async ping(): Promise<void> {
    await this.docker.ping();
  }

  async inspectImage(image: string): Promise<{ id: string } | null> {
    const info = await nullable(() => this.docker.getImage(image).inspect());
    return info ? { id: String(info.Id) } : null;
  }

  async pullImage(image: string, onProgress?: (event: unknown) => void): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const pull = this.docker.pull.bind(this.docker) as unknown as (
        image: string,
        callback: (error: unknown, stream?: NodeJS.ReadableStream) => void,
      ) => unknown;
      pull(image, (pullError, stream) => {
        if (pullError) {
          reject(pullError instanceof Error ? pullError : new Error(String(pullError)));
          return;
        }
        if (!stream) {
          reject(new Error(`Docker did not return a pull progress stream for ${image}`));
          return;
        }
        this.docker.modem.followProgress(
          stream,
          (progressError) => {
            if (progressError) reject(progressError);
            else resolve();
          },
          onProgress ? (event: unknown) => onProgress(event) : undefined,
        );
      });
    });
  }

  async createContainer(spec: DockerContainerSpec): Promise<{ id: string }> {
    const container = await this.docker.createContainer({
      name: spec.name,
      Image: spec.image,
      WorkingDir: spec.workingDir,
      Env: spec.env,
      Labels: spec.labels,
      HostConfig: spec.hostConfig as unknown as Docker.HostConfig,
      AttachStdin: false,
      AttachStdout: false,
      AttachStderr: false,
      Tty: false,
      OpenStdin: false,
      StdinOnce: false,
      ...(spec.user !== undefined ? { User: spec.user } : {}),
      ...(spec.entrypoint !== undefined ? { Entrypoint: spec.entrypoint } : {}),
      ...(spec.command !== undefined ? { Cmd: spec.command } : {}),
      ...(spec.hostname !== undefined ? { Hostname: spec.hostname } : {}),
      ...(spec.domainname !== undefined ? { Domainname: spec.domainname } : {}),
      ...(spec.macAddress !== undefined ? { MacAddress: spec.macAddress } : {}),
      ...(spec.stopSignal !== undefined ? { StopSignal: spec.stopSignal } : {}),
      ...(spec.stopTimeout !== undefined ? { StopTimeout: spec.stopTimeout } : {}),
      ...(spec.exposedPorts !== undefined
        ? {
            ExposedPorts: Object.fromEntries(spec.exposedPorts.map((port) => [port, {}])),
          }
        : {}),
      ...(spec.networkingConfig !== undefined ? { NetworkingConfig: spec.networkingConfig } : {}),
    });
    return { id: container.id };
  }

  async inspectContainer(id: string): Promise<DockerContainerInfo | null> {
    const info = await nullable(() => this.getContainer(id).inspect());
    if (!info) return null;
    const config = info.Config as typeof info.Config & {
      StopSignal?: string;
      StopTimeout?: number;
    };
    return {
      id: info.Id,
      name: info.Name,
      running: info.State.Running,
      status: info.State.Status,
      labels: info.Config.Labels ?? {},
      stopSignal: config.StopSignal,
      stopTimeout: config.StopTimeout,
    };
  }

  async startContainer(id: string): Promise<void> {
    try {
      await this.getContainer(id).start();
    } catch (error) {
      if (statusCode(error) !== 304) throw error;
    }
  }

  async stopContainer(
    id: string,
    opts?: { timeoutSeconds?: number; signal?: string },
  ): Promise<void> {
    await this.getContainer(id).stop({
      ...(opts?.timeoutSeconds !== undefined ? { t: opts.timeoutSeconds } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
  }

  async removeContainer(id: string, opts?: { force?: boolean }): Promise<void> {
    await ignoreNotFound(() =>
      this.getContainer(id).remove({ force: opts?.force ?? false, v: false }),
    );
  }

  async createVolume(name: string, labels?: Record<string, string>): Promise<void> {
    await this.docker.createVolume({ Name: name, Labels: labels });
  }

  async inspectVolume(name: string): Promise<{ name: string } | null> {
    const info = await nullable(() => this.docker.getVolume(name).inspect());
    return info ? { name: String(info.Name ?? name) } : null;
  }

  async removeVolume(name: string): Promise<void> {
    await ignoreNotFound(() => this.docker.getVolume(name).remove());
  }

  async createExec(spec: DockerExecSpec): Promise<{ id: string }> {
    const exec = await this.getContainer(spec.containerId).exec({
      Cmd: spec.cmd,
      AttachStdin: spec.attachStdin,
      AttachStdout: true,
      AttachStderr: true,
      Tty: spec.tty,
      ...(spec.workingDir !== undefined ? { WorkingDir: spec.workingDir } : {}),
      ...(spec.env !== undefined ? { Env: spec.env } : {}),
      ...(spec.user !== undefined ? { User: spec.user } : {}),
      ...(spec.consoleSize
        ? { ConsoleSize: [spec.consoleSize.rows, spec.consoleSize.cols] as [number, number] }
        : {}),
    });
    return { id: exec.id };
  }

  async startExec(
    execId: string,
    opts: { tty: boolean; stdin: boolean },
  ): Promise<DockerExecSession> {
    const exec = this.getExec(execId);
    const stream = await exec.start({ hijack: true, stdin: opts.stdin, Tty: opts.tty });

    if (opts.tty) {
      return {
        stdin: stream,
        stdout: stream,
        close: () => {
          stream.destroy();
        },
      };
    }

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let header: Buffer = Buffer.alloc(0);
    let frameStreamType: number | null = null;
    let frameRemaining = 0;

    const writePayload = (streamType: number, payload: Buffer) => {
      if (streamType === 2) stderr.write(payload);
      else stdout.write(payload);
    };

    stream.on('data', (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < data.length) {
        if (frameStreamType === null) {
          const needed = 8 - header.length;
          const take = Math.min(needed, data.length - offset);
          header = Buffer.concat([header, data.subarray(offset, offset + take)]);
          offset += take;
          if (header.length < 8) break;
          frameStreamType = header[0];
          frameRemaining = header.readUInt32BE(4);
          header = Buffer.alloc(0);
          if (frameRemaining === 0) frameStreamType = null;
        } else {
          const take = Math.min(frameRemaining, data.length - offset);
          writePayload(frameStreamType, data.subarray(offset, offset + take));
          offset += take;
          frameRemaining -= take;
          if (frameRemaining === 0) frameStreamType = null;
        }
      }
    });

    stream.on('end', () => {
      stdout.end();
      stderr.end();
    });

    stream.on('error', (error: Error) => {
      stdout.destroy(error);
      stderr.destroy(error);
    });

    return {
      stdin: stream,
      stdout,
      stderr,
      close: () => {
        stream.destroy();
        stdout.destroy();
        stderr.destroy();
      },
    };
  }

  async inspectExec(execId: string): Promise<DockerExecInfo> {
    const info = await this.getExec(execId).inspect();
    return {
      id: execId,
      running: info.Running,
      exitCode: info.ExitCode ?? null,
      pid: info.Pid ?? 0,
    };
  }

  async resizeExec(execId: string, cols: number, rows: number): Promise<void> {
    await this.getExec(execId).resize({ h: rows, w: cols });
  }

  async streamArchive(containerId: string, path: string): Promise<Readable> {
    return (await this.getContainer(containerId).getArchive({ path })) as Readable;
  }
  async getArchive(containerId: string, path: string): Promise<Buffer> {
    const stream = await this.streamArchive(containerId, path);
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  }

  async putArchive(containerId: string, path: string, tar: Buffer): Promise<void> {
    await this.getContainer(containerId).putArchive(tar, { path });
  }

  async headArchive(containerId: string, path: string): Promise<DockerArchiveStat | null> {
    const stream = await nullable(() => this.getContainer(containerId).getArchive({ path }));
    if (!stream) return null;
    const header = await readTarHeader(stream as Readable);
    return parseTarHeader(header);
  }

  private getContainer(id: string): ReturnType<Docker['getContainer']> {
    return this.docker.getContainer(id);
  }

  private getExec(id: string): ReturnType<Docker['getExec']> {
    return this.docker.getExec(id);
  }
}
