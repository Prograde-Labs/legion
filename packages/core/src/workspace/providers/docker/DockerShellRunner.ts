import type { DockerClient, DockerExecInfo, DockerExecSession } from './DockerClient.js';

export interface DockerCommandResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  pid: number;
}

export interface DockerCommandRunner {
  run(
    script: string,
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      stdin?: Buffer | string;
    },
  ): Promise<DockerCommandResult>;
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void>;
}

export class DockerShellSignalError extends Error {
  readonly processMissing: boolean;

  constructor(
    readonly pid: number,
    readonly signal: 'SIGTERM' | 'SIGKILL',
    readonly detail: string,
  ) {
    super(`Failed to send ${signal} to process ${pid}: ${detail}`);
    this.name = 'DockerShellSignalError';
    this.processMissing = /\bno such process\b/i.test(detail);
  }
}

export function formatDockerEnv(env: Record<string, string>): string[] {
  return Object.entries(env).map(([key, value]) => `${key}=${value}`);
}

const EXIT_POLL_INTERVAL_MS = 50;
const TERMINATION_GRACE_MS = 1000;
const KILL_GRACE_MS = 1000;
const SIGNAL_TIMEOUT_MS = 5000;

type ExecOptions = {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: Buffer | string;
};
type TimeoutMode = 'escalate' | 'reject';

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Exec wait aborted'));
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Exec wait aborted'));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function collect(stream: NodeJS.ReadableStream | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!stream) {
      resolve(Buffer.alloc(0));
      return;
    }
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    stream.on('data', (chunk: Buffer | string) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
    );
    stream.on('end', () => finish(() => resolve(Buffer.concat(chunks))));
    stream.on('close', () => finish(() => resolve(Buffer.concat(chunks))));
    stream.on('error', (error) => finish(() => reject(error)));
  });
}

export class DockerShellRunner implements DockerCommandRunner {
  constructor(
    private readonly client: DockerClient,
    private readonly containerId: string,
    private readonly shell: { program: string; args: string[] },
    private readonly baseEnv: Record<string, string> = {},
  ) {}

  private cmd(script: string): string[] {
    return [this.shell.program, ...this.shell.args, script];
  }

  async run(script: string, opts?: ExecOptions): Promise<DockerCommandResult> {
    return this.execute(script, opts, 'escalate');
  }

  async signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid container process id');
    const result = await this.execute(
      `kill -s ${signal.replace(/^SIG/, '')} ${pid}`,
      { cwd: '/', timeoutMs: SIGNAL_TIMEOUT_MS },
      'reject',
    );
    if (result.exitCode !== 0) {
      const stderr = result.stderr.toString('utf8').trim();
      const detail = stderr || `exit code ${result.exitCode ?? 'null'}`;
      throw new DockerShellSignalError(pid, signal, detail);
    }
  }

  private async execute(
    script: string,
    opts: ExecOptions | undefined,
    timeoutMode: TimeoutMode,
  ): Promise<DockerCommandResult> {
    const stdin = opts?.stdin;
    const withStdin = stdin !== undefined;
    const { id } = await this.client.createExec({
      containerId: this.containerId,
      cmd: this.cmd(script),
      workingDir: opts?.cwd,
      env: formatDockerEnv({ ...this.baseEnv, ...opts?.env }),
      tty: false,
      attachStdin: withStdin,
    });
    const session = await this.client.startExec(id, { tty: false, stdin: withStdin });
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const resultPromise = this.collectResult(id, session, abort.signal);
      const stdinPromise = withStdin
        ? this.writeStdin(session, Buffer.isBuffer(stdin) ? stdin : Buffer.from(stdin))
        : Promise.resolve();
      stdinPromise.catch(() => undefined);
      const operationPromise = Promise.all([resultPromise, stdinPromise]).then(
        ([result]) => result,
      );
      const timeoutMs = opts?.timeoutMs;
      if (timeoutMs === undefined || timeoutMs <= 0) {
        return await operationPromise;
      }
      const outcome = await Promise.race([
        operationPromise.then((result) => ({ kind: 'result' as const, result })),
        new Promise<{ kind: 'timeout' }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
        }),
      ]);
      if (outcome.kind === 'result') return outcome.result;
      if (timeoutMode === 'reject') {
        throw new Error(`Command timed out after ${timeoutMs}ms`);
      }
      const termination = this.terminateExec(id);
      const [result] = await Promise.all([resultPromise, termination]);
      return { ...result, timedOut: true };
    } finally {
      if (timer) clearTimeout(timer);
      abort.abort();
      session.close();
    }
  }

  private writeStdin(session: DockerExecSession, data: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const onError = (error: Error) => fail(error);
      const cleanup = () => session.stdin.off('error', onError);
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const done = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      session.stdin.once('error', onError);
      try {
        if (data.length > 0) {
          session.stdin.write(data, (error?: Error | null) => {
            if (error) {
              fail(error);
              return;
            }
            session.stdin.end(done);
          });
        } else {
          session.stdin.end(done);
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private collectResult(
    execId: string,
    session: DockerExecSession,
    abortSignal: AbortSignal,
  ): Promise<DockerCommandResult> {
    return Promise.all([
      collect(session.stdout),
      collect(session.stderr),
      this.waitForExit(execId, abortSignal),
    ]).then(([stdout, stderr, info]) => ({
      exitCode: info.exitCode,
      stdout,
      stderr,
      timedOut: false,
      pid: info.pid,
    }));
  }

  private async terminateExec(execId: string): Promise<void> {
    const initial = await this.client.inspectExec(execId);
    if (!initial.running) return;
    if (!Number.isInteger(initial.pid) || initial.pid <= 0) {
      throw new Error('Timed out command is running without a valid process id');
    }
    try {
      await this.signal(initial.pid, 'SIGTERM');
    } catch (error) {
      if (error instanceof DockerShellSignalError && error.processMissing) return;
      const current = await this.client.inspectExec(execId);
      if (current.running) throw error;
      return;
    }
    const exitedAfterTerm = await this.waitForExitWithin(execId, TERMINATION_GRACE_MS);
    if (exitedAfterTerm) return;
    const current = await this.client.inspectExec(execId);
    if (!current.running) return;
    if (!Number.isInteger(current.pid) || current.pid <= 0) {
      throw new Error('Timed out command is running without a valid process id');
    }
    try {
      await this.signal(current.pid, 'SIGKILL');
    } catch (error) {
      if (error instanceof DockerShellSignalError && error.processMissing) return;
      const latest = await this.client.inspectExec(execId);
      if (latest.running) throw error;
      return;
    }
    const exitedAfterKill = await this.waitForExitWithin(execId, KILL_GRACE_MS);
    if (!exitedAfterKill) {
      throw new Error(`Timed out command process ${current.pid} did not exit after SIGKILL`);
    }
  }

  private async waitForExit(execId: string, abortSignal: AbortSignal): Promise<DockerExecInfo> {
    for (;;) {
      const info = await this.client.inspectExec(execId);
      if (!info.running) return info;
      if (abortSignal.aborted) throw new Error('Exec wait aborted');
      await delay(EXIT_POLL_INTERVAL_MS, abortSignal);
    }
  }

  private async waitForExitWithin(
    execId: string,
    timeoutMs: number,
  ): Promise<DockerExecInfo | null> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });
    try {
      return await Promise.race([this.waitForExit(execId, controller.signal), deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  }
}
