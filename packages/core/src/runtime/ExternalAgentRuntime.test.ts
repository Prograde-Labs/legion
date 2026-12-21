import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import { FileConversationStore } from '../conversation/FileConversationStore.js';
import { ConversationThread } from '../conversation/ConversationThread.js';
import { EventBus } from '../events/EventBus.js';
import { ToolRegistry } from '../tools/ToolRegistry.js';
import { ToolCallGateway } from '../tools/ToolCallGateway.js';
import { AuthEngine } from '../auth/AuthEngine.js';
import { PendingApprovalRegistry } from '../auth/PendingApprovalRegistry.js';
import { ExternalTokenStore } from '../external/ExternalTokenStore.js';
import { ExternalSessionStore } from '../external/ExternalSessionStore.js';
import { ExternalTurnRegistry } from '../external/ExternalTurnRegistry.js';
import { HarnessAdapterRegistry, HarnessTurnError } from '../external/Harness.js';
import { ExternalAgentRuntime } from './ExternalAgentRuntime.js';
import type { ExternalConfig, MessageData, MiddlewareActionResult } from '@legion-collective/types';
import type { HarnessAdapter, HarnessTurnRequest } from '../external/Harness.js';
import type { RuntimeContext } from './Runtime.js';

class FakeSecrets {
  values = new Map<string, string>();
  async getSecret(_p: string, key: string) {
    return this.values.get(key) ?? null;
  }
  async setSecret(_p: string, key: string, value: string) {
    this.values.set(key, value);
  }
  async removeSecret(_p: string, key: string) {
    this.values.delete(key);
  }
  async listKeys() {
    return [...this.values.keys()];
  }
}

interface SetupOptions {
  external?: Partial<ExternalConfig>;
  adapter?: Partial<HarnessAdapter>;
  beforeInbound?: string;
}

async function setup(options: SetupOptions = {}) {
  const storage = new MemoryStorage();
  const external: ExternalConfig = {
    id: 'ext-1',
    name: 'External',
    type: 'external',
    tools: { risky: 'requires_approval', echo: 'auto' },
    harness: { adapter: 'fake', timeoutMs: 10000 },
    status: 'active',
    ...options.external,
  };
  await storage.writeJson('collective/participants/ext-1.json', external);
  const collective = await Collective.load(storage);
  const eventBus = new EventBus();
  const store = new FileConversationStore(storage);
  const thread = new ConversationThread(
    await store.create({ schemaVersion: '2.0', activeBranchHead: '', messages: {} }),
    store,
  );
  if (options.beforeInbound !== undefined) {
    await thread.append({
      senderId: 'operator',
      recipientId: 'ext-1',
      role: 'user',
      content: options.beforeInbound,
    });
  }
  const inbound = await thread.append({
    senderId: 'operator',
    recipientId: 'ext-1',
    role: 'user',
    content: 'please work',
  });
  const toolRegistry = new ToolRegistry();
  let riskyCalls = 0;
  toolRegistry.register({
    name: 'risky',
    description: 'risky',
    parameters: { type: 'object' },
    execute: async () => {
      riskyCalls += 1;
      return { status: 'success', data: { executed: true } };
    },
  });
  const approvals = new PendingApprovalRegistry();
  const gateway = new ToolCallGateway({ authEngine: new AuthEngine(), toolRegistry });
  const turns = new ExternalTurnRegistry();
  const sessions = new ExternalSessionStore(storage);
  const tokenStore = new ExternalTokenStore(storage, new FakeSecrets() as never);
  await tokenStore.issue('ext-1');
  const adapters = new HarnessAdapterRegistry();
  const requests: HarnessTurnRequest[] = [];
  const defaultRun: HarnessAdapter['run'] = async (request) => {
    if (request.prompt.includes('decision:')) {
      return { text: 'continued after approval', sessionId: 'ses-1' };
    }
    if (request.prompt.includes('please work')) {
      const turn = turns.findByParticipantConversation('ext-1', request.conversationId)!;
      const called = await gateway.call('risky', {}, turn.context, { toolCallId: 'mcp-1' });
      if (called.status === 'pending_approval' && called.approvalId) {
        turns.markPending(turn.turnId, approvals.get(called.approvalId)!);
      }
    }
    return { text: 'first reply', sessionId: 'ses-1' };
  };
  const adapter: HarnessAdapter = {
    ...options.adapter,
    id: 'fake',
    validateConfig: options.adapter?.validateConfig ?? (() => {}),
    async run(request) {
      requests.push(request);
      return options.adapter?.run ? options.adapter.run(request) : defaultRun(request);
    },
  };
  adapters.register(adapter);
  const runtime = new ExternalAgentRuntime('ext-1', {
    adapters,
    sessions,
    tokens: tokenStore,
    turns,
    gateway,
    mcpUrl: 'http://127.0.0.1:3000/mcp',
  });
  const context = {
    participant: collective.getOrThrow('ext-1'),
    conversationId: thread.id,
    conversation: thread,
    collective,
    config: { version: '2' },
    eventBus,
    storage,
    workspaceRoot: '/tmp',
    communicationDepth: 0,
    toolRegistry,
    authEngine: new AuthEngine(),
    pendingApprovalRegistry: approvals,
  } as unknown as RuntimeContext;
  return {
    runtime,
    context,
    inbound,
    requests,
    approvals,
    sessions,
    riskyCalls: () => riskyCalls,
    collective,
    store,
    turns,
    gateway,
    tokenStore,
  };
}

