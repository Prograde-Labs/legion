import type {
  AuthEngine,
  Collective,
  CollectiveConfig,
  ConversationStore,
  CredentialStore,
  EventBus,
  ExternalTurnRegistry,
  MessageRouterPort,
  MiddlewareConfigurationValidator,
  ParticipantConfig,
  PendingApprovalRegistry,
  SecretStore,
  Storage,
  ToolContext,
  ToolRegistryLike,
  WorkspaceRegistryLike,
  WorkspaceSession,
} from '@legion-collective/core';
import {
  ConversationThread,
  conversationWorkspaceResolver,
  createConversationId,
  resolveParticipantWorkspaceRoot,
} from '@legion-collective/core';

export interface RuntimeToolContextFactoryDeps {
  router: MessageRouterPort;
  toolRegistry: ToolRegistryLike;
  authEngine: AuthEngine;
  collective: Collective;
  store: ConversationStore;
  pendingApprovalRegistry: PendingApprovalRegistry;
  eventBus: EventBus;
  storage: Storage;
  config: CollectiveConfig;
  workspaceRoot: string;
  workspaceRegistry: WorkspaceRegistryLike;
  serviceManager?: unknown;
  processManager?: unknown;
  middlewareValidator?: MiddlewareConfigurationValidator;
  secrets?: SecretStore;
  credentials?: CredentialStore;
  environment: string | null;
  allowedEnvironments?: string[];
  externalTurns?: ExternalTurnRegistry;
}

export interface RuntimeToolContextFactory {
  resolveRoot(participant: ParticipantConfig): string;
  openConversation(conversationId?: string): Promise<ConversationThread | null>;
  build(
    participant: ParticipantConfig,
    effectiveRoot: string,
    conversationId: string,
    conversation?: ConversationThread,
    workspace?: WorkspaceSession,
  ): ToolContext;
}

export function createRuntimeToolContextFactory(
  deps: RuntimeToolContextFactoryDeps,
): RuntimeToolContextFactory {
  const {
    router,
    toolRegistry,
    authEngine,
    collective,
    store,
    pendingApprovalRegistry,
    eventBus,
    storage,
    config,
    workspaceRoot,
    workspaceRegistry,
    serviceManager,
    processManager,
    middlewareValidator,
    secrets,
    credentials,
    environment,
    allowedEnvironments,
    externalTurns,
  } = deps;

  return {
    resolveRoot(participant) {
      return resolveParticipantWorkspaceRoot(participant, config, workspaceRoot);
    },
    async openConversation(conversationId) {
      const empty = { schemaVersion: '2.0' as const, activeBranchHead: '', messages: {} };
      if (conversationId === undefined) {
        return new ConversationThread(await store.create(empty), store);
      }
      if (conversationId === '') {
        const now = new Date().toISOString();
        return new ConversationThread(
          { ...empty, id: createConversationId(), createdAt: now, updatedAt: now },
          store,
        );
      }
      const existing = await store.load(conversationId);
      return existing ? new ConversationThread(existing, store) : null;
    },
    build(participant, effectiveRoot, conversationId, conversation, workspace) {
      return {
        participant,
        conversationId,
        conversation,
        collective,
        communicationDepth: 0,
        toolRegistry,
        config,
        eventBus,
        storage,
        workspaceRoot: workspace?.rootPath ?? effectiveRoot,
        collectiveRoot: workspaceRoot,
        collectiveWorkspaceRoot: workspaceRoot,
        workspaceRegistry,
        workspace,
        resolveWorkspace: conversationWorkspaceResolver({
          workspaceRegistry,
          participant,
          conversationId,
          conversationStore: store,
        }),
        authEngine,
        pendingApprovalRegistry,
        messageRouter: router,
        serviceManager,
        conversationStore: store,
        processManager,
        middlewareValidator,
        secretStore: secrets,
        credentialStore: credentials,
        environment,
        allowedEnvironments,
        externalTurns,
      };
    },
  };
}
