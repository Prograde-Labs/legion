import { WorkspaceCapabilityError } from '@legion-collective/core';

export interface DockerProviderState {
  providerKey: string;
  containerId: string;
  containerName: string;
  workspacePath: string;
  managedVolumes: string[];
  setupComplete: boolean;
  root: string;
  shell: { program: string; args: string[] };
  env: Record<string, string>;
  setup: string[];
  setupTimeoutMs: number;
}

function invalid(field: string): never {
  throw new WorkspaceCapabilityError(`Invalid Docker provider state: ${field}`);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value) invalid(field);
  return value;
}

function requiredStrings(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) invalid(field);
  return [...value] as string[];
}

export function parseDockerProviderState(
  raw: Record<string, unknown> | undefined,
): DockerProviderState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('object');
  const source = raw as Record<string, unknown>;
  const shell = source.shell;
  if (!shell || typeof shell !== 'object' || Array.isArray(shell)) invalid('shell');
  const env = source.env;
  if (
    !env ||
    typeof env !== 'object' ||
    Array.isArray(env) ||
    Object.values(env).some((value) => typeof value !== 'string')
  ) {
    invalid('env');
  }
  if (
    typeof source.setupTimeoutMs !== 'number' ||
    !Number.isInteger(source.setupTimeoutMs) ||
    source.setupTimeoutMs <= 0
  ) {
    invalid('setupTimeoutMs');
  }
  const shellRecord = shell as Record<string, unknown>;
  if (typeof shellRecord.program !== 'string' || !shellRecord.program) invalid('shell.program');
  const args = requiredStrings(shellRecord.args, 'shell.args');
  return {
    providerKey: requiredString(source.providerKey, 'providerKey'),
    containerId: requiredString(source.containerId, 'containerId'),
    containerName: requiredString(source.containerName, 'containerName'),
    workspacePath: requiredString(source.workspacePath, 'workspacePath'),
    managedVolumes: requiredStrings(source.managedVolumes, 'managedVolumes'),
    setupComplete:
      typeof source.setupComplete === 'boolean' ? source.setupComplete : invalid('setupComplete'),
    root: typeof source.root === 'string' ? source.root : invalid('root'),
    shell: { program: shellRecord.program, args },
    env: env as Record<string, string>,
    setup: requiredStrings(source.setup, 'setup'),
    setupTimeoutMs: source.setupTimeoutMs,
  };
}
