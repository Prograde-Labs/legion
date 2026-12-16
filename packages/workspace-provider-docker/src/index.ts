import type { WorkspaceProviderModuleContext } from '@legion-collective/core';
import { DockerodeDockerClient } from './DockerodeDockerClient.js';
import { resolveDockerProviderOptions } from './DockerProviderOptions.js';
import { DockerWorkspaceProvider } from './DockerWorkspaceProvider.js';

export { DockerodeDockerClient } from './DockerodeDockerClient.js';
export { resolveDockerProviderOptions } from './DockerProviderOptions.js';
export { DockerWorkspaceProvider } from './DockerWorkspaceProvider.js';
export type { DockerWorkspaceProviderOptions } from './DockerWorkspaceProvider.js';

export function createProvider(context: WorkspaceProviderModuleContext): DockerWorkspaceProvider {
  const options = resolveDockerProviderOptions(context.options);
  return new DockerWorkspaceProvider(context.name, options, {
    processManager: context.processManager,
    clientFactory: () => new DockerodeDockerClient(options.socketPath),
  });
}
