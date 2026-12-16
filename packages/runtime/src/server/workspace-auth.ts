import type {
  AuthEngine,
  Collective,
  ConversationStore,
  ParticipantConfig,
  WorkspaceRegistryLike,
  WorkspaceSession,
} from '@legion-collective/core';
import {
  authorizeToolCall,
  conversationWorkspaceResolver,
  pinToolWorkspace,
} from '@legion-collective/core';

export interface WorkspaceAuthorizeResult {
  ok: boolean;
  error?: string;
  participant?: ParticipantConfig;
  effectiveRoot?: string;
  workspace?: WorkspaceSession;
  resolveWorkspace?: (id?: string) => Promise<WorkspaceSession>;
}

export interface WorkspaceAuthorizeDeps {
  collective: Collective;
  authEngine: AuthEngine;
  workspaceRegistry: WorkspaceRegistryLike;
  conversationStore?: ConversationStore;
  workspaceRoot?: (participant: ParticipantConfig) => string;
}

/**
 * Authorize a connector call and keep any workspace opened during scope
 * evaluation pinned for execution.
 */
export async function authorizeWorkspaceTool(
  deps: WorkspaceAuthorizeDeps,
  participantId: string,
  toolName: string,
  args: unknown,
  conversationId = '',
): Promise<WorkspaceAuthorizeResult> {
  const participant = deps.collective.get(participantId);
  if (!participant) {
    return { ok: false, error: `Participant not found: ${participantId}` };
  }
  if ((participant.status ?? 'active') !== 'active') {
    return { ok: false, error: `Participant '${participantId}' is retired` };
  }

  const workspaceRoot = deps.workspaceRoot?.(participant) ?? process.cwd();
  const resolve = conversationWorkspaceResolver({ ...deps, participant, conversationId });
  let workspace: WorkspaceSession | undefined;
  const context = pinToolWorkspace({
    workspaceRoot,
    async resolveWorkspace(id?: string) {
      workspace = await resolve(id);
      return workspace;
    },
  });
  const result = await authorizeToolCall(
    context,
    deps.authEngine,
    participantId,
    toolName,
    args,
    participant.tools,
  );
  if (result.authorized) {
    return {
      ok: true,
      participant,
      effectiveRoot: workspace?.rootPath ?? workspaceRoot,
      workspace,
      resolveWorkspace: context.resolveWorkspace,
    };
  }
  const error =
    result.reason === 'scope'
      ? (result.detail ?? `argument scope violation: ${toolName}`)
      : (result.reason ?? 'Not authorized');
  return { ok: false, error };
}
