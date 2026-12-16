import type { ToolPolicy } from '@legion-collective/types';
import { normalizeToolPolicy } from '@legion-collective/types';
import type { ToolContext } from '../tools/Tool.js';
import type { AuthEngine, AuthResult } from './AuthEngine.js';

const workspaceTools = new Set([
  'file_read',
  'file_write',
  'file_edit',
  'file_list',
  'file_mkdir',
  'file_rename',
  'file_delete',
  'execute_command',
  'start_process',
  'list_processes',
]);

/**
 * Authorize a tool call against the workspace the tool will actually use.
 *
 * `pathPrefix` scopes are evaluated relative to a workspace root. The legacy
 * `context.workspaceRoot` is only the default session's root; a call may select
 * another workspace via `args.workspace` or the participant's `defaultWorkspace`.
 * Resolve that selection first so the scope check and execution agree.
 *
 * Resolver failures fail closed as scope errors: an inaccessible workspace must
 * not silently fall back to the legacy root.
 */
export async function authorizeToolCall(
  context: Pick<ToolContext, 'workspaceRoot' | 'resolveWorkspace'>,
  authEngine: AuthEngine,
  participantId: string,
  tool: string,
  args: unknown,
  participantPolicies?: Record<string, ToolPolicy>,
): Promise<AuthResult & { workspaceId?: string }> {
  let workspaceRoot = context.workspaceRoot;
  let workspaceId: string | undefined;
  const policy = normalizeToolPolicy(participantPolicies?.[tool]);
  if (!policy) return { authorized: false, reason: 'hidden' };
  const requested = (args as { workspace?: unknown } | undefined)?.workspace;
  const pathScoped = Object.values(policy.scope ?? {}).some(
    (scope) => scope.pathPrefix !== undefined,
  );
  // Reading the selection or clearing an override must not open the instance.
  if (
    context.resolveWorkspace &&
    tool !== 'get_current_workspace' &&
    (tool === 'set_workspace'
      ? typeof requested === 'string'
      : typeof requested === 'string' ||
        pathScoped ||
        (policy.policy === 'requires_approval' && workspaceTools.has(tool)))
  ) {
    try {
      const session = await context.resolveWorkspace(
        typeof requested === 'string' ? requested : undefined,
      );
      workspaceRoot = session.rootPath;
      workspaceId = session.instanceId;
    } catch (err) {
      return {
        authorized: false,
        reason: 'scope',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
  const result = authEngine.authorize(participantId, tool, args, participantPolicies, {
    workspaceRoot,
  });
  return result.reason === 'requires_approval' && workspaceId ? { ...result, workspaceId } : result;
}
