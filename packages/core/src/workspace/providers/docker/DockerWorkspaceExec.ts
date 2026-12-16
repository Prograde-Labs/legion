import type {
  ProcessHandle,
  ProcessListFilter,
  SpawnConfig,
  WorkspaceExec,
  WorkspaceExecOpts,
  WorkspaceExecResult,
  WorkspaceOutputChunk,
  WorkspaceSession,
} from '@legion-collective/types';
import type { ProcessManager } from '../../../process/ProcessManager.js';
import type { DockerClient, DockerExecSpec } from './DockerClient.js';
import { resolveContainerPath } from './DockerPaths.js';
import { startDockerProcess } from './DockerProcessBackend.js';
import { formatDockerEnv } from './DockerShellRunner.js';
import type { DockerShellRunner } from './DockerShellRunner.js';
import { DockerWorkspaceFs } from './DockerWorkspaceFs.js';

export class DockerWorkspaceExec implements WorkspaceExec {
  constructor(
    private readonly client: DockerClient,
    private readonly containerId: string,
    private readonly workspacePath: string,
    private readonly execRoot: string,
    private readonly shell: { program: string; args: string[] },
    private readonly baseEnv: Record<string, string>,
    private readonly processManager: ProcessManager,
    private readonly workspaceId: string,
    private readonly runner: DockerShellRunner,
  ) {}

  private async cwd(requested?: string): Promise<string> {
    return resolveContainerPath(this.runner, this.workspacePath, requested ?? this.execRoot ?? '.');
  }

  private mergedEnv(opts?: Record<string, string>): Record<string, string> {
    return { ...this.baseEnv, ...opts };
  }

  private commandLine(command: string, opts?: WorkspaceExecOpts): string[] {
    const args = opts?.args ?? [];
    return opts?.shell
      ? [this.shell.program, ...this.shell.args, [command, ...args].join(' ')]
      : [command, ...args];
  }

  private spawnConfig(command: string, cwd: string, opts?: WorkspaceExecOpts): SpawnConfig {
    return {
      command,
      args: opts?.args ?? [],
      cwd,
      env: opts?.env,
      tty: opts?.tty,
      shell: opts?.shell,
      name: opts?.name,
      cols: opts?.cols,
      rows: opts?.rows,
      workspaceId: this.workspaceId,
    };
  }

  private execSpec(
    cmd: string[],
    cwd: string,
    attachStdin: boolean,
    opts?: WorkspaceExecOpts,
  ): DockerExecSpec {
    return {
      containerId: this.containerId,
      cmd,
      workingDir: cwd,
      env: formatDockerEnv(this.mergedEnv(opts?.env)),
      tty: opts?.tty ?? false,
      attachStdin,
      ...(opts?.tty ? { consoleSize: { cols: opts.cols ?? 80, rows: opts.rows ?? 24 } } : {}),
    };
  }

  async exec(command: string, opts?: WorkspaceExecOpts): Promise<WorkspaceExecResult> {
    const cwd = await this.cwd(opts?.cwd);
    const cmd = this.commandLine(command, opts);
    const config = this.spawnConfig(command, cwd, opts);
    return this.processManager.executeBackend(
      config,
      opts?.participantId ?? 'system',
      (context) =>
        startDockerProcess(
          this.client,
          this.containerId,
          this.execSpec(cmd, cwd, false, opts),
          context,
          this.runner,
        ),
      { timeoutMs: opts?.timeoutMs },
    );
  }

  async start(command: string, opts?: WorkspaceExecOpts): Promise<ProcessHandle> {
    const cwd = await this.cwd(opts?.cwd);
    const cmd = this.commandLine(command, opts);
    const config = this.spawnConfig(command, cwd, opts);
    return this.processManager.startBackend(config, opts?.participantId ?? 'system', (context) =>
      startDockerProcess(
        this.client,
        this.containerId,
        this.execSpec(cmd, cwd, true, opts),
        context,
        this.runner,
      ),
    );
  }

  async readOutput(
    processId: string,
    opts?: { bytes?: number; from?: number },
  ): Promise<WorkspaceOutputChunk> {
    return this.processManager.readOutput(processId, opts);
  }

  async writeInput(processId: string, data: string, eof?: boolean): Promise<void> {
    return this.processManager.writeInput(processId, data, eof);
  }

  async stop(
    processId: string,
    opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number },
  ): Promise<void> {
    return this.processManager.stop(processId, opts);
  }

  async list(filter?: ProcessListFilter): Promise<ProcessHandle[]> {
    return this.processManager.list({ ...filter, workspaceId: this.workspaceId });
  }

  async delete(processId: string): Promise<void> {
    return this.processManager.delete(processId);
  }
}

export class DockerWorkspaceSession implements WorkspaceSession {
  readonly capabilities = { fs: true, exec: true, interactive: true, tty: true };
  readonly fs: DockerWorkspaceFs;
  readonly exec: DockerWorkspaceExec;

  constructor(
    readonly instanceId: string,
    readonly rootPath: string,
    client: DockerClient,
    containerId: string,
    execRoot: string,
    shell: { program: string; args: string[] },
    env: Record<string, string>,
    processManager: ProcessManager,
    runner: DockerShellRunner,
    socketPath: string,
  ) {
    this.fs = new DockerWorkspaceFs(client, containerId, rootPath, runner, socketPath);
    this.exec = new DockerWorkspaceExec(
      client,
      containerId,
      rootPath,
      execRoot,
      shell,
      env,
      processManager,
      instanceId,
      runner,
    );
  }
}
