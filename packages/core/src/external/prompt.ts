import type { MessageData, ToolResult } from '@legion-collective/types';
import { formatToolResultForModel } from '@legion-collective/types';

export const DEFAULT_EXTERNAL_PROMPT_TEMPLATE = '{{message}}';
export const DEFAULT_EXTERNAL_APPROVAL_PROMPT_TEMPLATE = '{{approvalDecisions}}';

const PROMPT_TEMPLATE_VARIABLES = new Set([
  'message',
  'history',
  'senderId',
  'recipientId',
  'participantId',
  'conversationId',
  'replyTo',
]);

const APPROVAL_TEMPLATE_VARIABLES = new Set([
  'approvalDecisions',
  'history',
  'participantId',
  'conversationId',
]);

const TEMPLATE_TOKEN = /\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;

export interface ApprovalContinuationEntry {
  approvalId: string;
  tool: string;
  args: unknown;
  approved: boolean;
  decidedByParticipantId: string;
  decisionMessage?: string;
  result: ToolResult;
}

export function templateVariables(template: string): string[] {
  const variables: string[] = [];
  for (const match of template.matchAll(TEMPLATE_TOKEN)) {
    const name = match[1];
    if (!variables.includes(name)) variables.push(name);
  }
  return variables;
}

export function templateUsesVariable(template: string, variable: string): boolean {
  return templateVariables(template).includes(variable);
}

export function validateExternalTemplate(
  template: string,
  kind: 'prompt' | 'approval',
): string | null {
  const label = kind === 'prompt' ? 'promptTemplate' : 'approvalPromptTemplate';
  if (template.trim() === '') return `${label} must be a non-empty string`;
  const variables = templateVariables(template);
  const required = kind === 'prompt' ? 'message' : 'approvalDecisions';
  if (!variables.includes(required)) {
    return `${label} must contain {{${required}}}`;
  }
  const allowed = kind === 'prompt' ? PROMPT_TEMPLATE_VARIABLES : APPROVAL_TEMPLATE_VARIABLES;
  const unknown = variables.find((variable) => !allowed.has(variable));
  if (unknown) return `${label} contains unknown variable {{${unknown}}}`;
  return null;
}

export function renderExternalTemplate(
  template: string,
  variables: Record<string, string | undefined>,
): string {
  return template.replace(TEMPLATE_TOKEN, (_match, name: string) => variables[name] ?? '');
}

export function externalMcpInstructions(participant: {
  harness?: { mcp?: { instructions?: string } };
}): string | undefined {
  const instructions = participant.harness?.mcp?.instructions;
  return typeof instructions === 'string' && instructions.trim() !== '' ? instructions : undefined;
}

export function renderExternalHistory(messages: MessageData[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.internal) continue;
    if (message.type === 'summary') {
      lines.push(`[summary] ${message.content}`);
      continue;
    }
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

export function buildExternalTurnPrompt(input: {
  participantId: string;
  conversationId: string;
  history: MessageData[];
  incoming: MessageData;
  template?: string;
}): string {
  const template = input.template ?? DEFAULT_EXTERNAL_PROMPT_TEMPLATE;
  return renderExternalTemplate(template, {
    message: input.incoming.content,
    history: renderExternalHistory(input.history),
    senderId: input.incoming.senderId,
    recipientId: input.incoming.recipientId,
    participantId: input.participantId,
    conversationId: input.conversationId,
    replyTo: input.incoming.replyTo,
  });
}

export function renderApprovalDecisions(entries: ApprovalContinuationEntry[]): string {
  return entries
    .map((entry) => {
      const outcome = entry.approved
        ? `approved by ${entry.decidedByParticipantId}`
        : `rejected by ${entry.decidedByParticipantId}${entry.decisionMessage ? `: ${entry.decisionMessage}` : ''}`;
      return [
        `tool: ${entry.tool}`,
        `arguments: ${JSON.stringify(entry.args)}`,
        `approvalId: ${entry.approvalId}`,
        `decision: ${outcome}`,
        `result: ${formatToolResultForModel(entry.result)}`,
      ].join('\n');
    })
    .join('\n\n');
}

export function buildApprovalContinuationPrompt(input: {
  participantId: string;
  conversationId: string;
  history: MessageData[];
  entries: ApprovalContinuationEntry[];
  template?: string;
}): string {
  const template = input.template ?? DEFAULT_EXTERNAL_APPROVAL_PROMPT_TEMPLATE;
  return renderExternalTemplate(template, {
    approvalDecisions: renderApprovalDecisions(input.entries),
    history: renderExternalHistory(input.history),
    participantId: input.participantId,
    conversationId: input.conversationId,
  });
}
