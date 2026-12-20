import type {
  ExternalConfig,
  MessageData,
  MiddlewareActionResult,
  ToolCallResult,
} from '@legion-collective/types';
import type {
  HarnessAdapter,
  HarnessAdapterRegistry,
  HarnessTurnResult,
} from '../external/Harness.js';
import { HarnessTurnError } from '../external/Harness.js';
import type { ExternalSessionStore } from '../external/ExternalSessionStore.js';
import type { ExternalTurn, ExternalTurnRegistry } from '../external/ExternalTurnRegistry.js';
import type { ExternalTokenStore } from '../external/ExternalTokenStore.js';
import {
  buildApprovalContinuationPrompt,
  buildExternalTurnPrompt,
  type ApprovalContinuationEntry,
} from '../external/prompt.js';
import { findPendingToolTurn } from '../conversation/conversation-ops.js';
import {
  snapshotMiddlewareActions,
  type ApprovalDecision,
  type ApprovalRecord,
  type PendingApproval,
} from '../auth/PendingApprovalRegistry.js';
import type { ToolCallGateway } from '../tools/ToolCallGateway.js';
import type { AgentProviderResume, Runtime, RuntimeContext, RuntimeResult } from './Runtime.js';

export interface ExternalAgentRuntimeDeps {
  adapters: HarnessAdapterRegistry;
  sessions: ExternalSessionStore;
  tokens: Pick<ExternalTokenStore, 'getToken'>;
  turns: ExternalTurnRegistry;
  gateway: ToolCallGateway;
  mcpUrl: string;
}

function isAncestor(
  messages: Record<string, MessageData>,
  ancestorId: string,
  descendantId: string,
): boolean {
  let cursor: string | null | undefined = descendantId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === ancestorId) return true;
    if (seen.has(cursor)) return false;
    seen.add(cursor);
    cursor = messages[cursor]?.parentId ?? null;
  }
  return false;
}

function argsObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pendingTurnResults(approvals: PendingApproval[]): ToolCallResult[] {
  return approvals.map((approval) => ({
    id: approval.approvalId,
    name: approval.tool,
    result: { status: 'pending_approval', approvalId: approval.approvalId },
  }));
}

export class ExternalAgentRuntime implements Runtime {
  constructor(
    private readonly participantId: string,
    private readonly deps: ExternalAgentRuntimeDeps,
  ) {}

  async handle(incoming: MessageData, context: RuntimeContext): Promise<RuntimeResult> {
    const participant = context.collective.getOrThrow(this.participantId);
    if (participant.type !== 'external') {
      throw new HarnessTurnError(
        `Participant '${this.participantId}' is not external`,
        'invalid_config',
      );
    }
    const config = participant as ExternalConfig;
    if ((participant.status ?? 'active') !== 'active') {
      throw new HarnessTurnError(
        `Participant '${this.participantId}' is retired`,
        'invalid_config',
      );
    }
    const adapter = this.deps.adapters.require(config.harness.adapter);
    adapter.validateConfig(config.harness);
    let actions: MiddlewareActionResult[];
    try {
      actions = snapshotMiddlewareActions(context.middlewareActions ?? []);
    } catch {
      return { kind: 'middleware_abort', error: 'Invalid middleware action ledger' };
    }
    return await this.deps.turns.withRunLock(
      this.participantId,
      context.conversationId,
      async () => {
        await context.conversation.reload();
        const resolvedPrompt = await this.resolveSystemPrompt(
          incoming,
          context,
          config,
          adapter,
          actions,
        );
        if (resolvedPrompt.kind === 'result') return resolvedPrompt.result;
        actions = resolvedPrompt.actions;
        const pendingTurn = findPendingToolTurn(
          context.conversation.activeChain,
          this.participantId,
        );
        if (pendingTurn) {
          return await this.continueApprovedTurn(
            incoming,
            pendingTurn,
            context,
            config,
            adapter,
            resolvedPrompt.prompt,
            actions,
          );
        }
        return await this.runNormalTurn(
          incoming,
          context,
          config,
          adapter,
          resolvedPrompt.prompt,
          actions,
        );
      },
    );
  }

