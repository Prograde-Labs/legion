import type { WorkspaceSession } from '@legion-collective/types';
import type { ProcessManager } from '../process/ProcessManager.js';
import { LocalWorkspaceSession } from '../workspace/providers/LocalWorkspaceProvider.js';
import type { ToolContext } from './Tool.js';

/**
 * Resolve the workspace session for a tool call. When the context has no
 * resolver (legacy tests or hosts), fall back to a local session rooted at the
 * legacy `workspaceRoot`.
 */
export async function sessionFor(
  context: ToolContext,
  workspace?: string,
): Promise<WorkspaceSession> {
  if (context.resolveWorkspace) return context.resolveWorkspace(workspace);
  return new LocalWorkspaceSession(
    `legacy:${context.workspaceRoot}`,
    context.workspaceRoot,
    context.processManager as ProcessManager | undefined,
    undefined,
    false,
  );
}
