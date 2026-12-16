import type { WorkspaceProvider, WorkspaceProviderConfig } from '@legion-collective/types';
import type { EventBus } from '../events/EventBus.js';
import type { ProcessManager } from '../process/ProcessManager.js';
import type { Storage } from '../storage/Storage.js';
import { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { InMemoryWorkspaceProvider } from './providers/InMemoryWorkspaceProvider.js';
import { LocalWorkspaceProvider } from './providers/LocalWorkspaceProvider.js';
import { DockerodeDockerClient } from './providers/docker/DockerodeDockerClient.js';
import { resolveDockerProviderOptions } from './providers/docker/DockerProviderOptions.js';
import { DockerWorkspaceProvider } from './providers/docker/DockerWorkspaceProvider.js';
import { WorkspaceRegistry } from './WorkspaceRegistry.js';

export interface CreateWorkspaceRegistryOptions {
  collectiveRoot: string;
  storage: Storage;
  processManager: ProcessManager;
  providers?: WorkspaceProviderConfig[];
  legacyWorkspaceRoot?: string;
  eventBus?: EventBus;
}

/** Names owned by the construction helper; config entries cannot replace them. */
const RESERVED_PROVIDER_NAMES = new Set(['local', 'memory']);

export async function createWorkspaceRegistry(
  options: CreateWorkspaceRegistryOptions,
): Promise<WorkspaceRegistry> {
  const registry = new WorkspaceRegistry({
    collectiveRoot: options.collectiveRoot,
    definitions: new WorkspaceDefinitionStore(options.collectiveRoot),
    instances: new WorkspaceInstanceStore(options.storage),
    providers: new Map<string, WorkspaceProvider>(),
    legacyWorkspaceRoot: options.legacyWorkspaceRoot,
    eventBus: options.eventBus,
    processManager: options.processManager,
  });

  registry.registerProvider(
    new LocalWorkspaceProvider('local', {
      collectiveRoot: options.collectiveRoot,
      processManager: options.processManager,
    }),
  );

  for (const config of options.providers ?? []) {
    if (config.enabled === false) continue;
    // The built-in local provider owns the collective instance; a config entry
    // reusing a reserved name would silently replace it and break resolution.
    if (RESERVED_PROVIDER_NAMES.has(config.name)) continue;
    if (config.kind === 'local') {
      registry.registerProvider(
        new LocalWorkspaceProvider(config.name, {
          collectiveRoot: options.collectiveRoot,
          processManager: options.processManager,
        }),
      );
    } else if (config.kind === 'memory') {
      registry.registerProvider(new InMemoryWorkspaceProvider(config.name));
    } else if (config.kind === 'docker') {
      let dockerOptions;
      try {
        dockerOptions = resolveDockerProviderOptions(config.options);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Invalid workspace provider '${config.name}' options: ${message}`);
      }
      registry.registerProvider(
        new DockerWorkspaceProvider(config.name, dockerOptions, {
          processManager: options.processManager,
          clientFactory: () => new DockerodeDockerClient(dockerOptions.socketPath),
        }),
      );
    }
  }

  await registry.load();
  return registry;
}