  async resumeFromMiddleware(
    resume: AgentProviderResume,
    context: RuntimeContext,
  ): Promise<RuntimeResult> {
    const participant = context.collective.getOrThrow(this.participantId);
    if (participant.type !== 'external') {
      return { kind: 'middleware_abort', error: 'Invalid middleware provider resume' };
    }
    const config = participant as ExternalConfig;
    if ((participant.status ?? 'active') !== 'active') {
      return { kind: 'middleware_abort', error: 'Participant is retired' };
    }
    if (
      resume.kind !== 'agent_provider' ||
      resume.participantId !== this.participantId ||
      context.participant.id !== this.participantId ||
      !Number.isInteger(resume.iteration) ||
      resume.iteration < 0 ||
      typeof resume.preparedPrompt !== 'string' ||
      !Number.isInteger(resume.actionCursor) ||
      resume.actionCursor < 0 ||
      !Array.isArray(resume.actions) ||
      resume.actionCursor > resume.actions.length
    ) {
      return { kind: 'middleware_abort', error: 'Invalid middleware provider resume' };
    }
    const incoming = context.conversation.data.messages[resume.incomingMessageId];
    if (!incoming || incoming.recipientId !== this.participantId) {
      return { kind: 'middleware_abort', error: 'Invalid middleware provider resume' };
    }
    let actions: MiddlewareActionResult[];
    try {
      actions = snapshotMiddlewareActions(resume.actions, '$.runtimeResume.actions').slice(
        0,
        resume.actionCursor,
      );
    } catch {
      return { kind: 'middleware_abort', error: 'Invalid middleware action ledger' };
    }
    const adapter = this.deps.adapters.require(config.harness.adapter);
    adapter.validateConfig(config.harness);
    const systemPrompt = resume.preparedPrompt.trim() === '' ? undefined : resume.preparedPrompt;
    return await this.deps.turns.withRunLock(
      this.participantId,
      context.conversationId,
      async () => {
        await context.conversation.reload();
        const pendingTurn = findPendingToolTurn(
          context.conversation.activeChain,
          this.participantId,
        );
        if (pendingTurn) {
          return await this.continueApprovedTurn(
            incoming,
            pendingTurn,
            context,
            config,
            adapter,
            systemPrompt,
            actions,
          );
        }
        return await this.runNormalTurn(incoming, context, config, adapter, systemPrompt, actions);
      },
    );
  }

  private async resolveSystemPrompt(
    incoming: MessageData,
    context: RuntimeContext,
    config: ExternalConfig,
    adapter: HarnessAdapter,
    actions: MiddlewareActionResult[],
  ): Promise<
    | { kind: 'ready'; prompt: string | undefined; actions: MiddlewareActionResult[] }
    | { kind: 'result'; result: RuntimeResult }
  > {
    const configuredPrompt = config.harness.systemPrompt?.trim()
      ? config.harness.systemPrompt
      : undefined;
    if (adapter.supportsSystemPrompt !== true) {
      if (configuredPrompt !== undefined) {
        throw new HarnessTurnError(
          `Harness adapter '${adapter.id}' does not support systemPrompt injection`,
          'invalid_config',
        );
      }
      return { kind: 'ready', prompt: undefined, actions };
    }
    let prompt = configuredPrompt;
    if (context.buildSystemPrompt) {
      const result = await context.buildSystemPrompt({
        basePrompt: config.harness.systemPrompt ?? '',
        iteration: 0,
        incomingMessageId: incoming.id,
        actions,
      });
      if (result.kind === 'pending') {
        return {
          kind: 'result',
          result: this.withActions(
            {
              kind: 'middleware_pending',
              approvalId: result.approvalId,
              checkpointId: result.checkpointId,
            },
            actions,
          ),
        };
      }
      if (result.kind === 'abort') {
        return {
          kind: 'result',
          result: this.withActions({ kind: 'middleware_abort', error: result.error }, actions),
        };
      }
      actions = snapshotMiddlewareActions(result.actions, '$.buildSystemPrompt.actions');
      prompt = result.prompt.trim() === '' ? undefined : result.prompt;
    }
    return { kind: 'ready', prompt, actions };
  }

