import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  mergeEnvironmentConfig,
  resolveEnvironment,
  validateEnvironmentAllowList,
  validateEnvironmentConfig,
} from '@legion-collective/core';
import type {
  EnvironmentConfig,
  LocalConfig,
  RoutingConfig,
  SystemConfig,
  WorkspaceConfig,
} from '@legion-collective/types';

export interface LoadedConfig {
  system: SystemConfig;
  local: LocalConfig;
  config: WorkspaceConfig;
  legionRoot: string;
  environment: string | null;
  allowedEnvironments?: string[];
  routing: RoutingConfig;
}

export async function loadMergedConfig(
  workspaceRoot: string,
  requestedEnvironment?: string | null,
): Promise<LoadedConfig> {
  const system = await loadSystemConfig();
  const workspace = await loadWorkspaceConfig(workspaceRoot);
  const allowedEnvironments = validateEnvironmentAllowList(workspace.environments);
  const environment = resolveEnvironment(
    requestedEnvironment === undefined ? process.env.LEGION_ENV : requestedEnvironment,
    allowedEnvironments,
  );
  const local = await loadLocalConfig(workspaceRoot);
  const { routing: localRouting, ...localWorkspaceConfig } = local;
  const envConfig = environment
    ? await loadEnvironmentConfig(workspaceRoot, environment)
    : undefined;
  const baseWithEnv = envConfig ? mergeEnvironmentConfig(workspace, envConfig) : workspace;

  return {
    system,
    local,
    config: deepMerge(baseWithEnv, localWorkspaceConfig) as WorkspaceConfig,
    legionRoot: join(workspaceRoot, '.legion'),
    environment,
    allowedEnvironments,
    routing: deepMerge(envConfig?.routing ?? {}, localRouting ?? {}) as RoutingConfig,
  };
}

export async function loadSystemConfig(): Promise<SystemConfig> {
  const configPath = join(homedir(), '.config', 'legion', 'config.json');
  return readConfig<SystemConfig>(configPath, {});
}

export async function loadWorkspaceConfig(workspaceRoot: string): Promise<WorkspaceConfig> {
  const configPath = join(workspaceRoot, '.legion', 'config.json');
  return readConfig<WorkspaceConfig>(configPath, { version: '2' });
}

export async function loadLocalConfig(workspaceRoot: string): Promise<LocalConfig> {
  const configPath = join(workspaceRoot, '.legion', 'config.local.json');
  return readConfig<LocalConfig>(configPath, {});
}

export async function loadEnvironmentConfig(
  workspaceRoot: string,
  environment: string,
): Promise<EnvironmentConfig | undefined> {
  const configPath = join(workspaceRoot, '.legion', `config.${environment}.json`);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf-8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(
      `Failed to read environment config ${configPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  try {
    return validateEnvironmentConfig(JSON.parse(raw), configPath);
  } catch (cause) {
    throw new Error(
      `Invalid environment config ${configPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

export async function loadEffectiveWorkspaceConfig(
  workspaceRoot: string,
  environment: string | null,
): Promise<{ config: WorkspaceConfig; routing: RoutingConfig }> {
  const base = await loadWorkspaceConfig(workspaceRoot);
  const local = await loadLocalConfig(workspaceRoot);
  const { routing: localRouting, ...localWorkspaceConfig } = local;
  const envConfig = environment
    ? await loadEnvironmentConfig(workspaceRoot, environment)
    : undefined;
  const baseWithEnv = envConfig ? mergeEnvironmentConfig(base, envConfig) : base;
  return {
    config: deepMerge(baseWithEnv, localWorkspaceConfig) as WorkspaceConfig,
    routing: deepMerge(envConfig?.routing ?? {}, localRouting ?? {}) as RoutingConfig,
  };
}

async function readConfig<T>(configPath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(configPath, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) throw new Error('expected a JSON object');
    return parsed as T;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw new Error(`Cannot load config ${configPath}: ${cause}`, { cause });
  }
}

export async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
}

export function deepMerge<T extends object>(base: T, override: object): T {
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMerge(existing, value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

export async function ensureGitignored(legionRoot: string, filename: string): Promise<void> {
  await mkdir(legionRoot, { recursive: true });
  const gitignorePath = join(legionRoot, '.gitignore');
  let existing = '';
  try {
    existing = await readFile(gitignorePath, 'utf-8');
  } catch {
    // Missing or unreadable .gitignore gets appended to with the required entry.
  }

  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(filename)) return;

  const prefix = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  await writeFile(gitignorePath, `${prefix}${filename}\n`, 'utf-8');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
