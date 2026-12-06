import type { JSONSchema, ToolResult } from '@legion-collective/types';
import type { MessageRouterResult, Tool, ToolContext } from './Tool.js';
import type { PendingApprovalRegistry, ApprovalDecision } from '../auth/PendingApprovalRegistry.js';
import type { AuthEngine } from '../auth/AuthEngine.js';
import type { ApprovalLog } from '../auth/ApprovalLog.js';

interface ApprovalDecisionInput {
  approvalId: string;
  decision: 'approve' | 'reject';
  message?: string;
}

export const approvalResponseTool: Tool = {
  name: 'approval_response',
  description:
    'Respond to one or more pending tool-approval requests. ' +
    'Provide a decision (approve or reject) for each, with an optional explanatory message. ' +
    'Requires authority to approve on behalf of the requesting participant.',
  parameters: {
    type: 'object',
    properties: {
      decisions: {
        type: 'array',
        description: 'List of approval decisions to record.',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            approvalId: { type: 'string', description: 'ID from the pending_approval tool result' },
            decision: { type: 'string', enum: ['approve', 'reject'] },
            message: {
              type: 'string',
              description: 'Optional explanation, especially useful for rejections',
            },
          },
          required: ['approvalId', 'decision'],
        },
      },
    },
    required: ['decisions'],
  } as JSONSchema,

  async execute(args, context: ToolContext): Promise<ToolResult> {
    const { decisions } = args as { decisions: ApprovalDecisionInput[] };

    const authEngine = context.authEngine as AuthEngine | undefined;
    const pendingRegistry = context.pendingApprovalRegistry as PendingApprovalRegistry | undefined;
    const approvalLog = context.approvalLog as ApprovalLog | undefined;
    const messageRouter = context.messageRouter;

    if (!authEngine || !pendingRegistry) {
      return {
        status: 'error',
        error: 'approval_response requires authEngine and pendingApprovalRegistry in context',
      };
    }

    const results: Array<{ approvalId: string; outcome: string }> = [];
    const toResume = new Map<
      string,
      { conversationId: string; requesterId: string; approvalIds: string[]; branchScoped: boolean }
    >();
    const seen = new Set<string>();
    // Items the connector may still need to post: resumed replies the router
    // could not deliver, and successor approval cards raised by the resumed
    // turn. Replies the router delivered are omitted below.
    const resumed: Array<{
      conversationId: string;
      response?: string;
      approvalRequests?: MessageRouterResult['approvalRequests'];
    }> = [];
    const recordResume = (result: MessageRouterResult): void => {
      if (
        result.status === 'success' &&
        result.response !== undefined &&
        result.response.trim() !== ''
      ) {
        // The router delivers a resumed reply to its replyTo target itself.
        // Returning it here would make the connector post it a second time,
        // whichever participant approved the request. Connectors only need
        // the reply as a fallback when router delivery did not happen.
        if (result.replyToDelivered !== true) {
          resumed.push({ conversationId: result.conversationId, response: result.response });
        }
      } else if (result.status === 'pending_approval' && result.approvalRequests?.length) {
        resumed.push({
          conversationId: result.conversationId,
          approvalRequests: result.approvalRequests,
        });
      }
    };

    for (const { approvalId, decision, message: rawMessage } of decisions) {
      // Treat an empty reason the same as no reason so that callers which
      // send `message: ''` (e.g. the web UI) are idempotent with callers that
      // omit the field entirely.
      const message = rawMessage === '' ? undefined : rawMessage;
      if (seen.has(approvalId)) {
        results.push({ approvalId, outcome: 'duplicate' });
        continue;
      }
      seen.add(approvalId);
      let record = pendingRegistry.getRecord(approvalId);
      if (!record) {
        results.push({ approvalId, outcome: 'not_found' });
        continue;
      }
      if (record.lifecycle === 'acknowledged') {
        results.push({ approvalId, outcome: 'already_acknowledged' });
        continue;
      }

      const canApprove = authEngine.hasAuthority(
        context.participant.approvalAuthority,
        record.requesterId,
        record.tool,
        record.args,
      );
      if (!canApprove) {
        results.push({ approvalId, outcome: 'unauthorized' });
        continue;
      }

      const approvalDecision: ApprovalDecision = {
        approved: decision === 'approve',
        decidedByParticipantId: context.participant.id,
        ...(message === undefined ? {} : { message }),
        decidedAt: new Date().toISOString(),
      };

      if (record.decision === undefined) {
        await pendingRegistry.resolve(approvalId, approvalDecision);
        approvalLog?.record({
          requestId: approvalId,
          conversationId: record.conversationId,
          requesterId: record.requesterId,
          tool: record.tool,
          args: record.args,
          approved: approvalDecision.approved,
          decidedByParticipantId: context.participant.id,
          decidedAt: approvalDecision.decidedAt,
        });
        context.eventBus.emit('approval:resolved', {
          conversationId: record.conversationId,
          approvalId,
          approved: approvalDecision.approved,
          decidedByParticipantId: context.participant.id,
        });
        record = pendingRegistry.getRecord(approvalId)!;
      } else if (
        record.decision.approved !== (decision === 'approve') ||
        record.decision.message !== message
      ) {
        results.push({ approvalId, outcome: 'conflict' });
        continue;
      }

      if (record.continuation) {
        if (!messageRouter) {
          results.push({ approvalId, outcome: 'resume_pending' });
          continue;
        }
        try {
          recordResume(await messageRouter.resumeApproval(approvalId, context));
        } catch {
          // Durable continuation stays retryable; approval response stays idempotent.
        }
        results.push({
          approvalId,
          outcome:
            pendingRegistry.getRecord(approvalId)?.lifecycle === 'acknowledged'
              ? 'acknowledged'
              : 'resume_pending',
        });
        continue;
      }

      if (!messageRouter) {
        results.push({ approvalId, outcome: 'resume_deferred' });
        continue;
      }
      results.push({ approvalId, outcome: decision });
      const conversation = record.branchScoped
        ? await context.conversationStore?.load(record.conversationId)
        : undefined;
      const turn =
        conversation &&
        Object.values(conversation.messages).find(
          (message) =>
            message.senderId === record.requesterId &&
            message.toolResults?.some(({ result }) => result.approvalId === approvalId),
        );
      const key = JSON.stringify([
        record.conversationId,
        record.requesterId,
        record.branchScoped ? (turn?.id ?? approvalId) : null,
      ]);
      if ((await pendingRegistry.claimGenericResume(approvalId)) === 'claimed') {
        const pending = toResume.get(key);
        if (pending) {
          pending.approvalIds.push(approvalId);
        } else {
          toResume.set(key, {
            conversationId: record.conversationId,
            requesterId: record.requesterId,
            approvalIds: [approvalId],
            branchScoped: record.branchScoped === true,
          });
        }
      }
    }

    if (!messageRouter) return { status: 'success', data: { results } };

    for (const pending of toResume.values()) {
      let resumeSucceeded = false;
      try {
        const result = pending.branchScoped
          ? await messageRouter.resume(
              pending.conversationId,
              pending.requesterId,
              context,
              pending.approvalIds,
            )
          : await messageRouter.resume(pending.conversationId, pending.requesterId, context);
        resumeSucceeded = result.status !== 'error';
        if (pending.branchScoped && !resumeSucceeded) {
          for (const item of results) {
            if (pending.approvalIds.includes(item.approvalId)) item.outcome = 'resume_pending';
          }
        }
        recordResume(result);
      } finally {
        for (const approvalId of pending.approvalIds) {
          await (resumeSucceeded
            ? pendingRegistry.completeGenericResume(approvalId)
            : pendingRegistry.releaseGenericResume(approvalId));
        }
      }
    }

    return {
      status: 'success',
      data: { results, ...(resumed.length > 0 ? { resumed } : {}) },
    };
  },
};