  private async runNormalTurn(
    incoming: MessageData,
    context: RuntimeContext,
    config: ExternalConfig,
    adapter: HarnessAdapter,
    systemPrompt: string | undefined,
    actions: MiddlewareActionResult[],
  ): Promise<RuntimeResult> {
    const token = await this.deps.tokens.getToken(this.participantId);
    if (!token) {
      throw new HarnessTurnError(
        `External agent '${this.participantId}' has no active token`,
        'token_unavailable',
      );
    }
    await context.conversation.reload();
    const activeChain = context.conversation.activeChain;
    let record = await this.deps.sessions.get(this.participantId, context.conversationId);
    const resumable =
      record !== null &&
      record.adapter === config.harness.adapter &&
      isAncestor(context.conversation.data.messages, record.lastInboundMessageId, incoming.id);
    if (record && !resumable) {
      await this.deps.sessions.delete(this.participantId, context.conversationId);
      record = null;
    }
    const incomingIndex = activeChain.findIndex((message) => message.id === incoming.id);
    const freshHistory = activeChain.slice(
      0,
      incomingIndex >= 0 ? incomingIndex : activeChain.length,
    );
    const history = record
      ? activeChain
          .slice(
            activeChain.findIndex((message) => message.id === record!.lastInboundMessageId) + 1,
          )
          .filter((message) => message.id !== incoming.id)
      : freshHistory;
    const prompt = buildExternalTurnPrompt({
      participantId: this.participantId,
      conversationId: context.conversationId,
      history,
      incoming,
      template: config.harness.promptTemplate,
    });
    const freshPrompt = buildExternalTurnPrompt({
      participantId: this.participantId,
      conversationId: context.conversationId,
      history: freshHistory,
      incoming,
      template: config.harness.promptTemplate,
    });
    return await this.executeAndPersist({
      config,
      adapter,
      token,
      prompt,
      freshPrompt,
      systemPrompt,
      actions,
      sessionId: record?.sessionId,
      lastInboundMessageId: incoming.id,
      incoming,
      context,
    });
  }

  private async continueApprovedTurn(
    incoming: MessageData,
    pendingTurn: MessageData,
    context: RuntimeContext,
    config: ExternalConfig,
    adapter: HarnessAdapter,
    systemPrompt: string | undefined,
    actions: MiddlewareActionResult[],
  ): Promise<RuntimeResult> {
    const branchScoped = pendingTurn.toolResults?.some(({ result }) =>
      result.approvalId
        ? context.pendingApprovalRegistry.getRecord(result.approvalId)?.branchScoped === true
        : false,
    );
    if (branchScoped && !context.conversation.continuesApprovalBranch) {
      return this.withActions(
        {
          kind: 'middleware_abort',
          error: 'Resolve the re-run approval before continuing this branch',
        },
        actions,
      );
    }
    const updatedResults: ToolCallResult[] = [...(pendingTurn.toolResults ?? [])];
    const stillPending: PendingApproval[] = [];
    const planned: Array<{
      index: number;
      toolResult: ToolCallResult;
      approvalId: string;
      record: ApprovalRecord;
      decision: ApprovalDecision;
    }> = [];
    let missingDecision = false;
    for (let index = 0; index < updatedResults.length; index += 1) {
      const toolResult = updatedResults[index];
      if (toolResult.result.status !== 'pending_approval') continue;
      const approvalId = toolResult.result.approvalId;
      if (!approvalId) continue;
      const record = context.pendingApprovalRegistry.getRecord(approvalId);
      const decision = context.pendingApprovalRegistry.getDecision(approvalId);
      if (!record || !decision) {
        missingDecision = true;
        const pending = context.pendingApprovalRegistry.get(approvalId);
        if (pending) stillPending.push(pending);
        continue;
      }
      planned.push({ index, toolResult, approvalId, record, decision });
    }
    if (missingDecision) {
      return this.withActions(
        { kind: 'pending_approval', approvalRequests: stillPending },
        actions,
      );
    }
    const token = await this.deps.tokens.getToken(this.participantId);
    if (!token) {
      throw new HarnessTurnError(
        `External agent '${this.participantId}' has no active token`,
        'token_unavailable',
      );
    }
    const entries: ApprovalContinuationEntry[] = [];
    for (const { index, toolResult, approvalId, record, decision } of planned) {
      const result = await this.deps.gateway.executeApproved(approvalId, context);
      updatedResults[index] = { ...toolResult, result };
      entries.push({
        approvalId,
        tool: record.tool,
        args: record.args,
        approved: decision.approved,
        decidedByParticipantId: decision.decidedByParticipantId,
        ...(decision.message ? { decisionMessage: decision.message } : {}),
        result,
      });
    }
    await context.conversation.updateToolResults(pendingTurn.id, updatedResults);
    await context.conversation.reload();
    const activeChain = context.conversation.activeChain;
    const record = await this.deps.sessions.get(this.participantId, context.conversationId);
    const reusable =
      record !== null &&
      record.adapter === config.harness.adapter &&
      activeChain.some((message) => message.id === record.lastInboundMessageId);
    if (record && !reusable) {
      await this.deps.sessions.delete(this.participantId, context.conversationId);
    }
    const sessionRecord = reusable ? record : null;
    const continuationPrompt = buildApprovalContinuationPrompt({
      participantId: this.participantId,
      conversationId: context.conversationId,
      history: activeChain,
      entries,
      template: config.harness.approvalPromptTemplate,
    });
    return await this.executeAndPersist({
      config,
      adapter,
      token,
      prompt: continuationPrompt,
      freshPrompt: continuationPrompt,
      systemPrompt,
      actions,
      sessionId: sessionRecord?.sessionId,
      lastInboundMessageId: sessionRecord?.lastInboundMessageId ?? incoming.id,
      incoming,
      context,
    });
  }

