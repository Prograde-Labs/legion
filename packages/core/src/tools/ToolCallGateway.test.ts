import { MemoryStorage } from '../storage/MemoryStorage.js';
import { ToolRegistry } from './ToolRegistry.js';
import { ToolCallGateway } from './ToolCallGateway.js';
import { AuthEngine } from '../auth/AuthEngine.js';
import { PendingApprovalRegistry } from '../auth/PendingApprovalRegistry.js';
import { EventBus } from '../events/EventBus.js';
import type { ParticipantConfig, ToolResult } from '@legion-collective/types';
import type { ToolContext } from './Tool.js';
import type { StreamChunk } from '@legion-collective/types';

async function setup(tools: ToolRegistry, participant: ParticipantConfig) {
  const eventBus = new EventBus();
  const approvals = new PendingApprovalRegistry();
  const context = {
    participant,
    conversationId: 'conv-1',
    collective: { get: () => participant } as never,
    config: { version: '2' } as never,
    eventBus,
    storage: new MemoryStorage(),
    workspaceRoot: '/tmp',
    communicationDepth: 0,
    toolRegistry: tools,
    pendingApprovalRegistry: approvals,
    authEngine: new AuthEngine(),
  } as ToolContext;
  const gateway = new ToolCallGateway({
    authEngine: context.authEngine as AuthEngine,
    toolRegistry: tools,
  });
  return { context, gateway, approvals, eventBus };
}

describe('ToolCallGateway', () => {
  it('lists only tools present in the participant tools map', async () => {
    const tools = new ToolRegistry();
    tools.register({
      name: 'echo',
      description: 'echo',
      parameters: { type: 'object' },
      execute: async () => ({ status: 'success' }),
    });
    const participant = {
      id: 'p',
      name: 'P',
      type: 'external',
      tools: { echo: 'auto' },
      harness: { adapter: 'x' },
    } as ParticipantConfig;
    const { gateway } = await setup(tools, participant);
    expect(gateway.visibleTools(participant).map((t) => t.name)).toEqual(['echo']);
  });

  it('creates an approval for gated tools and executes approved calls after re-authorization', async () => {
    const tools = new ToolRegistry();
    let calls = 0;
    tools.register({
      name: 'risky',
      description: 'risky',
      parameters: { type: 'object' },
      execute: async () => {
        calls += 1;
        return { status: 'success', data: 'ok' } as ToolResult;
      },
    });
    const participant = {
      id: 'p',
      name: 'P',
      type: 'external',
      tools: { risky: 'requires_approval' },
      harness: { adapter: 'x' },
    } as ParticipantConfig;
    const { gateway, context, approvals } = await setup(tools, participant);
    const pending = await gateway.call('risky', {}, context);
    expect(pending.status).toBe('pending_approval');
    expect(calls).toBe(0);
    await approvals.resolve(pending.approvalId!, {
      approved: true,
      decidedByParticipantId: 'operator',
      decidedAt: new Date().toISOString(),
    });
    const result = await gateway.executeApproved(pending.approvalId!, context);
    expect(result).toEqual({ status: 'success', data: 'ok' });
    expect(calls).toBe(1);
  });

  it('preserves an incoming toolCallId for approved execution and falls back to approvalId', async () => {
    const tools = new ToolRegistry();
    const seenToolCallIds: Array<string | undefined> = [];
    tools.register({
      name: 'risky',
      description: 'risky',
      parameters: { type: 'object' },
      execute: async (_args, context) => {
        seenToolCallIds.push(context.toolCallId);
        return { status: 'success', data: 'ok' } as ToolResult;
      },
    });
    const participant = {
      id: 'p',
      name: 'P',
      type: 'external',
      tools: { risky: 'requires_approval' },
      harness: { adapter: 'x' },
    } as ParticipantConfig;
    const { gateway, context, approvals } = await setup(tools, participant);
    const decision = {
      approved: true,
      decidedByParticipantId: 'operator',
      decidedAt: new Date().toISOString(),
    };

    const first = await gateway.call('risky', {}, context);
    await approvals.resolve(first.approvalId!, decision);
    await gateway.executeApproved(first.approvalId!, { ...context, toolCallId: 'tc-llm-1' });

    const second = await gateway.call('risky', {}, context);
    await approvals.resolve(second.approvalId!, decision);
    await gateway.executeApproved(second.approvalId!, context);

    expect(seenToolCallIds).toEqual(['tc-llm-1', second.approvalId]);
  });

  it('emits streaming progress and passes cancellation signal', async () => {
    const tools = new ToolRegistry();
    let aborted = false;
    tools.register({
      name: 'streamy',
      description: 'streamy',
      parameters: { type: 'object' },
      async *stream(_args, context) {
        yield { type: 'text_delta', delta: 'a' } as StreamChunk;
        context.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        yield { type: 'text_delta', delta: 'b' } as StreamChunk;
        return { status: 'success', data: 'done' };
      },
    });
    const participant = {
      id: 'p',
      name: 'P',
      type: 'external',
      tools: { streamy: 'auto' },
      harness: { adapter: 'x' },
    } as ParticipantConfig;
    const { gateway, context } = await setup(tools, participant);
    const chunks: string[] = [];
    const controller = new AbortController();
    const result = await gateway.call('streamy', {}, context, {
      signal: controller.signal,
      onProgress: (chunk) => chunks.push(chunk.type),
    });
    expect(result.status).toBe('success');
    expect(chunks).toEqual(['text_delta', 'text_delta']);
    expect(aborted).toBe(false);
  });
});
