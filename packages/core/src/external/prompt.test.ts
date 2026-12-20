import {
  buildApprovalContinuationPrompt,
  buildExternalTurnPrompt,
  externalMcpInstructions,
  validateExternalTemplate,
} from './prompt.js';
import type { MessageData } from '@legion-collective/types';

const msg = (
  id: string,
  senderId: string,
  recipientId: string,
  content: string,
  role: 'user' | 'assistant' = 'user',
): MessageData => ({
  id,
  parentId: null,
  conversationId: 'conv-1',
  senderId,
  recipientId,
  role,
  content,
  status: 'active',
  timestamp: '2026-12-18T00:00:00.000Z',
});

describe('external prompt builder', () => {
  it('defaults to the incoming content verbatim', () => {
    const incoming = msg('m1', 'alice', 'ext-1', 'hello\nworld');
    const history = [
      msg('m0', 'alice', 'ext-1', 'older'),
      {
        ...msg('m2', 'ext-1', 'ext-1', '', 'assistant'),
        toolCalls: [{ id: 'c1', name: 'echo', arguments: {} }],
        toolResults: [
          { id: 'c1', name: 'echo', result: { status: 'success', data: { ok: true } } },
        ],
      },
    ];
    const prompt = buildExternalTurnPrompt({
      participantId: 'ext-1',
      conversationId: 'conv-1',
      history,
      incoming,
    });
    expect(prompt).toBe('hello\nworld');
    expect(prompt).not.toContain('Legion');
    expect(prompt).not.toContain('conv-1');
    expect(prompt).not.toContain('older');
  });

  it('renders custom template variables, history, summaries, and tool results', () => {
    const incoming = msg('m3', 'alice', 'ext-1', 'current');
    const history = [
      msg('m1', 'alice', 'ext-1', 'hello'),
      {
        ...msg('m2', 'ext-1', 'ext-1', 'summary text', 'assistant'),
        type: 'summary',
      },
      {
        ...msg('m4', 'ext-1', 'ext-1', '', 'assistant'),
        toolCalls: [{ id: 'c1', name: 'echo', arguments: {} }],
        toolResults: [
          { id: 'c1', name: 'echo', result: { status: 'success', data: { ok: true } } },
        ],
      },
    ];
    const prompt = buildExternalTurnPrompt({
      participantId: 'ext-1',
      conversationId: 'conv-1',
      history,
      incoming,
      template:
        '{{participantId}}/{{conversationId}} {{senderId}}->{{recipientId}} reply={{replyTo}}\n{{history}}\n--\n{{message}}',
    });
    expect(prompt).toContain('ext-1/conv-1 alice->ext-1 reply=');
    expect(prompt).toContain('[summary] summary text');
    expect(prompt).toContain('[user] alice -> ext-1: hello');
    expect(prompt).toContain('[tool echo#c1] {"status":"success","data":{"ok":true}}');
    expect(prompt.endsWith('--\ncurrent')).toBe(true);
  });

  it('validates template placeholders like the Teams prefix template', () => {
    expect(validateExternalTemplate('{{message}}', 'prompt')).toBeNull();
    expect(validateExternalTemplate('{{history}}', 'prompt')).toContain('{{message}}');
    expect(validateExternalTemplate('{{message}} {{unknown}}', 'prompt')).toContain(
      'unknown variable',
    );
    expect(validateExternalTemplate('{{approvalDecisions}}', 'approval')).toBeNull();
    expect(validateExternalTemplate('', 'approval')).toContain('non-empty');
  });

  it('renders a minimal neutral approval continuation by default', () => {
    const prompt = buildApprovalContinuationPrompt({
      participantId: 'ext-1',
      conversationId: 'conv-1',
      history: [],
      entries: [
        {
          approvalId: 'appr-1',
          tool: 'file_write',
          args: { path: 'a.txt' },
          approved: true,
          decidedByParticipantId: 'operator',
          result: { status: 'success', data: { written: true } },
        },
      ],
    });
    expect(prompt).toContain('approvalId: appr-1');
    expect(prompt).toContain('decision: approved by operator');
    expect(prompt).toContain('{"status":"success","data":{"written":true}}');
    expect(prompt).not.toContain('Legion');
    expect(prompt).not.toContain('Continue the paused turn');
  });

  it('allows a custom approval template with history', () => {
    const history = [msg('m1', 'alice', 'ext-1', 'please write')];
    const prompt = buildApprovalContinuationPrompt({
      participantId: 'ext-1',
      conversationId: 'conv-1',
      history,
      entries: [
        {
          approvalId: 'appr-1',
          tool: 'file_write',
          args: { path: 'a.txt' },
          approved: false,
          decidedByParticipantId: 'operator',
          decisionMessage: 'no',
          result: { status: 'rejected', message: 'no' },
        },
      ],
      template: '{{history}}\n{{approvalDecisions}}',
    });
    expect(prompt).toContain('[user] alice -> ext-1: please write');
    expect(prompt).toContain('rejected by operator: no');
  });

  it('omits MCP instructions by default and accepts configured instructions', () => {
    expect(externalMcpInstructions({ harness: {} })).toBeUndefined();
    expect(externalMcpInstructions({ harness: { mcp: { instructions: '  ' } } })).toBeUndefined();
    expect(
      externalMcpInstructions({ harness: { mcp: { instructions: 'Use tools wisely.' } } }),
    ).toBe('Use tools wisely.');
  });
});
