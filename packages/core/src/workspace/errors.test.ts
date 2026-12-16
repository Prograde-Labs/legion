import { WorkspaceValidationError } from './errors.js';

it('preserves cause on WorkspaceValidationError', () => {
  const cause = new Error('underlying');
  const error = new WorkspaceValidationError('outer', { cause });

  expect(error).toBeInstanceOf(WorkspaceValidationError);
  expect(error.message).toBe('outer');
  expect(error.cause).toBe(cause);
});
