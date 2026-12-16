import {
  WorkspaceCapabilityError,
  WorkspaceConflictError,
  WorkspaceForbiddenError,
  WorkspaceNotFoundError,
  WorkspaceProviderReconcileError,
  WorkspaceProviderUnavailableError,
  WorkspaceValidationError,
} from '@legion-collective/core';
import { mapDockerError } from './DockerErrors.js';

it('preserves workspace errors and maps daemon connection/runtime failures', () => {
  const preserved = [
    new WorkspaceValidationError('bad'),
    new WorkspaceCapabilityError('cap'),
    new WorkspaceConflictError('conflict'),
    new WorkspaceForbiddenError('denied'),
    new WorkspaceNotFoundError('missing'),
    new WorkspaceProviderUnavailableError('down'),
    new WorkspaceProviderReconcileError('error', 'reconcile'),
  ];
  for (const error of preserved) {
    expect(mapDockerError(error, '/sock')).toBe(error);
  }
  const connection = Object.assign(new Error('connect ENOENT /sock'), { code: 'ENOENT' });
  const unavailable = mapDockerError(connection, '/sock');
  expect(unavailable).toBeInstanceOf(WorkspaceProviderUnavailableError);
  expect(unavailable.message).toContain('/sock');
  expect(unavailable.message).toContain('connect ENOENT /sock');
  const runtime = mapDockerError(new Error('pull failed'), '/sock');
  expect(runtime).toBeInstanceOf(WorkspaceCapabilityError);
  expect(runtime.message).toContain('pull failed');
});
