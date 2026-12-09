import type { ServiceConfig, ToolResult, WorkspaceConfig } from '@legion-collective/types';
import type { AuthEngine } from '../auth/AuthEngine.js';
import type { Collective } from '../collective/Collective.js';
import { resolveParticipantWorkspaceRoot } from '../collective/workspace-root.js';
import type { ConversationStore } from '../conversation/ConversationStore.js';
import type { EventBus } from '../events/EventBus.js';
import type { PendingApprovalRegistry } from '../auth/PendingApprovalRegistry.js';
import type { Storage } from '../storage/Storage.js';
import type {
  MessageRouterPort,
  MiddlewareConfigurationValidator,
  ToolContext,
  ToolRegistryLike,
} from '../tools/Tool.js';
import type { ServiceManager } from './ServiceManager.js';
import type { CommunicateResult, ServiceContext } from './LegionService.js';

export interface ServiceContextDeps {
  participant: ServiceConfig;
  /** The active conversationId for this context instance. */
  conversationId: string;
  store: ConversationStore;
  collective: Collective;
  toolRegistry: ToolRegistryLike;
  workspaceConfig: WorkspaceConfig;
  eventBus: EventBus;
  /** Storage scoped to `.legion/services/<id>/` — exposed as `ServiceContext.storage`. */
  scopedStorage: Storage;
  /** Process-level raw storage — placed in `ToolContext.storage` for tool execution. */
  rawStorage: Storage;
  /** The collective (launch) root; tool roots resolve from participant config. */
  workspaceRoot: string;
  authEngine: AuthEngine;
  pendingApprovalRegistry: PendingApprovalRegistry;
  middlewareConfigurationValidator: MiddlewareConfigurationValidator;
  messageRouter: MessageRouterPort;
  stopped: AbortSignal;
  serviceManager: ServiceManager | undefined;
  environment?: string | null;
}

/**
 * Concrete implementation of `ServiceContext` (spec §5).
 *
 * Created fresh per-call by `ServiceManager`'s `makeContext` closure:
 *   - Startup context: `conversationId` = the service's startup conversation
 *   - Per-message context: `conversationId` = the incoming message's conversationId
 *
 * `callTool` builds a minimal `ToolContext` from deps and calls `AuthEngine.authorize`
 * before delegating to `ToolRegistry.execute`. The `ToolContext` index signature
 * (`[key: string]: unknown`) carries `authEngine`, `pendingApprovalRegistry`, and
 * `serviceManager` through to any tools that need them.
 */
export class ServiceContextImpl implements ServiceContext {
  constructor(private readonly deps: ServiceContextDeps) {}

  get participantId(): string {
    return this.deps.participant.id;
  }

  get stopped(): AbortSignal {
    return this.deps.stopped;
  }

  get storage(): Storage {
    return this.deps.scopedStorage;
  }

  get eventBus(): EventBus {
    return this.deps.eventBus;
  }

  get environment(): string | null {
    return this.deps.environment ?? null;
  }

  async communicate(
    to: string,
    message: string,
    opts?: { conversationId?: string; replyTo?: string },
  ): Promise<CommunicateResult> {
    const result = await this.deps.messageRouter.send({
      senderId: this.deps.participant.id,
      recipientId: to,
      message,
      // Deliberately not defaulting to `deps.conversationId`: a service dispatched
      // synchronously is inside a router call that already holds that conversation's
      // lock, so re-entering it would deadlock. Omitting the id makes the router
      // create a new child conversation (see LegionService.communicate contract).
      conversationId: opts?.conversationId,
      replyTo: opts?.replyTo,
      context: this.buildToolContext(),
    });
    return {
      conversationId: result.conversationId,
      response: result.response,
      status:
        result.status === 'dispatched'
          ? 'dispatched'
          : result.status === 'error' || result.status === 'timeout'
            ? 'error'
            : 'success',
      error: result.status === 'timeout' ? 'deadline exceeded' : result.error,
    };
  }

  private effectiveWorkspaceRoot(): string {
    return resolveParticipantWorkspaceRoot(
      this.deps.participant,
      this.deps.workspaceConfig,
      this.deps.workspaceRoot,
    );
  }

  async callTool(toolName: string, args: unknown): Promise<ToolResult> {
    const { participant, authEngine } = this.deps;

    const authResult = authEngine.authorize(participant.id, toolName, args, participant.tools, {
      workspaceRoot: this.effectiveWorkspaceRoot(),
    });
    if (!authResult.authorized) {
      const reason =
        authResult.reason === 'scope'
          ? (authResult.detail ?? `argument scope violation: ${toolName}`)
          : authResult.reason === 'requires_approval'
            ? 'requires_approval — no authority chain in service context'
            : authResult.reason === 'hidden'
              ? 'tool not available to this participant'
              : (authResult.reason ?? 'not authorized');
      return { status: 'error', error: reason };
    }

    return this.deps.toolRegistry.execute(toolName, args, this.buildToolContext());
  }

  sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const tid = setTimeout(resolve, ms);
      this.deps.stopped.addEventListener('abort', () => {
        clearTimeout(tid);
        resolve();
      });
    });
  }

  /**
   * Builds a minimal `ToolContext` for use in `communicate` and `callTool`.
   * The index signature on `ToolContext` (`[key: string]: unknown`) allows carrying
   * `authEngine`, `pendingApprovalRegistry`, and `serviceManager` through to tools.
   */
  private buildToolContext(): ToolContext {
    const {
      participant,
      conversationId,
      collective,
      workspaceConfig,
      eventBus,
      rawStorage,
      authEngine,
      pendingApprovalRegistry,
      middlewareConfigurationValidator,
      messageRouter,
      serviceManager,
      toolRegistry,
    } = this.deps;

    return {
      participant,
      conversationId,
      collective,
      config: workspaceConfig,
      eventBus,
      storage: rawStorage,
      workspaceRoot: this.effectiveWorkspaceRoot(),
      collectiveWorkspaceRoot: this.deps.workspaceRoot,
      environment: this.deps.environment ?? null,
      communicationDepth: 0,
      toolRegistry,
      messageRouter,
      authEngine,
      pendingApprovalRegistry,
      middlewareValidator: middlewareConfigurationValidator,
      serviceManager,
    };
  }
}
