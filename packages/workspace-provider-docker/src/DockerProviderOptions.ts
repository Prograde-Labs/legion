import { posix } from 'node:path';
import { WorkspaceValidationError } from '@legion-collective/core';
import type { DockerWorkspaceProviderOptions } from './DockerWorkspaceProvider.js';

export function resolveDockerProviderOptions(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): DockerWorkspaceProviderOptions {
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    throw new WorkspaceValidationError('Docker provider options must be an object');
  }
  const options = (raw ?? {}) as Record<string, unknown>;
  let socketPath: string;
  if (options.socketPath !== undefined) {
    if (typeof options.socketPath !== 'string' || !posix.isAbsolute(options.socketPath)) {
      throw new WorkspaceValidationError(
        'Docker provider options.socketPath must be an absolute Unix socket path',
      );
    }
    socketPath = options.socketPath;
  } else if (env.DOCKER_HOST?.startsWith('unix://')) {
    socketPath = env.DOCKER_HOST.slice('unix://'.length);
    if (!posix.isAbsolute(socketPath)) {
      throw new WorkspaceValidationError(
        'DOCKER_HOST unix URL must contain an absolute socket path',
      );
    }
  } else {
    socketPath = '/var/run/docker.sock';
  }
  const allowed = options.allowedMountRoots ?? [];
  if (
    !Array.isArray(allowed) ||
    allowed.some((root) => typeof root !== 'string' || !posix.isAbsolute(root))
  ) {
    throw new WorkspaceValidationError(
      'Docker provider options.allowedMountRoots must be an array of absolute paths',
    );
  }
  return {
    socketPath,
    // resolve normalizes redundant separators and strips trailing slashes (except root).
    allowedMountRoots: allowed.map((root) => posix.resolve(root as string)),
  };
}
