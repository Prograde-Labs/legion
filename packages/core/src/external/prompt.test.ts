import {
  buildApprovalContinuationPrompt,
  buildExternalTurnPrompt,
  externalMcpInstructions,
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
  it('renders sender/recipient ids, content, and tool results', () => {
    const history = [
      msg('m1', 'alice', 'ext-1', 'hello'),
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
      incoming: history[0],
    });
    expect(prompt).toContain('[user] alice -> ext-1: hello');
    expect(prompt).toContain('[tool echo#c1] {"status":"success","data":{"ok":true}}');
    expect(prompt).toContain('<current_inbound>');
  });

  it('renders approval decisions and results in the continuation prompt', () => {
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
    expect(prompt).toContain('approvalId=appr-1');
    expect(prompt).toContain('approved by operator');
    expect(prompt).toContain('{"status":"success","data":{"written":true}}');
  });

  it('tells the harness not to poll for messages', () => {
    expect(externalMcpInstructions('ext-1')).toContain('do not poll');
  });
});
