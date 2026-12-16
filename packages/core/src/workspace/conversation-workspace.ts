import type { WorkspaceSession } from '@legion-collective/types';
import type { ToolContext } from '../tools/Tool.js';

type ConversationWorkspaceContext = Pick<
  ToolContext,
  'conversationId' | 'conversationStore' | 'participant' | 'workspaceRegistry'
>;

export async function conversationWorkspaceId(
  context: ConversationWorkspaceContext,
): Promise<string | undefined> {
  if (!context.conversationId) return undefined;
  const id = context.participant.id;
  const store = context.conversationStore;
  if (store?.loadWorkspaceOverride) return store.loadWorkspaceOverride(context.conversationId, id);
  const conversation = await store?.load(context.conversationId);
  const overrides = conversation?.workspaceByParticipant;
  return overrides && Object.hasOwn(overrides, id) ? overrides[id] : undefined;
}

export function conversationWorkspaceResolver(
  context: ConversationWorkspaceContext,
): NonNullable<ToolContext['resolveWorkspace']> {
  return async (workspace) => {
    const registry = context.workspaceRegistry;
    if (!registry) throw new Error('workspace registry unavailable');
    return registry.resolve(
      context.participant,
      workspace ?? (await conversationWorkspaceId(context)),
    );
  };
}

/** Keep scope checks and execution on the same session for a single tool call. */
export function pinToolWorkspace<
  T extends Pick<ToolContext, 'resolveWorkspace' | 'workspace' | 'workspaceRoot'>,
>(context: T, approvedWorkspaceId?: string): T {
  const resolve = context.resolveWorkspace;
  if (!resolve) return context;
  const sessions = new Map<string | undefined, Promise<WorkspaceSession>>();
  let selected = context.workspace;
  return {
    ...context,
    get workspace() {
      return selected;
    },
    get workspaceRoot() {
      return selected?.rootPath ?? context.workspaceRoot;
    },
    resolveWorkspace(id?: string) {
      id = approvedWorkspaceId ?? id;
      const existing = sessions.get(id);
      if (existing) return existing;
      const session = resolve(id).then((value) => {
        selected = value;
        return value;
      });
      sessions.set(id, session);
      return session;
    },
  };
}
