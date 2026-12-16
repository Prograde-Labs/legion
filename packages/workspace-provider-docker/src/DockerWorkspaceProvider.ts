import { randomBytes } from 'node:crypto';
import type {
  CreateOpts,
  ProviderInstanceRef,
  WorkspaceDefinition,
  WorkspaceInstance,
  WorkspaceProvider,
  WorkspaceProviderCapabilities,
  WorkspaceSession,
} from '@legion-collective/types';
import type { ProcessManager } from '@legion-collective/core';
import { WorkspaceCapabilityError, WorkspaceProviderReconcileError } from '@legion-collective/core';
import type { DockerClient, DockerContainerInfo } from './DockerClient.js';
import { buildDockerCreatePlan } from './DockerCreatePlan.js';
import {
  assertBindAllowed,
  resolveDockerDefinition,
  validateDockerDefinition,
} from './DockerDefinitionConfig.js';
import { mapDockerError } from './DockerErrors.js';
import { resolveWorkspaceRoot, shellQuote } from './DockerPaths.js';
import { parseDockerProviderState } from './DockerProviderState.js';
import type { DockerProviderState } from './DockerProviderState.js';
import { DockerShellRunner } from './DockerShellRunner.js';
import { DockerWorkspaceSession } from './DockerWorkspaceExec.js';

export interface DockerWorkspaceProviderOptions {
  socketPath: string;
  allowedMountRoots: string[];
}

const capabilities: WorkspaceProviderCapabilities = {
  static: false,
  create: true,
  destroy: true,
  start: true,
  stop: true,
  fs: true,
  exec: true,
  processes: true,
  interactive: true,
  tty: true,
};

const REQUIRED_SHELL_UTILITIES = ['mkdir', 'mv', 'rm', 'readlink', 'sleep'];
const PROBE_SUCCESS = 'legion-probe-ok';
const CONTAINER_EXITED_MESSAGE =
  'Container exited before setup/probing; keep the configured command/entrypoint running';

const PROBE_SCRIPT = [
  'missing=""',
  `for utility in ${REQUIRED_SHELL_UTILITIES.join(' ')}; do`,
  '  if ! command -v "$utility" >/dev/null 2>&1; then',
  '    if [ -z "$missing" ]; then missing="$utility"; else missing="$missing $utility"; fi',
  '  fi',
  'done',
  'if [ -n "$missing" ]; then',
  '  printf "missing:%s\\n" "$missing" >&2',
  '  exit 127',
  'fi',
  `printf '${PROBE_SUCCESS}\\n'`,
].join('\n');

function shellLabel(state: DockerProviderState): string {
  return `program '${state.shell.program}' args [${state.shell.args.join(', ')}]`;
}

