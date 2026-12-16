import { readIdentity, releaseCommand, type DockerExecIdentity } from './DockerExecIdentity.js';
import type { Readable } from 'node:stream';
import type {
  ProcessBackend,
  ProcessBackendContext,
  ProcessOutputStream,
} from '@legion-collective/core';
import type {
  DockerClient,
  DockerExecInfo,
  DockerExecSession,
  DockerExecSpec,
} from './DockerClient.js';
import type { DockerShellRunner } from './DockerShellRunner.js';

const EXEC_INSPECT_INTERVAL_MS = 50;
const STOP_WAIT_MS = 2000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExecStopped(client: DockerClient, execId: string): Promise<DockerExecInfo> {
  for (;;) {
    const info = await client.inspectExec(execId);
    if (!info.running) return info;
    await delay(EXEC_INSPECT_INTERVAL_MS);
  }
}

function waitForExitOrTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    promise.then(finish, finish);
  });
}

export class DockerProcessBackend implements ProcessBackend {
  get pid() {
    return this.identity.pid;
  }
  get backendIdentity() {
    return `docker:${this.execId}:${this.identity.ticks}`;
  }
  private finished = false;
  private exitSignal: string | null = null;
  private remainingStreams = 0;
  private readonly exitPromise: Promise<void>;
  private resolveExit!: () => void;

  constructor(
    private readonly client: DockerClient,
    private readonly execId: string,
    private readonly session: DockerExecSession,
    private readonly tty: boolean,
    private readonly context: ProcessBackendContext,
    private readonly runner: DockerShellRunner,
    private readonly identity: DockerExecIdentity,
  ) {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  attach(): void {
    const streams: Array<{ stream: Readable; output: ProcessOutputStream }> = [
      { stream: this.session.stdout, output: this.tty ? 'combined' : 'stdout' },
    ];
    if (!this.tty && this.session.stderr) {
      streams.push({ stream: this.session.stderr, output: 'stderr' });
    }
    this.remainingStreams = streams.length;
    for (const { stream, output } of streams) {
      stream.on('data', (chunk: Buffer | string) => {
        this.context.output(output, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      stream.once('error', (error: Error) => this.fail(error));
      stream.once('end', () => {
        this.remainingStreams -= 1;
        if (this.remainingStreams <= 0) void this.finishFromInspect();
      });
    }
  }

  async writeInput(data: string, eof = false): Promise<void> {
    if (data.length > 0) {
      await new Promise<void>((resolve, reject) => {
        this.session.stdin.write(Buffer.from(data), (error) => (error ? reject(error) : resolve()));
      });
    }
    if (eof) {
      await new Promise<void>((resolve) => {
        this.session.stdin.end(() => resolve());
      });
    }
  }

  async resize(cols: number, rows: number): Promise<void> {
    await this.client.resizeExec(this.execId, cols, rows);
  }

  async stop(opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number }): Promise<void> {
    if (this.finished) return;
    const signal = opts?.signal ?? 'SIGTERM';
    this.exitSignal = signal;
    try {
      await this.signalIfRunning(signal);
      if (signal === 'SIGTERM') {
        await waitForExitOrTimeout(this.exitPromise, opts?.graceMs ?? 5000);
        if (!this.finished) {
          this.exitSignal = 'SIGKILL';
          await this.signalIfRunning('SIGKILL');
        }
      }
      await waitForExitOrTimeout(this.exitPromise, STOP_WAIT_MS);
      if (!this.finished) {
        if ((await this.client.inspectExec(this.execId)).running)
          throw new Error(`Docker exec ${this.execId} did not exit after SIGKILL`);
        await this.finishFromInspect();
      }
    } catch (error) {
      this.exitSignal = null;
      throw error;
    }
  }

  private async signalIfRunning(signal: 'SIGTERM' | 'SIGKILL') {
    if (!(await this.client.inspectExec(this.execId)).running) return;
    try {
      await this.runner.signal(this.pid, signal, this.identity.ticks);
    } catch (error) {
      if ((await this.client.inspectExec(this.execId)).running) throw error;
    }
  }

  private async finishFromInspect(): Promise<void> {
    if (this.finished) return;
    try {
      const info = await waitForExecStopped(this.client, this.execId);
      if (this.finished) return;
      this.finished = true;
      this.closeSession();
      this.resolveExit();
      this.context.exited({ exitCode: info.exitCode, signal: this.exitSignal });
    } catch (error) {
      this.fail(error);
    }
  }

  private fail(error: unknown): void {
    if (this.finished) return;
    this.finished = true;
    this.closeSession();
    this.resolveExit();
    this.context.error(error);
  }

  private closeSession(): void {
    try {
      this.session.close();
    } catch {
      // Streams may already be closed.
    }
  }
}

export async function startDockerProcess(
  client: DockerClient,
  containerId: string,
  spec: DockerExecSpec,
  context: ProcessBackendContext,
  runner: DockerShellRunner,
): Promise<DockerProcessBackend> {
  const { id } = await client.createExec({
    ...spec,
    containerId,
    attachStdin: true,
    cmd: runner.identifiedCommand(spec.cmd),
  });
  const session = await client.startExec(id, { tty: spec.tty, stdin: true });
  const identity = await readIdentity(session);
  const backend = new DockerProcessBackend(
    client,
    id,
    session,
    spec.tty,
    context,
    runner,
    identity,
  );
  backend.attach();
  releaseCommand(session, identity, spec.attachStdin);
  return backend;
}
