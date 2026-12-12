import type {
  AuthEngine,
  Collective,
  ParticipantConfig,
  WorkspaceRegistryLike,
  WorkspaceSession,
} from '@legion-collective/core';

export interface WorkspaceAuthorizeResult {
  ok: boolean;
  error?: string;
  participant?: ParticipantConfig;
  effectiveRoot?: string;
  workspace?: WorkspaceSession;
}

export interface WorkspaceAuthorizeDeps {
  collective: Collective;
  authEngine: AuthEngine;
  workspaceRegistry: WorkspaceRegistryLike;
}

/**
 * Resolve the workspace selected by `args.workspace` (or the participant's
 * default) and authorize a tool call against that workspace's root.
 *
 * Resolution happens before scope evaluation so `pathPrefix` scopes are
 * checked against the selected workspace, not the participant's legacy root.
 * An inaccessible or unknown workspace surfaces the resolver error rather
 * than an authorization reason; retired participants are rejected first.
 */
export async function authorizeWorkspaceTool(
  deps: WorkspaceAuthorizeDeps,
  participantId: string,
  toolName: string,
  args: unknown,
): Promise<WorkspaceAuthorizeResult> {
  const participant = deps.collective.get(participantId);
  if (!participant) {
    return { ok: false, error: `Participant not found: ${participantId}` };
  }
  if ((participant.status ?? 'active') !== 'active') {
    return { ok: false, error: `Participant '${participantId}' is retired` };
  }

  const requested = (args as { workspace?: string } | undefined)?.workspace;
  let session: WorkspaceSession;
  try {
    session = await deps.workspaceRegistry.resolve(participant, requested);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const result = deps.authEngine.authorize(participantId, toolName, args, participant.tools, {
    workspaceRoot: session.rootPath,
  });
  if (result.authorized) {
    return {
      ok: true,
      participant,
      effectiveRoot: session.rootPath,
      workspace: session,
    };
  }
  const error =
    result.reason === 'scope'
      ? (result.detail ?? `argument scope violation: ${toolName}`)
      : (result.reason ?? 'Not authorized');
  return { ok: false, error };
}
