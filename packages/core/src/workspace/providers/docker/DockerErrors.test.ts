import {
  WorkspaceCapabilityError,
  WorkspaceProviderUnavailableError,
  WorkspaceValidationError,
} from '../../errors.js';
import { mapDockerError } from './DockerErrors.js';

it('preserves workspace errors and maps daemon connection/runtime failures', () => {
  const validation = new WorkspaceValidationError('bad');
  expect(mapDockerError(validation, '/sock')).toBe(validation);
  const connection = Object.assign(new Error('connect ENOENT /sock'), { code: 'ENOENT' });
  expect(mapDockerError(connection, '/sock')).toBeInstanceOf(WorkspaceProviderUnavailableError);
  expect(mapDockerError(new Error('pull failed'), '/sock')).toBeInstanceOf(
    WorkspaceCapabilityError,
  );
});