describe('ExternalAgentRuntime', () => {
  it('pauses on a gated tool, persists no response text, then resumes with a continuation turn', async () => {
    const { runtime, context, inbound, requests, approvals, sessions, riskyCalls } = await setup();
    const pending = await runtime.handle(inbound, context);
    expect(pending.kind).toBe('pending_approval');
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      sessionId: 'ses-1',
    });
    expect(
      context.conversation.activeChain.some((message) => message.content === 'first reply'),
    ).toBe(false);
    const approvalId =
      pending.kind === 'pending_approval' ? pending.approvalRequests[0].approvalId : '';
    await approvals.resolve(approvalId, {
      approved: true,
      decidedByParticipantId: 'operator',
      decidedAt: new Date().toISOString(),
    });
    const resumed = await runtime.handle(inbound, context);
    expect(resumed).toMatchObject({ kind: 'response', content: 'continued after approval' });
    expect(riskyCalls()).toBe(1);
    expect(requests.length).toBe(2);
    expect(requests[1].sessionId).toBe('ses-1');
    expect(requests[1].prompt).toContain('approved by operator');
  });

  it('reuses a session for a descendant inbound and resets after branch divergence', async () => {
    const { runtime, context, inbound, requests, sessions, store } = await setup({
      adapter: {
        async run() {
          return { text: 'reply', sessionId: 'ses-1' };
        },
      },
    });
    await runtime.handle(inbound, context);
    const next = await context.conversation.append({
      senderId: 'operator',
      recipientId: 'ext-1',
      role: 'user',
      content: 'follow up',
    });
    await runtime.handle(next, context);
    expect(requests[1].sessionId).toBe('ses-1');
    expect(requests[1].prompt).toContain('follow up');
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      sessionId: 'ses-1',
      lastInboundMessageId: next.id,
    });

    const alternateStore = await store.load(context.conversationId);
    const alternate: MessageData = {
      ...alternateStore!.messages[inbound.id],
      id: 'msg-alt',
      parentId: null,
      content: 'alternate branch',
    };
    alternateStore!.messages['msg-alt'] = alternate;
    alternateStore!.activeBranchHead = 'msg-alt';
    await store.replaceForTesting(alternateStore!);
    await runtime.handle(alternate, context);
    expect(requests[2].sessionId).toBeUndefined();
    expect(requests[2].prompt).toContain('alternate branch');
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      lastInboundMessageId: 'msg-alt',
    });
  });

  it('rejects a retired external participant without launching the harness', async () => {
    const { runtime, context, inbound, requests, sessions, collective } = await setup();
    await collective.update('ext-1', { status: 'retired' });
    await expect(runtime.handle(inbound, context)).rejects.toMatchObject({
      name: 'HarnessTurnError',
      failure: 'invalid_config',
    });
    expect(requests).toHaveLength(0);
    expect(await sessions.get('ext-1', context.conversationId)).toBeNull();
  });

  it('propagates an unknown adapter without retry or session changes', async () => {
    const { runtime, context, inbound, requests, sessions } = await setup({
      external: { harness: { adapter: 'missing', timeoutMs: 10000 } },
    });
    await expect(runtime.handle(inbound, context)).rejects.toMatchObject({
      name: 'HarnessTurnError',
      failure: 'unknown_adapter',
    });
    expect(requests).toHaveLength(0);
    expect(await sessions.get('ext-1', context.conversationId)).toBeNull();
  });

  it('propagates adapter failures without retry or session changes', async () => {
    const { runtime, context, inbound, requests, sessions } = await setup({
      adapter: {
        async run() {
          throw new HarnessTurnError('adapter exploded', 'process_failed');
        },
      },
    });
    await sessions.save('ext-1', context.conversationId, {
      adapter: 'fake',
      sessionId: 'ses-existing',
      lastInboundMessageId: inbound.id,
    });
    await expect(runtime.handle(inbound, context)).rejects.toMatchObject({
      name: 'HarnessTurnError',
      failure: 'process_failed',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].sessionId).toBe('ses-existing');
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      adapter: 'fake',
      sessionId: 'ses-existing',
      lastInboundMessageId: inbound.id,
    });
  });

  it('retries once with a fresh session and optional history when the session is not found', async () => {
    const { runtime, context, inbound, requests, sessions } = await setup({
      beforeInbound: 'earlier context',
      external: {
        harness: {
          adapter: 'fake',
          timeoutMs: 10000,
          promptTemplate: '{{history}}\n{{message}}',
        },
      },
      adapter: {
        async run(request) {
          if (request.sessionId) {
            throw new HarnessTurnError('session gone', 'session_not_found');
          }
          return { text: 'fresh reply', sessionId: 'ses-new' };
        },
      },
    });
    await sessions.save('ext-1', context.conversationId, {
      adapter: 'fake',
      sessionId: 'ses-old',
      lastInboundMessageId: inbound.id,
    });
    const result = await runtime.handle(inbound, context);
    expect(result).toMatchObject({ kind: 'response', content: 'fresh reply' });
    expect(requests).toHaveLength(2);
    expect(requests[0].sessionId).toBe('ses-old');
    expect(requests[0].prompt).not.toContain('earlier context');
    expect(requests[0].prompt).toContain('please work');
    expect(requests[1].sessionId).toBeUndefined();
    expect(requests[1].prompt).toContain('[user] operator -> ext-1: earlier context');
    expect(requests[1].prompt).toContain('please work');
    expect(requests[1].mcp.turnId).not.toBe(requests[0].mcp.turnId);
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      adapter: 'fake',
      sessionId: 'ses-new',
      lastInboundMessageId: inbound.id,
    });
  });

  it('throws when the fresh-session retry also fails', async () => {
    const { runtime, context, inbound, requests, sessions } = await setup({
      adapter: {
        async run() {
          throw new HarnessTurnError('session gone', 'session_not_found');
        },
      },
    });
    await sessions.save('ext-1', context.conversationId, {
      adapter: 'fake',
      sessionId: 'ses-old',
      lastInboundMessageId: inbound.id,
    });
    await expect(runtime.handle(inbound, context)).rejects.toMatchObject({
      name: 'HarnessTurnError',
      failure: 'session_not_found',
    });
    expect(requests).toHaveLength(2);
    expect(requests[0].sessionId).toBe('ses-old');
    expect(requests[1].sessionId).toBeUndefined();
    expect(await sessions.get('ext-1', context.conversationId)).toBeNull();
  });

  it('serializes turns for the same participant and conversation', async () => {
    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStartedResolve!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve;
    });
    const { runtime, context, inbound, requests, sessions } = await setup({
      adapter: {
        async run(request) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            if (!request.sessionId) {
              firstStartedResolve();
              await firstGate;
            }
            return { text: 'ok', sessionId: 'ses-1' };
          } finally {
            active -= 1;
          }
        },
      },
    });
    const next = await context.conversation.append({
      senderId: 'operator',
      recipientId: 'ext-1',
      role: 'user',
      content: 'second turn',
    });
    const first = runtime.handle(inbound, context);
    await firstStarted;
    const second = runtime.handle(next, context);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requests).toHaveLength(1);
    expect(active).toBe(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(maxActive).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests[0].sessionId).toBeUndefined();
    expect(requests[1].sessionId).toBe('ses-1');
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      sessionId: 'ses-1',
      lastInboundMessageId: next.id,
    });
  });

  it('runs turns for different conversations concurrently', async () => {
    let active = 0;
    let maxActive = 0;
    let started = 0;
    let releaseBoth!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    let bothStartedResolve!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      bothStartedResolve = resolve;
    });
    const { runtime, context, inbound, requests, sessions, store } = await setup({
      adapter: {
        async run() {
          active += 1;
          maxActive = Math.max(maxActive, active);
          started += 1;
          if (started === 2) bothStartedResolve();
          try {
            await gate;
            return { text: 'ok', sessionId: 'ses-1' };
          } finally {
            active -= 1;
          }
        },
      },
    });
    const thread2 = new ConversationThread(
      await store.create({ schemaVersion: '2.0', activeBranchHead: '', messages: {} }),
      store,
    );
    const inbound2 = await thread2.append({
      senderId: 'operator',
      recipientId: 'ext-1',
      role: 'user',
      content: 'other thread',
    });
    const context2 = {
      ...context,
      conversationId: thread2.id,
      conversation: thread2,
    } as RuntimeContext;
    const first = runtime.handle(inbound, context);
    const second = runtime.handle(inbound2, context2);
    await bothStarted;
    expect(maxActive).toBe(2);
    releaseBoth();
    await Promise.all([first, second]);
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request.conversationId).sort()).toEqual(
      [context.conversationId, thread2.id].sort(),
    );
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      sessionId: 'ses-1',
    });
    expect(await sessions.get('ext-1', thread2.id)).toMatchObject({ sessionId: 'ses-1' });
  });

  it('waits for all approval decisions before executing tools or launching continuation', async () => {
    const { runtime, context, inbound, requests, approvals, riskyCalls, gateway, turns } =
      await setup({
        adapter: {
          async run(request) {
            if (request.prompt.includes('decision:')) {
              return { text: 'continued after approval', sessionId: 'ses-1' };
            }
            const turn = turns.findByParticipantConversation('ext-1', request.conversationId)!;
            const first = await gateway.call('risky', { attempt: 1 }, turn.context, {
              toolCallId: 'mcp-1',
            });
            const second = await gateway.call('risky', { attempt: 2 }, turn.context, {
              toolCallId: 'mcp-2',
            });
            if (first.status === 'pending_approval' && first.approvalId) {
              turns.markPending(turn.turnId, approvals.get(first.approvalId)!);
            }
            if (second.status === 'pending_approval' && second.approvalId) {
              turns.markPending(turn.turnId, approvals.get(second.approvalId)!);
            }
            return { text: 'first reply', sessionId: 'ses-1' };
          },
        },
      });
    const pending = await runtime.handle(inbound, context);
    expect(pending.kind).toBe('pending_approval');
    if (pending.kind !== 'pending_approval') throw new Error('expected pending approval');
    expect(pending.approvalRequests).toHaveLength(2);
    const [firstApproval, secondApproval] = pending.approvalRequests;
    await approvals.resolve(firstApproval.approvalId, {
      approved: true,
      decidedByParticipantId: 'operator',
      decidedAt: new Date().toISOString(),
    });
    const partial = await runtime.handle(inbound, context);
    expect(partial).toMatchObject({ kind: 'pending_approval' });
    expect(riskyCalls()).toBe(0);
    expect(requests).toHaveLength(1);
    const pendingTurn = context.conversation.activeChain.find((message) =>
      message.toolResults?.some(({ result }) => result.status === 'pending_approval'),
    );
    expect(
      pendingTurn?.toolResults?.every(({ result }) => result.status === 'pending_approval'),
    ).toBe(true);

    await approvals.resolve(secondApproval.approvalId, {
      approved: false,
      decidedByParticipantId: 'operator',
      message: 'denied',
      decidedAt: new Date().toISOString(),
    });
    const resumed = await runtime.handle(inbound, context);
    expect(resumed).toMatchObject({ kind: 'response', content: 'continued after approval' });
    expect(riskyCalls()).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests[1].prompt).toContain('approved by operator');
    expect(requests[1].prompt).toContain('rejected by operator: denied');
    const resolvedTurn = context.conversation.activeChain.find((message) =>
      message.toolCalls?.some((call) => call.name === 'risky'),
    );
    expect(resolvedTurn?.toolResults?.map(({ result }) => result.status).sort()).toEqual([
      'rejected',
      'success',
    ]);
  });

  it('checks token availability before executing approved tools or mutating results', async () => {
    const { runtime, context, inbound, requests, approvals, riskyCalls, tokenStore } =
      await setup();
    const pending = await runtime.handle(inbound, context);
    expect(pending.kind).toBe('pending_approval');
    if (pending.kind !== 'pending_approval') throw new Error('expected pending approval');
    const approvalId = pending.approvalRequests[0].approvalId;
    await approvals.resolve(approvalId, {
      approved: true,
      decidedByParticipantId: 'operator',
      decidedAt: new Date().toISOString(),
    });
    await tokenStore.revoke('ext-1');
    await expect(runtime.handle(inbound, context)).rejects.toMatchObject({
      name: 'HarnessTurnError',
      failure: 'token_unavailable',
    });
    expect(riskyCalls()).toBe(0);
    expect(requests).toHaveLength(1);
    const pendingTurn = context.conversation.activeChain.find((message) =>
      message.toolResults?.some(({ result }) => result.approvalId === approvalId),
    );
    expect(
      pendingTurn?.toolResults?.every(({ result }) => result.status === 'pending_approval'),
    ).toBe(true);
  });

  it('resets a session mapping when the stored adapter differs on a normal turn', async () => {
    const { runtime, context, inbound, requests, sessions } = await setup({
      adapter: {
        async run() {
          return { text: 'fresh reply', sessionId: 'ses-new' };
        },
      },
    });
    await sessions.save('ext-1', context.conversationId, {
      adapter: 'opencode',
      sessionId: 'ses-old',
      lastInboundMessageId: inbound.id,
    });
    const result = await runtime.handle(inbound, context);
    expect(result).toMatchObject({ kind: 'response', content: 'fresh reply' });
    expect(requests).toHaveLength(1);
    expect(requests[0].sessionId).toBeUndefined();
    expect(requests[0].prompt).toContain('please work');
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      adapter: 'fake',
      sessionId: 'ses-new',
      lastInboundMessageId: inbound.id,
    });
  });

  it('resets a session mapping when the stored adapter differs on approval continuation', async () => {
    const { runtime, context, inbound, requests, approvals, riskyCalls, sessions } = await setup();
    const pending = await runtime.handle(inbound, context);
    expect(pending.kind).toBe('pending_approval');
    if (pending.kind !== 'pending_approval') throw new Error('expected pending approval');
    const approvalId = pending.approvalRequests[0].approvalId;
    await sessions.save('ext-1', context.conversationId, {
      adapter: 'opencode',
      sessionId: 'ses-old',
      lastInboundMessageId: inbound.id,
    });
    await approvals.resolve(approvalId, {
      approved: true,
      decidedByParticipantId: 'operator',
      decidedAt: new Date().toISOString(),
    });
    const resumed = await runtime.handle(inbound, context);
    expect(resumed).toMatchObject({ kind: 'response', content: 'continued after approval' });
    expect(riskyCalls()).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests[1].sessionId).toBeUndefined();
    expect(await sessions.get('ext-1', context.conversationId)).toMatchObject({
      adapter: 'fake',
      sessionId: 'ses-1',
    });
  });

  it('serializes concurrent pending-approval continuations and executes the tool once', async () => {
    let normalRuns = 0;
    let continuationRuns = 0;
    const { runtime, context, inbound, requests, approvals, riskyCalls, gateway, turns } =
      await setup({
        adapter: {
          async run(request) {
            if (request.prompt.includes('decision:')) {
              continuationRuns += 1;
              return { text: 'continued after approval', sessionId: 'ses-1' };
            }
            normalRuns += 1;
            if (normalRuns === 1) {
              const turn = turns.findByParticipantConversation('ext-1', request.conversationId)!;
              const called = await gateway.call('risky', {}, turn.context, {
                toolCallId: 'mcp-1',
              });
              if (called.status === 'pending_approval' && called.approvalId) {
                turns.markPending(turn.turnId, approvals.get(called.approvalId)!);
              }
            }
            return { text: 'reply', sessionId: 'ses-1' };
          },
        },
      });
    const pending = await runtime.handle(inbound, context);
    expect(pending.kind).toBe('pending_approval');
    if (pending.kind !== 'pending_approval') throw new Error('expected pending approval');
    await approvals.resolve(pending.approvalRequests[0].approvalId, {
      approved: true,
      decidedByParticipantId: 'operator',
      decidedAt: new Date().toISOString(),
    });
    await Promise.all([runtime.handle(inbound, context), runtime.handle(inbound, context)]);
    expect(riskyCalls()).toBe(1);
    expect(continuationRuns).toBe(1);
    expect(requests.filter((request) => request.prompt.includes('decision:'))).toHaveLength(1);
  });

  it('passes incoming content verbatim by default with no Legion framing or history', async () => {
    const { runtime, context, inbound, requests } = await setup({
      beforeInbound: 'earlier context',
      adapter: {
        async run() {
          return { text: 'ok', sessionId: 'ses-1' };
        },
      },
    });
    await runtime.handle(inbound, context);
    expect(requests).toHaveLength(1);
    expect(requests[0].prompt).toBe('please work');
    expect(requests[0].prompt).not.toContain('Legion');
    expect(requests[0].prompt).not.toContain('conv');
    expect(requests[0].prompt).not.toContain('earlier context');
  });

  it('includes history only when the prompt template opts in', async () => {
    const { runtime, context, inbound, requests } = await setup({
      beforeInbound: 'earlier context',
      external: {
        harness: {
          adapter: 'fake',
          timeoutMs: 10000,
          promptTemplate: '{{history}}\n---\n{{message}}',
        },
      },
      adapter: {
        async run() {
          return { text: 'ok', sessionId: 'ses-1' };
        },
      },
    });
    await runtime.handle(inbound, context);
    expect(requests[0].prompt).toContain('[user] operator -> ext-1: earlier context');
    expect(requests[0].prompt.endsWith('---\nplease work')).toBe(true);
    const next = await context.conversation.append({
      senderId: 'operator',
      recipientId: 'ext-1',
      role: 'user',
      content: 'follow up',
    });
    await runtime.handle(next, context);
    expect(requests[1].sessionId).toBe('ses-1');
    expect(requests[1].prompt).not.toContain('earlier context');
    expect(requests[1].prompt).not.toContain('please work');
    expect(requests[1].prompt.endsWith('---\nfollow up')).toBe(true);
  });

  it('resumes from middleware with the prepared system prompt', async () => {
    const { runtime, context, inbound, requests } = await setup({
      adapter: {
        supportsSystemPrompt: true,
        async run() {
          return { text: 'resumed', sessionId: 'ses-1' };
        },
      },
    });
    const result = await runtime.resumeFromMiddleware(
      {
        kind: 'agent_provider',
        participantId: 'ext-1',
        incomingMessageId: inbound.id,
        iteration: 0,
        preparedPrompt: 'prepared system prompt',
        actionCursor: 0,
        actions: [],
      },
      context,
    );
    expect(result).toMatchObject({ kind: 'response', content: 'resumed' });
    expect(requests[0].prompt).toBe('please work');
    expect(requests[0].systemPrompt).toBe('prepared system prompt');
  });

  it('runs buildSystemPrompt middleware only when the adapter supports system prompts', async () => {
    const buildSystemPrompt = vi.fn(
      async ({
        basePrompt,
        actions,
      }: {
        basePrompt: string;
        actions: MiddlewareActionResult[];
      }) => ({
        kind: 'continue' as const,
        prompt: `${basePrompt}\nfrom middleware`,
        actions,
      }),
    );
    const supported = await setup({
      external: {
        harness: {
          adapter: 'fake',
          timeoutMs: 10000,
          systemPrompt: 'base prompt',
        },
      },
      adapter: {
        supportsSystemPrompt: true,
        async run() {
          return { text: 'ok', sessionId: 'ses-1' };
        },
      },
    });
    (supported.context as RuntimeContext).buildSystemPrompt = buildSystemPrompt as never;
    await supported.runtime.handle(supported.inbound, supported.context);
    expect(buildSystemPrompt).toHaveBeenCalledTimes(1);
    expect(supported.requests[0].systemPrompt).toBe('base prompt\nfrom middleware');

    const unsupportedBuild = vi.fn(async () => ({
      kind: 'continue' as const,
      prompt: 'should not run',
      actions: [],
    }));
    const unsupported = await setup({
      adapter: {
        async run() {
          return { text: 'ok', sessionId: 'ses-1' };
        },
      },
    });
    (unsupported.context as RuntimeContext).buildSystemPrompt = unsupportedBuild as never;
    await unsupported.runtime.handle(unsupported.inbound, unsupported.context);
    expect(unsupportedBuild).not.toHaveBeenCalled();
    expect(unsupported.requests[0].systemPrompt).toBeUndefined();
  });
});
