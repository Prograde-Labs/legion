import type { ParticipantConfig, StreamChunk, ToolResult } from '@legion-collective/types';
import type { AuthEngine } from '../auth/AuthEngine.js';
import { authorizeToolCall } from '../auth/authorize-tool.js';
import { pinToolWorkspace } from '../workspace/conversation-workspace.js';
import { createId } from '../util/ids.js';
import type { AnyTool, ToolContext, ToolRegistryLike } from './Tool.js';
import { isStreamingTool } from './Tool.js';

export interface ToolCallGatewayDeps {
  authEngine: AuthEngine;
  toolRegistry: ToolRegistryLike;
}

export interface ToolCallOptions {
  toolCallId?: string;
  signal?: AbortSignal;
  emitEvents?: boolean;
  onProgress?: (chunk: StreamChunk) => void;
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  return AbortSignal.any(present);
}

export class ToolCallGateway {
  constructor(private readonly deps: ToolCallGatewayDeps) {}

  visibleTools(participant: ParticipantConfig): AnyTool[] {
    return this.deps.toolRegistry
      .list()
      .filter((tool) => participant.tools[tool.name] !== undefined);
  }

  async call(
    toolName: string,
    args: unknown,
    context: ToolContext,
    options: ToolCallOptions = {},
  ): Promise<ToolResult> {
    const participant = context.participant;
    if ((participant.status ?? 'active') !== 'active') {
      return { status: 'error', error: `Participant '${participant.id}' is retired` };
    }
    const approvals = context.pendingApprovalRegistry;
    if (!approvals) return { status: 'error', error: 'pendingApprovalRegistry unavailable' };
    const callId = options.toolCallId ?? createId('tool-call');
    const signal = combineSignals(context.signal, options.signal);
    const callContext = pinToolWorkspace({
      ...context,
      toolCallId: callId,
      ...(signal === undefined ? {} : { signal }),
    });
    const auth = await authorizeToolCall(
      callContext,
      this.deps.authEngine,
      participant.id,
      toolName,
      args,
      participant.tools,
    );
    if (auth.reason === 'hidden') {
      return { status: 'error', error: `Tool '${toolName}' not available` };
    }
    if (auth.reason === 'scope') {
      return {
        status: 'error',
        error: auth.detail ?? `argument scope violation: ${toolName}`,
      };
    }
    if (auth.reason === 'requires_approval') {
      const { approvalId } = await approvals.create({
        conversationId: context.conversationId,
        requesterId: participant.id,
        tool: toolName,
        args,
        ...(auth.workspaceId ? { workspaceId: auth.workspaceId } : {}),
        ...(context.conversation?.branchHead === undefined ? {} : { branchScoped: true as const }),
      });
      if (options.emitEvents !== false) {
        context.eventBus.emit('tool:call', {
          conversationId: context.conversationId,
          participantId: participant.id,
          tool: toolName,
          callId,
        });
        context.eventBus.emit('tool:result', {
          conversationId: context.conversationId,
          participantId: participant.id,
          tool: toolName,
          callId,
          status: 'pending_approval',
        });
        context.eventBus.emit('approval:requested', {
          conversationId: context.conversationId,
          participantId: participant.id,
          tool: toolName,
          approvalId,
        });
      }
      return { status: 'pending_approval', approvalId };
    }
    return this.executeAuthorized(toolName, args, callContext, options.onProgress);
  }

  async executeApproved(approvalId: string, context: ToolContext): Promise<ToolResult> {
    const participant = context.participant;
    const liveParticipant = context.collective.get(participant.id) ?? participant;
    if (
      (participant.status ?? 'active') !== 'active' ||
      (liveParticipant.status ?? 'active') !== 'active'
    ) {
      return { status: 'error', error: `Participant '${participant.id}' is retired` };
    }
    const approvals = context.pendingApprovalRegistry;
    if (!approvals) return { status: 'error', error: 'pendingApprovalRegistry unavailable' };
    const record = approvals.getRecord(approvalId);
    if (!record) return { status: 'error', error: `Unknown approval request: ${approvalId}` };
    if (record.requesterId !== participant.id) {
      return { status: 'error', error: `Approval ${approvalId} belongs to another participant` };
    }
    if (record.conversationId !== context.conversationId) {
      return { status: 'error', error: `Approval ${approvalId} belongs to another conversation` };
    }
    const decision = approvals.getDecision(approvalId);
    if (!decision) return { status: 'pending_approval', approvalId };
    if (!decision.approved) {
      context.eventBus.emit('approval:resolved', {
        conversationId: record.conversationId,
        approvalId,
        approved: false,
        decidedByParticipantId: decision.decidedByParticipantId,
      });
      return { status: 'rejected', message: decision.message ?? 'Request rejected' };
    }
    const callContext = pinToolWorkspace(
      { ...context, toolCallId: context.toolCallId ?? approvalId },
      record.workspaceId,
    );
    const auth = await authorizeToolCall(
      callContext,
      this.deps.authEngine,
      participant.id,
      record.tool,
      record.args,
      participant.tools,
    );
    if (auth.reason === 'scope') {
      return {
        status: 'error',
        error: auth.detail ?? `argument scope violation: ${record.tool}`,
      };
    }
    if (auth.reason === 'hidden') {
      return { status: 'error', error: `Tool '${record.tool}' not available` };
    }
    const result = await this.executeAuthorized(record.tool, record.args, callContext);
    context.eventBus.emit('approval:resolved', {
      conversationId: record.conversationId,
      approvalId,
      approved: true,
      decidedByParticipantId: decision.decidedByParticipantId,
    });
    return result;
  }

  private async executeAuthorized(
    toolName: string,
    args: unknown,
    callContext: ToolContext,
    onProgress?: (chunk: StreamChunk) => void,
  ): Promise<ToolResult> {
    const tool = this.deps.toolRegistry.get(toolName);
    if (!tool) return { status: 'error', error: `Tool not found: ${toolName}` };
    if (isStreamingTool(tool) && onProgress) {
      let final: ToolResult | undefined;
      for await (const chunk of this.deps.toolRegistry.stream(toolName, args, callContext)) {
        if (chunk.type === 'stream:done') final = chunk.result;
        else if (chunk.type === 'stream:error') return { status: 'error', error: chunk.error };
        else onProgress(chunk);
      }
      return final ?? { status: 'error', error: 'Stream ended without terminal chunk' };
    }
    return this.deps.toolRegistry.execute(toolName, args, callContext);
  }
}
