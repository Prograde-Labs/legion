import type { WorkspaceProvider } from '@legion-collective/types';
import type { EventBus } from '../../events/EventBus.js';
import type { ProcessManager } from '../../process/ProcessManager.js';

export interface WorkspaceProviderModuleContext {
  readonly name: string;
  readonly kind: string;
  readonly options: Record<string, unknown>;
  readonly collectiveRoot: string;
  readonly processManager: ProcessManager;
  readonly eventBus?: EventBus;
}

export type WorkspaceProviderFactory = (
  context: WorkspaceProviderModuleContext,
) => WorkspaceProvider | Promise<WorkspaceProvider>;
