import type { PendingApproval } from '../auth/PendingApprovalRegistry.js';
import type { ToolContext } from '../tools/Tool.js';
import { withKeyedLock } from '../storage/keyed-lock.js';
import { createId } from '../util/ids.js';

export interface ExternalTurn {
  turnId: string;
  participantId: string;
  conversationId: string;
  context: ToolContext;
  paused: boolean;
  pendingApprovals: PendingApproval[];
  controller: AbortController;
}

export type ExternalTurnRemoveListener = (turn: ExternalTurn) => void;

export class ExternalTurnRegistry {
  private readonly turns = new Map<string, ExternalTurn>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly idleWaiters = new Set<() => void>();
  private readonly removeListeners = new Set<ExternalTurnRemoveListener>();
  private closed = false;

  create(input: Omit<ExternalTurn, 'turnId' | 'paused' | 'pendingApprovals'>): ExternalTurn {
    if (this.closed) throw new Error('External turn registry is closed');
    const turn: ExternalTurn = {
      ...input,
      turnId: createId('ext-turn'),
      paused: false,
      pendingApprovals: [],
    };
    this.turns.set(turn.turnId, turn);
    return turn;
  }

  get(turnId: string): ExternalTurn | undefined {
    return this.turns.get(turnId);
  }

  onRemove(listener: ExternalTurnRemoveListener): () => void {
    this.removeListeners.add(listener);
    return () => {
      this.removeListeners.delete(listener);
    };
  }

  findByParticipantConversation(
    participantId: string,
    conversationId: string,
  ): ExternalTurn | undefined {
    for (const turn of this.turns.values()) {
      if (turn.participantId === participantId && turn.conversationId === conversationId)
        return turn;
    }
    return undefined;
  }

  markPending(turnId: string, approval: PendingApproval): void {
    const turn = this.turns.get(turnId);
    if (!turn) return;
    turn.paused = true;
    if (!turn.pendingApprovals.some((entry) => entry.approvalId === approval.approvalId)) {
      turn.pendingApprovals.push(approval);
    }
  }

  withRunLock<T>(
    participantId: string,
    conversationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return withKeyedLock(this.locks, `${participantId}:${conversationId}`, operation);
  }

  abortParticipant(participantId: string): void {
    for (const turn of this.turns.values()) {
      if (turn.participantId === participantId) turn.controller.abort();
    }
  }

  abortAll(): void {
    for (const turn of this.turns.values()) turn.controller.abort();
  }

  close(): void {
    this.closed = true;
    this.abortAll();
  }

  remove(turnId: string): void {
    const turn = this.turns.get(turnId);
    if (!turn) return;
    this.turns.delete(turnId);
    for (const listener of [...this.removeListeners]) {
      try {
        listener(turn);
      } catch {
        // Removal listeners must not block turn cleanup.
      }
    }
    if (this.turns.size === 0) {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.turns.size === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.add(resolve));
  }
}