  private async executeAndPersist(input: {
    config: ExternalConfig;
    adapter: HarnessAdapter;
    token: string;
    prompt: string;
    freshPrompt: string;
    systemPrompt?: string;
    actions: MiddlewareActionResult[];
    sessionId?: string;
    lastInboundMessageId: string;
    incoming: MessageData;
    context: RuntimeContext;
  }): Promise<RuntimeResult> {
    const attempt = await this.runHarnessAttempt(input);
    const { turn, result } = attempt;
    try {
      if (turn.pendingApprovals.length > 0) {
        await this.deps.sessions.save(this.participantId, input.context.conversationId, {
          adapter: input.adapter.id,
          sessionId: result.sessionId,
          lastInboundMessageId: attempt.lastInboundMessageId,
        });
        await input.context.conversation.append({
          senderId: this.participantId,
          recipientId: this.participantId,
          role: 'assistant',
          content: '',
          toolCalls: turn.pendingApprovals.map((approval) => ({
            id: approval.approvalId,
            name: approval.tool,
            arguments: argsObject(approval.args),
          })),
          toolResults: pendingTurnResults(turn.pendingApprovals),
        });
        return this.withActions(
          { kind: 'pending_approval', approvalRequests: turn.pendingApprovals },
          input.actions,
        );
      }
      await this.deps.sessions.save(this.participantId, input.context.conversationId, {
        adapter: input.adapter.id,
        sessionId: result.sessionId,
        lastInboundMessageId: attempt.lastInboundMessageId,
      });
      return this.withActions(
        {
          kind: 'response',
          content: result.text,
          ...(result.usage ? { usage: result.usage } : {}),
        },
        input.actions,
      );
    } finally {
      this.deps.turns.remove(turn.turnId);
    }
  }

  private async runHarnessAttempt(input: {
    config: ExternalConfig;
    adapter: HarnessAdapter;
    token: string;
    prompt: string;
    freshPrompt: string;
    systemPrompt?: string;
    sessionId?: string;
    lastInboundMessageId: string;
    incoming: MessageData;
    context: RuntimeContext;
  }): Promise<{ turn: ExternalTurn; result: HarnessTurnResult; lastInboundMessageId: string }> {
    let sessionId = input.sessionId;
    let prompt = input.prompt;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const turn = this.deps.turns.create({
        participantId: this.participantId,
        conversationId: input.context.conversationId,
        context: input.context,
        controller: new AbortController(),
      });
      const signal = input.context.signal
        ? AbortSignal.any([input.context.signal, turn.controller.signal])
        : turn.controller.signal;
      try {
        const result = await input.adapter.run({
          participant: input.config,
          conversationId: input.context.conversationId,
          ...(sessionId ? { sessionId } : {}),
          prompt,
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
          cwd: input.context.workspaceRoot,
          mcp: {
            url: this.deps.mcpUrl,
            token: input.token,
            conversationId: input.context.conversationId,
            turnId: turn.turnId,
          },
          signal,
        });
        return { turn, result, lastInboundMessageId: input.lastInboundMessageId };
      } catch (error) {
        const pendingIds = turn.pendingApprovals.map((approval) => approval.approvalId);
        if (pendingIds.length > 0) {
          await input.context.pendingApprovalRegistry
            .discardUnpersisted(pendingIds)
            .catch(() => undefined);
        }
        this.deps.turns.remove(turn.turnId);
        if (
          attempt === 0 &&
          sessionId &&
          error instanceof HarnessTurnError &&
          error.failure === 'session_not_found'
        ) {
          await this.deps.sessions.delete(this.participantId, input.context.conversationId);
          sessionId = undefined;
          prompt = input.freshPrompt;
          continue;
        }
        throw error;
      }
    }
    throw new HarnessTurnError('Harness session recovery failed', 'session_not_found');
  }

  private withActions(result: RuntimeResult, actions: MiddlewareActionResult[]): RuntimeResult {
    return actions.length === 0
      ? result
      : { ...result, actions: snapshotMiddlewareActions(actions, '$.runtimeActions') };
  }
}
