import type { DockerClient } from './DockerClient.js';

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
    opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<DockerCommandResult>;
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void>;
}

export function formatDockerEnv(env: Record<string, string>): string[] {
  return Object.entries(env).map(([key, value]) => `${key}=${value}`);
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

  async run(
    script: string,
    opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<DockerCommandResult> {
    const { id } = await this.client.createExec({
      containerId: this.containerId,
      cmd: this.cmd(script),
      workingDir: opts?.cwd,
      env: formatDockerEnv({ ...this.baseEnv, ...opts?.env }),
      tty: false,
      attachStdin: false,
    });
    const session = await this.client.startExec(id, { tty: false, stdin: false });
    const collect = (stream: NodeJS.ReadableStream | undefined): Promise<Buffer> =>
      new Promise((resolve, reject) => {
        if (!stream) return resolve(Buffer.alloc(0));
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer | string) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
      });
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void this.client
          .inspectExec(id)
          .then((info) => (info.pid > 0 ? this.signal(info.pid, 'SIGTERM') : undefined))
          .catch(() => undefined);
        escalation = setTimeout(() => {
          void this.client
            .inspectExec(id)
            .then((info) => (info.pid > 0 ? this.signal(info.pid, 'SIGKILL') : undefined))
            .catch(() => undefined);
        }, 1000);
      }, opts.timeoutMs);
    }
    try {
      const [stdout, stderr, info] = await Promise.all([
        collect(session.stdout),
        collect(session.stderr),
        this.waitForExit(id),
      ]);
      return { exitCode: info.exitCode, stdout, stderr, timedOut, pid: info.pid };
    } finally {
      if (timer) clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      session.close();
    }
  }

  async signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid container process id');
    await this.run(`kill -${signal} ${pid} >/dev/null 2>&1 || true`, { cwd: '/', timeoutMs: 5000 });
  }

  private async waitForExit(execId: string) {
    for (;;) {
      const info = await this.client.inspectExec(execId);
      if (!info.running) return info;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}
