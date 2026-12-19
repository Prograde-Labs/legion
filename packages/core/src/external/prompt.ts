import type { MessageData, ToolResult } from '@legion-collective/types';
import { formatToolResultForModel } from '@legion-collective/types';

export interface ApprovalContinuationEntry {
  approvalId: string;
  tool: string;
  args: unknown;
  approved: boolean;
  decidedByParticipantId: string;
  decisionMessage?: string;
  result: ToolResult;
}

export function externalMcpInstructions(participantId: string): string {
  return [
    `You are acting as Legion participant '${participantId}'.`,
    'Legion tools are exposed through this MCP server. Use them when they help answer the inbound message.',
    'Your final assistant message is your reply to the inbound message.',
    'Legion delivers new turns by launching this harness session; do not poll for messages.',
  ].join(' ');
}

export function renderLegionMessages(messages: MessageData[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.internal) continue;
    const calls = message.toolCalls?.length
      ? ` tools=[${message.toolCalls.map((call) => `${call.name}#${call.id}`).join(', ')}]`
      : '';
    lines.push(
      `[${message.role}] ${message.senderId} -> ${message.recipientId}${calls}: ${message.content}`,
    );
    for (const toolResult of message.toolResults ?? []) {
      lines.push(
        `  [tool ${toolResult.name}#${toolResult.id}] ${formatToolResultForModel(toolResult.result)}`,
      );
    }
  }
  return lines.join('\n');
}

function promptHeader(participantId: string, conversationId: string): string {
  return [
    `You are acting as Legion participant '${participantId}' in conversation '${conversationId}'.`,
    'Legion tools are available through the configured MCP server named "legion".',
    'Your final assistant message is your reply. Do not attempt to fetch or poll messages.',
  ].join('\n');
}

export function buildExternalTurnPrompt(input: {
  participantId: string;
  conversationId: string;
  history: MessageData[];
  incoming: MessageData;
}): string {
  return [
    promptHeader(input.participantId, input.conversationId),
    '',
    '<legion_history>',
    renderLegionMessages(input.history),
    '</legion_history>',
    '',
    '<current_inbound>',
    `sender: ${input.incoming.senderId}`,
    `recipient: ${input.incoming.recipientId}`,
    `content: ${input.incoming.content}`,
    '</current_inbound>',
  ].join('\n');
}

export function buildApprovalContinuationPrompt(input: {
  participantId: string;
  conversationId: string;
  history: MessageData[];
  entries: ApprovalContinuationEntry[];
}): string {
  const decisions = input.entries
    .map((entry) => {
      const outcome = entry.approved
        ? `approved by ${entry.decidedByParticipantId}`
        : `rejected by ${entry.decidedByParticipantId}${entry.decisionMessage ? `: ${entry.decisionMessage}` : ''}`;
      return [
        `- approvalId=${entry.approvalId} tool=${entry.tool} args=${JSON.stringify(entry.args)}`,
        `  decision: ${outcome}`,
        `  result: ${formatToolResultForModel(entry.result)}`,
      ].join('\n');
    })
    .join('\n');
  return [
    promptHeader(input.participantId, input.conversationId),
    '',
    'Continue the paused turn using these approval decisions and tool results:',
    '<approval_decisions>',
    decisions,
    '</approval_decisions>',
    '',
    '<legion_history>',
    renderLegionMessages(input.history),
    '</legion_history>',
  ].join('\n');
}
