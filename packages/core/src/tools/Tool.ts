import type {
  DetailLevel,
  JSONSchema,
  ToolResult,
  ParticipantConfig,
  CollectiveConfig,
  WorkspaceRegistryLike,
  WorkspaceSession,
  StreamChunk,
  LLMChunk,
  ConversationOrigin,
  MessageUsage,
  MiddlewareInstanceConfig,
  MiddlewareCheckpoint,
} from '@legion-collective/types';
import type { Collective } from '../collective/Collective.js';
import type { CredentialStore } from '../credentials/CredentialStore.js';
import type { SecretStore } from '../secrets/SecretStore.js';
import type { EventBus } from '../events/EventBus.js';
import type { Storage } from '../storage/Storage.js';
import type { ConversationThread } from '../conversation/ConversationThread.js';
import type { ConversationStore } from '../conversation/ConversationStore.js';
import type { ExternalTurnRegistry } from '../external/ExternalTurnRegistry.js';
import type {
  AutomationCompactionSeed,
  PendingApproval,
  PendingApprovalRegistry,
} from '../auth/PendingApprovalRegistry.js';

export interface MessageRouterResult {
  conversationId: string;
  response?: string;
  status: 'success' | 'error' | 'dispatched' | 'pending_approval' | 'timeout';
  error?: string;
  partial?: boolean;
  storedMessageId?: string;
  approvalId?: string;
  checkpointId?: string;
  pendingParticipantId?: string;
  approvalRequests?: PendingApproval[];
  meta?: { model?: string; usage?: MessageUsage; iterations?: number };
  /** Participant the persisted response is addressed to, when known. */
  responseRecipientId?: string;
  /**
   * True when the router itself delivered a resumed response to its replyTo
   * target, so a connector caller must not post it again.
   */
  replyToDelivered?: boolean;
}

export interface SendOptions {
  senderId: string;
  recipientId: string;
  message: string;
  conversationId?: string;
  replyTo?: string;
  origin?: ConversationOrigin;
  detail?: DetailLevel;
  model?: string;
  /**
   * Per-call deadline for the recipient's response. Enforced by `sendStream`
   * and by synchronous sends to human participants (`type: 'user'`).
   */
  timeoutMs?: number;
  context: ToolContext;
}

/** Minimal port so core tools can route messages without depending on @legion-collective/runtime. */
export interface MessageRouterPort {
  send(opts: {
    senderId: string;
    recipientId: string;
    message: string;
    conversationId?: string;
    replyTo?: string;
    origin?: ConversationOrigin;
    detail?: DetailLevel;
    model?: string;
    context: ToolContext;
  }): Promise<MessageRouterResult>;

  /**
   * Re-trigger a paused participant after approval decisions arrive.
   * Called by `approval_response` after resolving pending approvals.
   */
  resume(
    conversationId: string,
    participantId: string,
    context: ToolContext,
    approvalIds?: readonly string[],
  ): Promise<MessageRouterResult>;

  /** Resume durable middleware approval continuation without replaying runtime input. */
  resumeApproval(approvalId: string, context: ToolContext): Promise<MessageRouterResult>;

  /**
   * Trigger a participant response without appending a new user message.
   * A selected message anchors generation to that prompt or reply's branch.
   */
  generate(
    conversationId: string,
    participantId: string,
    context: ToolContext,
    messageId?: string,
  ): Promise<MessageRouterResult>;

  sendStream(opts: {
    senderId: string;
    recipientId: string;
    message: string;
    conversationId?: string;
    replyTo?: string;
    origin?: ConversationOrigin;
    detail?: DetailLevel;
    model?: string;
    timeoutMs?: number;
    context: ToolContext;
  }): AsyncGenerator<LLMChunk, MessageRouterResult>;
}

export interface MiddlewareConfigurationValidator {
  validate(instances: readonly MiddlewareInstanceConfig[]): Promise<void>;
}

/**
 * Context handed to every tool execution. `participant` is always the principal.
 * Runtime-only collaborators are optional here; @legion-collective/runtime's RuntimeContext
 * satisfies this interface and provides them concretely (spec §4).
 */
export interface ToolContext {
  participant: ParticipantConfig;
  conversationId: string;
  collective: Collective;
  config: CollectiveConfig;
  eventBus: EventBus;
  storage: Storage;
  workspaceRoot: string;
  /**
   * The collective (launch) root. `workspaceRoot` is the participant's
   * effective root; this anchor resolves relative participant roots and the
   * `WorkspaceConfig.workspaceRoot` default. Absent in legacy contexts means
   * `workspaceRoot` itself.
   */
  collectiveRoot?: string;
  /** @deprecated alias for `collectiveRoot`. */
  collectiveWorkspaceRoot?: string;
  /** Resolved default workspace session, when the caller opened one eagerly. */
  workspace?: WorkspaceSession;
  /** Canonical asynchronous workspace resolver for per-call selection. */
  resolveWorkspace?: (id?: string) => Promise<WorkspaceSession>;
  /** Workspace registry for discovery and lifecycle tools. */
  workspaceRegistry?: WorkspaceRegistryLike;
  communicationDepth: number;
  toolRegistry: ToolRegistryLike;
  /** Active environment label, or null when no environment is selected. */
  environment?: string | null;
  /** Base-config allow-list (`config.json`), used to validate write targets. */
  allowedEnvironments?: string[];
  callingParticipantId?: string;
  /** The LLM tool-call id currently being executed, for parent linking in delegation. */
  toolCallId?: string;
  /** Durable parent checkpoint while a middleware-owned tool executes. */
  middlewareCheckpoint?: MiddlewareCheckpoint;
  /** JSON-safe continuation seed consumed atomically when helper middleware requests approval. */
  approvalContinuationSeed?: AutomationCompactionSeed;
  pendingApprovalRegistry?: PendingApprovalRegistry;
  credentialStore?: CredentialStore;
  /** Named participant secrets (encrypted at rest, plaintext-retrievable by the host). */
  secretStore?: SecretStore;
  conversation?: ConversationThread;
  messageRouter?: MessageRouterPort;
  conversationStore?: ConversationStore;
  externalTurns?: ExternalTurnRegistry;
  middlewareValidator?: MiddlewareConfigurationValidator;
  /** AbortSignal set by transport when a streaming call is cancelled. */
  signal?: AbortSignal;
  /** Narrow cancellation capability — only for the cancel_stream tool. */
  cancelStream?: (streamId: string) => boolean;
  // Plans 5 & 7 attach: authEngine, pendingApprovalRegistry, serviceManager.
  [key: string]: unknown;
}

export interface Tool {
  name: string;
  description: string;
  parameters: JSONSchema;
  execute(args: unknown, context: ToolContext): Promise<unknown>;
}

/** A tool that yields chunks instead of returning a single result. */
export interface StreamingTool {
  name: string;
  description: string;
  parameters: JSONSchema;
  stream(args: unknown, context: ToolContext): AsyncGenerator<StreamChunk, ToolResult | void>;
}

/** Either a regular tool or a streaming tool. */
export type AnyTool = Tool | StreamingTool;

/** Type guard — use before accessing `.stream()` or `.execute()`. */
export function isStreamingTool(t: AnyTool): t is StreamingTool {
  return 'stream' in t && typeof (t as StreamingTool).stream === 'function';
}

export interface ToolRegistryLike {
  get(name: string): AnyTool | undefined;
  has(name: string): boolean;
  list(): AnyTool[];
  listAll(): string[];
  execute(name: string, args: unknown, context: ToolContext): Promise<ToolResult>;
  stream(name: string, args: unknown, context: ToolContext): AsyncGenerator<StreamChunk>;
}
