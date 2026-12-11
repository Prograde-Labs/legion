import type { ToolPolicy } from '@legion-collective/types';
import type { ToolContext } from '../tools/Tool.js';
import type { AuthEngine, AuthResult } from './AuthEngine.js';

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
): Promise<AuthResult> {
  let workspaceRoot = context.workspaceRoot;
  if (context.resolveWorkspace) {
    const requested = (args as { workspace?: unknown } | undefined)?.workspace;
    try {
      const session = await context.resolveWorkspace(
        typeof requested === 'string' ? requested : undefined,
      );
      workspaceRoot = session.rootPath;
    } catch (err) {
      return {
        authorized: false,
        reason: 'scope',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return authEngine.authorize(participantId, tool, args, participantPolicies, { workspaceRoot });
}
