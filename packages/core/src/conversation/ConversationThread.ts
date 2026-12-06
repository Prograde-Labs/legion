import type {
  ConversationData,
  JSONValue,
  MessageData,
  MiddlewareCheckpoint,
  ToolCallResult,
} from '@legion-collective/types';
import { ConflictError, ConversationNotFoundError } from '../errors/LegionError.js';
import type { ConversationStore } from './ConversationStore.js';
import { appendMessage, getActiveChain, type NewMessageInput } from './conversation-ops.js';
import { getConversationStatus } from './conversation-metadata.js';

export type AppendGuard = <T>(thread: ConversationThread, append: () => Promise<T>) => Promise<T>;

export class ConversationThread {
  constructor(
    public data: ConversationData,
    private store: ConversationStore,
    private appendGuard?: AppendGuard,
    private appendSignal?: AbortSignal,
    private branch?: { head: string; observedHead: string; path: string[] },
  ) {}

  get id(): string {
    return this.data.id;
  }

  get activeChain(): MessageData[] {
    return getActiveChain(
      this.branch ? { ...this.data, activeBranchHead: this.branch.head } : this.data,
    );
  }

  get latest(): MessageData | undefined {
    return this.data.messages[this.branch?.head ?? this.data.activeBranchHead];
  }

  get branchHead(): string | undefined {
    return this.branch?.head;
  }

  get branchPath(): string[] | undefined {
    return this.branch?.path.slice();
  }

  get observedHead(): string {
    return this.branch?.observedHead ?? this.data.activeBranchHead;
  }

  // Read from the selected branch without moving the saved head before a reply exists.
  atBranch(head: string, observedHead = this.data.activeBranchHead): ConversationThread {
    return new ConversationThread(this.data, this.store, this.appendGuard, this.appendSignal, {
      head,
      observedHead,
      path: getActiveChain({ ...this.data, activeBranchHead: head }).map((message) => message.id),
    });
  }

  atApprovalCheckpoint(
    checkpoint: MiddlewareCheckpoint,
    approvalId: string,
  ): ConversationThread | undefined {
    const head = this.data.activeBranchHead;
    if (head !== checkpoint.observedHead) {
      // Background delivery can append this approval's notice without changing
      // the branch being regenerated.
      const notice = this.data.messages[head];
      if (
        checkpoint.branchHead === undefined ||
        notice?.parentId !== checkpoint.observedHead ||
        !notice.internal ||
        !notice.toolResults?.some(
          ({ result }) => result.status === 'pending_approval' && result.approvalId === approvalId,
        )
      ) {
        return undefined;
      }
    }
    if (checkpoint.branchHead === undefined) return this;
    const thread = this.atBranch(checkpoint.branchHead, head);
    const path = thread.branchPath!;
    if (!path.length || (checkpoint.branchPath && !samePath(path, checkpoint.branchPath))) {
      return undefined;
    }
    return thread;
  }

  async append(
    input: NewMessageInput,
    options?: { reactivate?: boolean; signal?: AbortSignal },
  ): Promise<MessageData> {
    const signals = [this.appendSignal, options?.signal].filter(
      (candidate): candidate is AbortSignal => candidate !== undefined,
    );
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const doAppend = async () => {
      if (signal?.aborted) throw new Error('Conversation append aborted before persistence');
      const result = await this.store.mutate(
        this.data.id,
        (conversation) => {
          const current =
            options?.reactivate && getConversationStatus(conversation) === 'archived'
              ? { ...conversation, status: 'active' as const }
              : conversation;
          if (!this.branch) return appendMessage(current, input);
          this.assertBranchCurrent(current);
          const branch = { ...current, activeBranchHead: this.branch.head };
          const next = appendMessage(branch, input);
          // Keep one active child at the fork, as editing and branch switching do.
          for (const sibling of Object.values(current.messages)) {
            if (sibling.parentId === this.branch.head && sibling.status === 'active') {
              next.messages[sibling.id] = {
                ...sibling,
                status: 'superseded',
                supersededBy: next.activeBranchHead,
              };
            }
          }
          return next;
        },
        { signal },
      );
      this.data = result.after;
      if (this.branch) {
        this.branch.head = this.data.activeBranchHead;
        this.branch.observedHead = this.data.activeBranchHead;
        this.branch.path.push(this.data.activeBranchHead);
      }
      return this.data.messages[this.data.activeBranchHead];
    };
    return this.appendGuard ? this.appendGuard(this, doAppend) : doAppend();
  }

  /**
   * Replace the toolResults array on an existing message. Used by AgentRuntime to
   * swap pending_approval results with resolved outcomes after an approval decision.
   */
  async updateToolResults(messageId: string, toolResults: ToolCallResult[]): Promise<void> {
    this.throwIfAborted('tool result update');
    const result = await this.store.mutate(
      this.data.id,
      (conversation) => {
        const message = conversation.messages[messageId];
        if (!message) throw new ConversationNotFoundError(conversation.id, messageId);
        return {
          ...conversation,
          messages: {
            ...conversation.messages,
            [messageId]: { ...message, toolResults },
          },
        };
      },
      { signal: this.appendSignal },
    );
    this.data = result.after;
  }

  async updateMiddlewareState(
    participantId: string,
    instanceId: string,
    value: JSONValue,
  ): Promise<void> {
    this.throwIfAborted('middleware state update');
    const result = await this.store.mutate(
      this.data.id,
      (conversation) => ({
        ...conversation,
        middlewareState: {
          ...conversation.middlewareState,
          [participantId]: {
            ...conversation.middlewareState?.[participantId],
            [instanceId]: structuredClone(value),
          },
        },
      }),
      { signal: this.appendSignal },
    );
    this.data = result.after;
  }

  async reload(): Promise<void> {
    this.throwIfAborted('reload');
    const fresh = await this.store.load(this.data.id);
    if (fresh) {
      this.assertBranchCurrent(fresh);
      this.data = fresh;
    }
  }

  private assertBranchCurrent(conversation: ConversationData): void {
    if (!this.branch) return;
    const { head, observedHead, path } = this.branch;
    const currentPath = getActiveChain({ ...conversation, activeBranchHead: head }).map(
      (message) => message.id,
    );
    if (
      conversation.activeBranchHead !== observedHead ||
      currentPath.length === 0 ||
      !samePath(currentPath, path)
    ) {
      throw new ConflictError('Conversation branch changed during generation');
    }
  }

  private throwIfAborted(operation: string): void {
    if (this.appendSignal?.aborted) throw new Error(`Conversation ${operation} aborted`);
  }
}

function samePath(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}
