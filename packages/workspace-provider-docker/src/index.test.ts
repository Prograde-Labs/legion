import type { ProcessManager, WorkspaceProviderModuleContext } from '@legion-collective/core';
import { WorkspaceValidationError } from '@legion-collective/core';
import { createProvider, DockerWorkspaceProvider } from './index.js';

function context(
  overrides: Partial<WorkspaceProviderModuleContext> = {},
): WorkspaceProviderModuleContext {
  return {
    name: 'docker',
    kind: 'docker',
    options: {},
    collectiveRoot: '/tmp/legion',
    processManager: {} as ProcessManager,
    ...overrides,
  };
}

it('constructs a Docker provider with validated options and context wiring', () => {
  const processManager = {} as ProcessManager;
  const provider = createProvider(
    context({
      name: 'docker-custom',
      options: {
        socketPath: '/run/docker.sock',
        allowedMountRoots: ['/srv/workspaces/'],
      },
      processManager,
    }),
  );

  expect(provider).toBeInstanceOf(DockerWorkspaceProvider);
  expect(provider.name).toBe('docker-custom');
  expect(provider.kind).toBe('docker');
  const internals = provider as unknown as {
    options: { socketPath: string; allowedMountRoots: string[] };
    deps: { processManager: ProcessManager };
  };
  expect(internals.options).toEqual({
    socketPath: '/run/docker.sock',
    allowedMountRoots: ['/srv/workspaces'],
  });
  expect(internals.deps.processManager).toBe(processManager);
});

it('rejects invalid Docker provider options with WorkspaceValidationError', () => {
  expect(() => createProvider(context({ options: { socketPath: 'relative.sock' } }))).toThrow(
    WorkspaceValidationError,
  );
  expect(() => createProvider(context({ options: { socketPath: 'relative.sock' } }))).toThrow(
    /socketPath/,
  );
});
