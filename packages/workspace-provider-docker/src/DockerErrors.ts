import {
  WorkspaceCapabilityError,
  WorkspaceConflictError,
  WorkspaceForbiddenError,
  WorkspaceNotFoundError,
  WorkspaceProviderReconcileError,
  WorkspaceProviderUnavailableError,
  WorkspaceValidationError,
} from '@legion-collective/core';

const UNAVAILABLE_CODES = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'EACCES',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTSOCK',
]);

export function mapDockerError(error: unknown, socketPath: string): Error {
  if (
    error instanceof WorkspaceValidationError ||
    error instanceof WorkspaceCapabilityError ||
    error instanceof WorkspaceConflictError ||
    error instanceof WorkspaceForbiddenError ||
    error instanceof WorkspaceNotFoundError ||
    error instanceof WorkspaceProviderUnavailableError ||
    error instanceof WorkspaceProviderReconcileError
  ) {
    return error;
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && UNAVAILABLE_CODES.has(code)) {
    return new WorkspaceProviderUnavailableError(
      `Docker daemon unavailable at ${socketPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return new WorkspaceCapabilityError(`Docker error: ${message}`);
}
