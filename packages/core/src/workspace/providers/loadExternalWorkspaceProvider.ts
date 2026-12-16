import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

function isPackageSelfReference(base: string, packageName: string): boolean {
  let dir = dirname(isAbsolute(base) ? base : fileURLToPath(base));
  while (basename(dir) !== 'node_modules') {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, ''));
      return pkg.name === packageName && pkg.exports != null;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

// Return the lookup error only for an absent package. Broken packages must fail immediately.
function resolvePackage(base: string, spec: string): string | Error {
  const { resolve } = createRequire(base);
  try {
    return pathToFileURL(resolve(spec)).href;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'MODULE_NOT_FOUND')) {
      throw error;
    }
    // Node also reports MODULE_NOT_FOUND for missing main, exports and subpath targets.
    const packageName = spec.split('/', spec.startsWith('@') ? 2 : 1).join('/');
    if (isPackageSelfReference(base, packageName)) throw error;
    if (resolve.paths(spec)?.some((dir) => existsSync(join(dir, packageName)))) throw error;
    return error;
  }
}

function resolveModuleSpec(spec: string, collectiveRoot: string): string | Error {
  if (isAbsolute(spec)) return pathToFileURL(spec).href;
  if (spec.startsWith('.')) return pathToFileURL(resolve(collectiveRoot, spec)).href;

  const workspace = resolvePackage(resolve(collectiveRoot, 'package.json'), spec);
  if (typeof workspace === 'string') return workspace;
  const installation = resolvePackage(import.meta.url, spec);
  return typeof installation === 'string' ? installation : workspace;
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
    Array.isArray(capabilities) ||
    ('processes' in capabilities && typeof capabilities.processes !== 'boolean') ||
    REQUIRED_CAPABILITIES.some((key) => typeof capabilities[key] !== 'boolean')
  ) {
    throw new Error('provider capabilities are invalid');
  }
  for (const method of ['create', 'destroy', 'start', 'stop'] as const) {
    if (capabilities[method] && typeof provider[method] !== 'function')
      throw new Error(`provider does not implement ${method}()`);
  }
}

export async function loadExternalWorkspaceProvider(
  config: WorkspaceProviderConfig,
  deps: LoadExternalWorkspaceProviderDeps,
): Promise<WorkspaceProvider> {
  const moduleSpec = typeof config.module === 'string' ? config.module.trim() : '';
  if (!moduleSpec) {
    throw new WorkspaceValidationError(
      `Workspace provider '${config.name}' (kind '${config.kind}') requires a non-empty module path`,
    );
  }

  let resolutionDetail = '';
  try {
    const moduleUrl = resolveModuleSpec(moduleSpec, deps.collectiveRoot);
    if (moduleUrl instanceof Error) {
      resolutionDetail = `Cannot resolve module '${moduleSpec}' from workspace '${deps.collectiveRoot}' or Legion installation: `;
      throw moduleUrl;
    }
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
      `Failed to load workspace provider '${config.name}' from module '${moduleSpec}': ${resolutionDetail}${detail}`,
      { cause: error },
    );
  }
}