export class DockerWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'docker';
  readonly capabilities = capabilities;
  private client?: DockerClient;
  private readonly cleanedContainers = new Set<string>();

  constructor(
    readonly name: string,
    private readonly options: DockerWorkspaceProviderOptions,
    private readonly deps: { processManager: ProcessManager; clientFactory: () => DockerClient },
  ) {}

  private getClient(): DockerClient {
    return (this.client ??= this.deps.clientFactory());
  }

  private async withDocker<T>(operation: (client: DockerClient) => Promise<T>): Promise<T> {
    const client = this.getClient();
    try {
      return await operation(client);
    } catch (error) {
      throw mapDockerError(error, this.options.socketPath);
    }
  }

  validateDefinition(definition: WorkspaceDefinition, providerName: string): void {
    validateDockerDefinition(definition, providerName);
  }

  async create(definition: WorkspaceDefinition, _opts: CreateOpts): Promise<ProviderInstanceRef> {
    const resolved = resolveDockerDefinition(definition, this.name);
    for (const mount of resolved.mounts) {
      if (mount.type === 'bind') {
        await assertBindAllowed(mount.source!, this.options.allowedMountRoots);
      }
    }
    const providerKey = randomBytes(12).toString('hex');
    const plan = buildDockerCreatePlan(resolved, {
      providerName: this.name,
      definitionId: definition.id,
      providerKey,
    });
    const createdManaged: string[] = [];
    let containerId: string;
    try {
      await this.ensureImage(resolved.image, resolved.pullPolicy);
      containerId = await this.withDocker(async (client) => {
        for (const volume of plan.volumes) {
          if (volume.kind === 'managed') {
            await client.createVolume(volume.name, {
              'legion.workspace.managed': 'true',
              'legion.workspace.provider': this.name,
              'legion.workspace.instance-key': providerKey,
            });
            createdManaged.push(volume.name);
          } else if (!(await client.inspectVolume(volume.name))) {
            await client.createVolume(volume.name);
          }
        }
        const created = await client.createContainer(plan.container);
        return created.id;
      });
    } catch (error) {
      await this.rollbackManagedVolumes(createdManaged);
      throw mapDockerError(error, this.options.socketPath);
    }
    return {
      state: 'stopped',
      providerState: {
        providerKey,
        containerId,
        containerName: plan.containerName,
        workspacePath: resolved.workspacePath,
        managedVolumes: [...plan.managedVolumes],
        setupComplete: false,
        root: resolved.root,
        shell: { program: resolved.shell.program, args: [...resolved.shell.args] },
        env: { ...resolved.env },
        setup: [...resolved.setup],
        setupTimeoutMs: resolved.setupTimeoutMs,
      },
    };
  }

  private async ensureImage(
    image: string,
    pullPolicy: 'never' | 'missing' | 'always',
  ): Promise<void> {
    await this.withDocker(async (client) => {
      const present = await client.inspectImage(image);
      if (pullPolicy === 'never') {
        if (!present) {
          throw new WorkspaceCapabilityError(
            `Docker image '${image}' is not present and pullPolicy is 'never'`,
          );
        }
        return;
      }
      if (pullPolicy === 'always' || !present) {
        await client.pullImage(image);
      }
    });
  }

  private async rollbackManagedVolumes(names: string[]): Promise<void> {
    if (names.length === 0) return;
    let client: DockerClient;
    try {
      client = this.getClient();
    } catch (error) {
      console.error('docker_workspace_volume_cleanup_failed', { volumes: names, error });
      return;
    }
    for (const name of names) {
      try {
        await client.removeVolume(name);
      } catch (error) {
        console.error('docker_workspace_volume_cleanup_failed', { volume: name, error });
      }
    }
  }

  async start(instance: WorkspaceInstance): Promise<ProviderInstanceRef> {
    const state = parseDockerProviderState(instance.providerState);
    return this.withDocker((client) => this.startWithClient(client, state));
  }

  private async startWithClient(
    client: DockerClient,
    state: DockerProviderState,
  ): Promise<ProviderInstanceRef> {
    const existing = await client.inspectContainer(state.containerId);
    if (!existing) {
      throw new WorkspaceCapabilityError(
        `Container '${state.containerId}' is missing; destroy and recreate the workspace instance`,
      );
    }
    this.assertOwned(existing, state);
    if (existing.running && state.setupComplete) {
      return { providerState: { ...state } };
    }
    if (!existing.running) {
      await client.startContainer(state.containerId);
      const started = await client.inspectContainer(state.containerId);
      if (!started || !started.running) {
        throw new WorkspaceCapabilityError(CONTAINER_EXITED_MESSAGE);
      }
    }
    const runner = new DockerShellRunner(client, state.containerId, state.shell, state.env);
    await this.verifyWorkspaceDirectory(client, state, runner);
    if (state.setupComplete) {
      return { providerState: { ...state } };
    }
    await this.probeShell(client, state, runner);
    for (let index = 0; index < state.setup.length; index += 1) {
      await this.runSetupCommand(client, state, runner, index);
    }
    return { providerState: { ...state, setupComplete: true } };
  }

  private async verifyWorkspaceDirectory(
    client: DockerClient,
    state: DockerProviderState,
    runner: DockerShellRunner,
  ): Promise<void> {
    let result;
    try {
      result = await runner.run(`test -d ${shellQuote(state.workspacePath)}`, { cwd: '/' });
    } catch (error) {
      throw await this.runnerFailure(client, state, error, 'verify workspace directory');
    }
    if (result.exitCode !== 0) {
      throw new WorkspaceCapabilityError(
        `Workspace directory '${state.workspacePath}' does not exist in container '${state.containerId}'`,
      );
    }
  }

  private async runnerFailure(
    client: DockerClient,
    state: DockerProviderState,
    error: unknown,
    action: string,
  ): Promise<Error> {
    const info = await client.inspectContainer(state.containerId);
    if (!info || !info.running) {
      return new WorkspaceCapabilityError(CONTAINER_EXITED_MESSAGE);
    }
    const detail = error instanceof Error ? error.message : String(error);
    return new WorkspaceCapabilityError(
      `Docker workspace shell ${shellLabel(state)} failed to ${action}: ${detail}`,
    );
  }

  private async probeShell(
    client: DockerClient,
    state: DockerProviderState,
    runner: DockerShellRunner,
  ): Promise<void> {
    let result;
    try {
      result = await runner.run(PROBE_SCRIPT, { cwd: '/', timeoutMs: 10_000 });
    } catch (error) {
      const info = await client.inspectContainer(state.containerId);
      if (!info || !info.running) {
        throw new WorkspaceCapabilityError(CONTAINER_EXITED_MESSAGE);
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorkspaceCapabilityError(
        `Docker workspace shell ${shellLabel(state)} probe failed to run: ${detail}`,
      );
    }
    const stdout = result.stdout.toString('utf8').trim();
    const stderr = result.stderr.toString('utf8').trim();
    if (result.exitCode === 0 && stdout.includes(PROBE_SUCCESS)) return;
    const missingMatch = stderr.match(/missing:\s*(.+)/);
    if (missingMatch) {
      throw new WorkspaceCapabilityError(
        `Docker workspace shell ${shellLabel(state)} probe failed: missing required utilities: ${missingMatch[1]!.trim()}`,
      );
    }
    const detail =
      stderr ||
      `exit code ${result.exitCode ?? 'null'}${stdout ? `, stdout: ${stdout}` : ''}`.trim();
    throw new WorkspaceCapabilityError(
      `Docker workspace shell ${shellLabel(state)} probe failed: ${detail}`,
    );
  }

  private async runSetupCommand(
    client: DockerClient,
    state: DockerProviderState,
    runner: DockerShellRunner,
    index: number,
  ): Promise<void> {
    let result;
    try {
      result = await runner.run(state.setup[index]!, {
        cwd: state.workspacePath,
        env: state.env,
        timeoutMs: state.setupTimeoutMs,
      });
    } catch (error) {
      const info = await client.inspectContainer(state.containerId);
      if (!info || !info.running) {
        throw new WorkspaceCapabilityError(CONTAINER_EXITED_MESSAGE);
      }
      await this.stopContainerBestEffort(client, state.containerId);
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorkspaceCapabilityError(
        `Workspace setup command index ${index} failed: ${detail}`,
      );
    }
    if (!result.timedOut && result.exitCode === 0) return;
    await this.stopContainerBestEffort(client, state.containerId);
    const stderr = result.stderr.toString('utf8').trim();
    const status = result.timedOut
      ? `timed out after ${state.setupTimeoutMs}ms`
      : `exited with code ${result.exitCode ?? 'null'}`;
    throw new WorkspaceCapabilityError(
      `Workspace setup command index ${index} ${status}${stderr ? `: ${stderr}` : ''}`,
    );
  }

  private async stopContainerBestEffort(client: DockerClient, containerId: string): Promise<void> {
    try {
      const info = await client.inspectContainer(containerId);
      await this.stopContainerWithInfo(client, containerId, info);
    } catch {
      // Best effort after a setup failure; the original error is reported.
    }
  }

  private async stopContainerWithInfo(
    client: DockerClient,
    containerId: string,
    info: DockerContainerInfo | null,
  ): Promise<void> {
    const opts: { timeoutSeconds?: number; signal?: string } = {};
    if (info?.stopTimeout !== undefined) opts.timeoutSeconds = info.stopTimeout;
    if (info?.stopSignal !== undefined) opts.signal = info.stopSignal;
    await client.stopContainer(containerId, opts);
  }

  async stop(instance: WorkspaceInstance): Promise<void> {
    const state = parseDockerProviderState(instance.providerState);
    await this.withDocker(async (client) => {
      const info = await client.inspectContainer(state.containerId);
      if (!info) {
        throw new WorkspaceCapabilityError(
          `Container '${state.containerId}' is missing; destroy and recreate the workspace instance`,
        );
      }
      this.assertOwned(info, state);
      if (!info.running) return;
      await this.stopContainerWithInfo(client, state.containerId, info);
    });
  }

  async destroy(instance: WorkspaceInstance): Promise<void> {
    const state = parseDockerProviderState(instance.providerState);
    await this.withDocker(async (client) => {
      const failures: unknown[] = [];
      try {
        await client.removeContainer(state.containerId, { force: true });
      } catch (error) {
        failures.push(error);
      }
      for (const volume of state.managedVolumes) {
        try {
          await client.removeVolume(volume);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
    });
  }

  async open(instance: WorkspaceInstance): Promise<WorkspaceSession> {
    let state: DockerProviderState;
    try {
      state = parseDockerProviderState(instance.providerState);
    } catch (error) {
      throw new WorkspaceProviderReconcileError(
        'error',
        error instanceof Error ? error.message : String(error),
      );
    }
    return this.withDocker((client) => this.openWithClient(client, instance, state));
  }

  private async openWithClient(
    client: DockerClient,
    instance: WorkspaceInstance,
    state: DockerProviderState,
  ): Promise<WorkspaceSession> {
    const info = await client.inspectContainer(state.containerId);
    if (!info) {
      throw new WorkspaceProviderReconcileError(
        'stopped',
        `Container '${state.containerId}' is missing`,
      );
    }
    if (!this.ownsContainer(info, state)) {
      throw new WorkspaceProviderReconcileError('error', this.ownershipMessage(state));
    }
    if (!info.running || info.status !== 'running') {
      if (info.status === 'created' || info.status === 'exited' || info.status === 'stopped') {
        throw new WorkspaceProviderReconcileError('stopped', '');
      }
      throw new WorkspaceProviderReconcileError(
        'error',
        `Container '${state.containerId}' is in unsupported state '${info.status}'`,
      );
    }
    const runner = new DockerShellRunner(client, state.containerId, state.shell, state.env);
    const root = await resolveWorkspaceRoot(runner, state.workspacePath);
    await this.cleanupAbandoned(instance.id, state.containerId, runner);
    return new DockerWorkspaceSession(
      instance.id,
      root,
      client,
      state.containerId,
      state.root,
      state.shell,
      state.env,
      this.deps.processManager,
      runner,
      this.options.socketPath,
    );
  }

  private ownsContainer(info: DockerContainerInfo, state: DockerProviderState): boolean {
    return (
      info.labels?.['legion.workspace.instance-key'] === state.providerKey &&
      info.labels?.['legion.workspace.provider'] === this.name
    );
  }

  private ownershipMessage(state: DockerProviderState): string {
    return `Container '${state.containerId}' is not owned by workspace provider '${this.name}' (labels do not match instance key '${state.providerKey}')`;
  }

  private assertOwned(info: DockerContainerInfo, state: DockerProviderState): void {
    if (!this.ownsContainer(info, state)) {
      throw new WorkspaceCapabilityError(`${this.ownershipMessage(state)}; refusing to adopt it`);
    }
  }

  private async cleanupAbandoned(
    workspaceId: string,
    containerId: string,
    runner: DockerShellRunner,
  ): Promise<void> {
    if (this.cleanedContainers.has(containerId)) return;
    try {
      const handles = await this.deps.processManager.list({
        workspaceId,
        status: 'abandoned',
        limit: 1000,
      });
      for (const handle of handles) {
        // Legacy handles stored daemon PIDs. Never signal without both the
        // original Docker exec and its in-container start time.
        const identity = /^docker:([a-f0-9]+):(\d{1,20})$/.exec(handle.backendIdentity ?? '');
        if (identity && handle.pid > 1) {
          try {
            await runner.terminateExec(
              identity[1]!,
              { pid: handle.pid, ticks: identity[2]! },
              true,
            );
          } catch {
            // Best-effort cleanup of abandoned container processes.
          }
        }
      }
    } catch {
      // Listing abandoned processes is best effort; mark the container cleaned anyway.
    } finally {
      this.cleanedContainers.add(containerId);
    }
  }
}
