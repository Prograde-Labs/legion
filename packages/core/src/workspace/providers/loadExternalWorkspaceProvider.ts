import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WorkspaceProvider, WorkspaceProviderConfig } from '@legion-collective/types';
import type { EventBus } from '../../events/EventBus.js';
import type { ProcessManager } from '../../process/ProcessManager.js';
import { WorkspaceValidationError } from '../errors.js';
import type {
  WorkspaceProviderFactory,
  WorkspaceProviderModuleContext,
} from './WorkspaceProviderModule.js';

export interface LoadExternalWorkspaceProviderDeps {
  collectiveRoot: string;
  processManager: ProcessManager;
  eventBus?: EventBus;
}

const REQUIRED_CAPABILITIES = [
  'static',
  'create',
  'destroy',
  'start',
  'stop',
  'fs',
  'exec',
  'interactive',
  'tty',
] as const;

function resolveFrom(baseFile: string, spec: string): string | undefined {
  try {
    return createRequire(baseFile).resolve(spec);
  } catch {
    return undefined;
  }
}

function resolveModuleSpec(spec: string, collectiveRoot: string): string {
  if (isAbsolute(spec)) return pathToFileURL(spec).href;
  if (spec.startsWith('.')) return pathToFileURL(resolve(collectiveRoot, spec)).href;

  const fromWorkspace = resolveFrom(join(collectiveRoot, 'package.json'), spec);
  if (fromWorkspace) return pathToFileURL(fromWorkspace).href;

  const fromInstallation = resolveFrom(import.meta.url, spec);
  if (fromInstallation) return pathToFileURL(fromInstallation).href;

  throw new Error(
    `Cannot resolve module '${spec}' from workspace '${collectiveRoot}' or Legion installation`,
  );
}

function assertWorkspaceProvider(
  value: unknown,
  config: WorkspaceProviderConfig,
): asserts value is WorkspaceProvider {
  if (!value || typeof value !== 'object') {
    throw new Error('provider factory did not return an object');
  }
  const provider = value as Partial<WorkspaceProvider>;
  if (provider.name !== config.name) {
    throw new Error(
      `provider name '${String(provider.name)}' does not match configured name '${config.name}'`,
    );
  }
  if (provider.kind !== config.kind) {
    throw new Error(
      `provider kind '${String(provider.kind)}' does not match configured kind '${config.kind}'`,
    );
  }
  if (typeof provider.open !== 'function') {
    throw new Error('provider does not implement open()');
  }
  const capabilities = provider.capabilities as Record<string, unknown> | undefined;
  if (
    !capabilities ||
    typeof capabilities !== 'object' ||
    REQUIRED_CAPABILITIES.some((key) => typeof capabilities[key] !== 'boolean')
  ) {
    throw new Error('provider capabilities are invalid');
  }
}

export async function loadExternalWorkspaceProvider(
  config: WorkspaceProviderConfig,
  deps: LoadExternalWorkspaceProviderDeps,
): Promise<WorkspaceProvider> {
  const moduleSpec = config.module?.trim();
  if (!moduleSpec) {
    throw new WorkspaceValidationError(
      `Workspace provider '${config.name}' (kind '${config.kind}') requires a non-empty module path`,
    );
  }

  try {
    const moduleUrl = resolveModuleSpec(moduleSpec, deps.collectiveRoot);
    const mod = (await import(moduleUrl)) as { createProvider?: unknown };
    if (typeof mod.createProvider !== 'function') {
      throw new Error("module does not export a named 'createProvider' function");
    }
    const context: WorkspaceProviderModuleContext = {
      name: config.name,
      kind: config.kind,
      options: config.options ?? {},
      collectiveRoot: deps.collectiveRoot,
      processManager: deps.processManager,
      eventBus: deps.eventBus,
    };
    const provider = await (mod.createProvider as WorkspaceProviderFactory)(context);
    assertWorkspaceProvider(provider, config);
    return provider;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorkspaceValidationError(
      `Failed to load workspace provider '${config.name}' from module '${moduleSpec}': ${detail}`,
      { cause: error },
    );
  }
}
