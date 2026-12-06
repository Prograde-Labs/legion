import type { MessageData } from '@legion-collective/types';

export type LiveToolCall = { id: string; name: string; preview: string };

export function pairToolCalls(message: MessageData, liveCalls?: LiveToolCall[]) {
  if (liveCalls) {
    return liveCalls.map((call) => ({
      call: { id: call.id, name: call.name, arguments: {} },
      result: undefined,
      preview: call.preview,
      status: 'running' as const,
    }));
  }

  const results = new Map((message.toolResults ?? []).map((result) => [result.id, result]));
  return (message.toolCalls ?? []).map((call) => {
    const result = results.get(call.id);
    const status = !result ? 'running' : result.result.status === 'error' ? 'error' : 'done';
    return { call, result, preview: undefined, status } as const;
  });
}

export type ToolCallPair = ReturnType<typeof pairToolCalls>[number];
