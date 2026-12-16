export class WorkspaceNotFoundError extends Error {
  readonly code = 'workspace_not_found';
  constructor(id: string) {
    super(`Workspace not found: ${id}`);
    this.name = 'WorkspaceNotFoundError';
  }
}

export class WorkspaceCapabilityError extends Error {
  readonly code = 'workspace_capability';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceCapabilityError';
  }
}

export class WorkspaceForbiddenError extends Error {
  readonly code = 'workspace_forbidden';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceForbiddenError';
  }
}

export class WorkspaceValidationError extends Error {
  readonly code = 'workspace_validation';
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkspaceValidationError';
  }
}

export class WorkspaceConflictError extends Error {
  readonly code = 'conflict';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceConflictError';
  }
}

export class WorkspaceProviderUnavailableError extends Error {
  readonly code = 'workspace_provider_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceProviderUnavailableError';
  }
}

export class WorkspaceProviderReconcileError extends Error {
  readonly code = 'workspace_provider_state';
  constructor(
    readonly state: 'stopped' | 'error',
    message = '',
  ) {
    super(message);
    this.name = 'WorkspaceProviderReconcileError';
  }
}
