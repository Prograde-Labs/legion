import Fastify from 'fastify';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  AuthEngine,
  Collective,
  EventBus,
  ExternalTokenStore,
  ExternalTurnRegistry,
  FileConversationStore,
  MemoryStorage,
  MessageRouter,
  MockRuntime,
  PendingApprovalRegistry,
  RuntimeRegistry,
  ToolCallGateway,
  ToolRegistry,
  communicateTool,
  externalMcpInstructions,
} from '@legion-collective/core';
import type {
  CollectiveConfig,
  ExternalConfig,
  MessageRouterPort,
  ParticipantConfig,
  ToolContext,
  WorkspaceRegistryLike,
} from '@legion-collective/core';
import { LegionMcpEndpoint } from './external-mcp.js';
import { createRuntimeToolContextFactory, type RuntimeToolContextFactory } from './tool-context.js';

class MemorySecrets {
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

interface HeldCall {
  aborted: boolean;
  abortedSignal: Promise<void>;
  release: () => void;
}

interface SessionInternals {
  transport: {
    close: () => Promise<void>;
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function setupServer(options: { sessionIdleTtlMs?: number } = {}) {
  const storage = new MemoryStorage();
  const participant: ExternalConfig = {
    id: 'ext-1',
    name: 'External',
    type: 'external',
    tools: { echo: 'auto', gated: 'requires_approval', streamy: 'auto', hang: 'auto' },
    harness: { adapter: 'fake' },
    status: 'active',
  };
  await storage.writeJson('collective/participants/ext-1.json', participant);
  await storage.writeJson('collective/participants/responder.json', {
    id: 'responder',
    name: 'Responder',
    type: 'mock',
    tools: {},
    responses: ['pong'],
    status: 'active',
  });
  const collective = await Collective.load(storage);
  const tokens = new ExternalTokenStore(storage, new MemorySecrets() as never);
  const issued = await tokens.issue('ext-1');
  const eventBus = new EventBus();
  const approvals = new PendingApprovalRegistry();
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(communicateTool);
  let cancelled = false;
  let resolveHangStarted!: () => void;
  const hangStarted = new Promise<void>((resolve) => {
    resolveHangStarted = resolve;
  });
  let resolveCancelled!: () => void;
  const cancelledObserved = new Promise<void>((resolve) => {
    resolveCancelled = resolve;
  });
  const heldCalls = new Map<string, HeldCall>();
  const heldWaiters = new Map<string, Array<() => void>>();
  const waitForHeld = (key: string): Promise<void> => {
    if (heldCalls.has(key)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiters = heldWaiters.get(key) ?? [];
      waiters.push(resolve);
      heldWaiters.set(key, waiters);
    });
  };
  toolRegistry.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: async (args) => ({
      status: 'success',
      data: { echoed: (args as { text: string }).text },
    }),
  });
  toolRegistry.register({
    name: 'hidden',
    description: 'hidden',
    parameters: { type: 'object' },
    execute: async () => ({ status: 'success' }),
  });
  toolRegistry.register({
    name: 'gated',
    description: 'gated',
    parameters: { type: 'object' },
    execute: async () => ({ status: 'success', data: { executed: true } }),
  });
  toolRegistry.register({
    name: 'streamy',
    description: 'streamy',
    parameters: { type: 'object' },
    async *stream() {
      yield { type: 'text_delta', delta: 'one' };
      return { status: 'success', data: { done: true } };
    },
  });
  toolRegistry.register({
    name: 'hang',
    description: 'hang until cancelled',
    parameters: { type: 'object' },
    async execute(_args, context) {
      resolveHangStarted();
      await new Promise<void>((resolve) => {
        if (context.signal?.aborted) return resolve();
        context.signal?.addEventListener(
          'abort',
          () => {
            cancelled = true;
            resolveCancelled();
            resolve();
          },
          { once: true },
        );
      });
      return { status: 'success' };
    },
  });
  toolRegistry.register({
    name: 'scoped',
    description: 'scoped',
    parameters: { type: 'object', properties: { target: { type: 'string' } } },
    execute: async (args) => ({
      status: 'success',
      data: { scoped: (args as { target: string }).target },
    }),
  });
  toolRegistry.register({
    name: 'rejecting',
    description: 'rejecting',
    parameters: { type: 'object' },
    execute: async () => ({ status: 'rejected', message: 'Denied by approver' }),
  });
  toolRegistry.register({
    name: 'hold',
    description: 'hold until released or aborted',
    parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    async execute(args, context) {
      const key = (args as { key: string }).key;
      let markAborted!: () => void;
      const abortedSignal = new Promise<void>((resolve) => {
        markAborted = resolve;
      });
      await new Promise<void>((resolve) => {
        const record: HeldCall = {
          aborted: false,
          abortedSignal,
          release: () => resolve(),
        };
        heldCalls.set(key, record);
        const abort = () => {
          record.aborted = true;
          markAborted();
          resolve();
        };
        if (context.signal?.aborted) abort();
        else context.signal?.addEventListener('abort', abort, { once: true });
        const waiters = heldWaiters.get(key);
        if (waiters) {
          heldWaiters.delete(key);
          for (const wake of waiters) wake();
        }
      });
      const record = heldCalls.get(key);
      return { status: 'success', data: { key, aborted: record?.aborted ?? false } };
    },
  });
  const gateway = new ToolCallGateway({ authEngine: new AuthEngine(), toolRegistry });
  const turns = new ExternalTurnRegistry();
  const store = new FileConversationStore(storage, eventBus);
  const runtimeRegistry = new RuntimeRegistry();
  runtimeRegistry.registerFactory('mock', (id) => new MockRuntime(id));
  const messageRouter = new MessageRouter(store, runtimeRegistry, collective, eventBus);
  const routerCalls: string[] = [];
  const router: MessageRouterPort = {
    async send(opts) {
      routerCalls.push(`send:${opts.recipientId}`);
      return messageRouter.send(opts);
    },
    async resume(conversationId, participantId, context, approvalIds) {
      routerCalls.push(`resume:${participantId}`);
      return messageRouter.resume(conversationId, participantId, context, approvalIds);
    },
    async resumeApproval(approvalId, context) {
      routerCalls.push(`resumeApproval:${approvalId}`);
      return messageRouter.resumeApproval(approvalId, context);
    },
    async generate(conversationId, participantId, context, messageId) {
      routerCalls.push(`generate:${participantId}`);
      return messageRouter.generate(conversationId, participantId, context, messageId);
    },
    async *sendStream(opts) {
      routerCalls.push(`sendStream:${opts.recipientId}`);
      return yield* messageRouter.sendStream(opts);
    },
  };
  const openConversationCalls: Array<string | undefined> = [];
  const buildCalls: Array<{
    participantId: string;
    effectiveRoot: string;
    conversationId: string;
    contextConversationId: string;
    threadConversationId: string | undefined;
    hasExternalTurns: boolean;
  }> = [];
  const realFactory = createRuntimeToolContextFactory({
    router,
    toolRegistry,
    authEngine: new AuthEngine(),
    collective,
    store,
    pendingApprovalRegistry: approvals,
    eventBus,
    storage,
    config: { version: '2' } satisfies CollectiveConfig,
    workspaceRoot: '/tmp',
    workspaceRegistry: {} as WorkspaceRegistryLike,
    environment: null,
    externalTurns: turns,
  });
  const contextFactory: RuntimeToolContextFactory = {
    resolveRoot: (p) => realFactory.resolveRoot(p),
    openConversation: async (conversationId) => {
      openConversationCalls.push(conversationId);
      return realFactory.openConversation(conversationId);
    },
    build: (p, effectiveRoot, conversationId, conversation, workspace) => {
      const context = realFactory.build(p, effectiveRoot, conversationId, conversation, workspace);
      buildCalls.push({
        participantId: p.id,
        effectiveRoot,
        conversationId,
        contextConversationId: context.conversationId,
        threadConversationId: context.conversation?.id,
        hasExternalTurns: context.externalTurns === turns,
      });
      return context;
    },
  };
  const endpoint = new LegionMcpEndpoint({
    tokens,
    turns,
    collective,
    gateway,
    contextFactory,
    ...(options.sessionIdleTtlMs === undefined
      ? {}
      : { sessionIdleTtlMs: options.sessionIdleTtlMs }),
  });
  const app = Fastify({ logger: false });
  await endpoint.register(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const post = (headers: Record<string, string> = {}, body: unknown = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const connect = async (headers: Record<string, string> = {}) => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${issued.token}`, ...headers } },
      }),
    );
    return client;
  };
  const sessions = (endpoint as unknown as { sessions: Map<string, SessionInternals> }).sessions;
  return {
    app,
    url,
    post,
    issued,
    tokens,
    collective,
    connect,
    approvals,
    turns,
    contextFactory,
    openConversationCalls,
    buildCalls,
    storage,
    store,
    routerCalls,
    hangStarted,
    cancelledObserved,
    cancelled: () => cancelled,
    heldCalls,
    waitForHeld,
    endpoint,
    sessions,
  };
}

describe('Legion MCP endpoint', () => {
  it('returns 401 without a valid bearer token', async () => {
    const { app, post } = await setupServer();
    try {
      const response = await post();
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
    } finally {
      await app.close();
    }
  });

  it('rejects malformed and invalid bearer tokens with 401', async () => {
    const { app, post } = await setupServer();
    try {
      for (const authorization of [
        'Basic abc',
        'Bearer',
        'Bearer not-a-token',
        'Bearer legion_ext.invalid.value',
      ]) {
        const response = await post({ Authorization: authorization });
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe('Bearer');
      }
    } finally {
      await app.close();
    }
  });

  it('rejects revoked tokens with 401', async () => {
    const { app, post, tokens, issued } = await setupServer();
    try {
      await tokens.revoke('ext-1');
      const response = await post({ Authorization: `Bearer ${issued.token}` });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
    } finally {
      await app.close();
    }
  });

  it('rejects retired external participants even with an active token', async () => {
    const { app, post, collective, issued } = await setupServer();
    try {
      await collective.retire('ext-1');
      const response = await post({ Authorization: `Bearer ${issued.token}` });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
    } finally {
      await app.close();
    }
  });

  it('applies security headers to hijacked MCP responses', async () => {
    const { app, url, issued } = await setupServer();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${issued.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
        }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
      await response.text();
    } finally {
      await app.close();
    }
  });

  it('lists visible tools, maps results, and dispatches approvals through the shared gateway', async () => {
    const { app, connect, approvals } = await setupServer();
    try {
      const client = await connect();
      expect(client.getInstructions()).toBeUndefined();
      expect(client.getServerVersion()).toMatchObject({ name: 'legion' });
      expect(externalMcpInstructions({ harness: {} })).toBeUndefined();
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
        'echo',
        'gated',
        'hang',
        'streamy',
      ]);
      const echo = await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
      expect(echo).toMatchObject({
        content: [{ type: 'text', text: '{"echoed":"hi"}' }],
        structuredContent: { echoed: 'hi' },
      });
      const gated = await client.callTool({ name: 'gated', arguments: {} });
      expect(gated.structuredContent).toMatchObject({ status: 'pending_approval' });
      const pending = approvals.listPending();
      expect(pending).toHaveLength(1);
      expect(gated.structuredContent).toMatchObject({
        approvalId: pending[0].approvalId,
        approval: { tool: 'gated', requesterId: 'ext-1' },
      });
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('exposes configured MCP server name and instructions', async () => {
    const { app, connect, collective } = await setupServer();
    try {
      await collective.update('ext-1', {
        harness: {
          adapter: 'fake',
          mcp: { serverName: 'tools', instructions: 'Use tools wisely.' },
        },
      });
      const client = await connect();
      expect(client.getInstructions()).toBe('Use tools wisely.');
      expect(client.getServerVersion()).toMatchObject({ name: 'tools' });
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('returns a tool-level error for a hidden tool rather than HTTP auth failure', async () => {
    const { app, connect } = await setupServer();
    try {
      const client = await connect();
      const result = await client.callTool({ name: 'hidden', arguments: {} });
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: "Tool 'hidden' not available" }],
      });
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('returns a tool-level error for a scope violation', async () => {
    const { app, connect, collective } = await setupServer();
    try {
      const current = collective.getOrThrow('ext-1');
      await collective.update('ext-1', {
        tools: {
          ...current.tools,
          scoped: { policy: 'auto', scope: { target: { enum: ['allowed'] } } },
        },
      });
      const client = await connect();
      const denied = await client.callTool({ name: 'scoped', arguments: { target: 'denied' } });
      expect(denied).toMatchObject({
        isError: true,
        content: [
          {
            type: 'text',
            text: expect.stringContaining('argument scope violation: scoped.target'),
          },
        ],
      });
      const allowed = await client.callTool({ name: 'scoped', arguments: { target: 'allowed' } });
      expect(allowed.structuredContent).toEqual({ scoped: 'allowed' });
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('maps rejected results to a tool error with the approver message', async () => {
    const { app, connect, collective } = await setupServer();
    try {
      const current = collective.getOrThrow('ext-1');
      await collective.update('ext-1', {
        tools: { ...current.tools, rejecting: 'auto' },
      });
      const client = await connect();
      const result = await client.callTool({ name: 'rejecting', arguments: {} });
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'Denied by approver' }],
      });
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('maps gateway exceptions to a tool error result', async () => {
    const { app, connect, approvals } = await setupServer();
    try {
      approvals.create = async () => {
        throw new Error('approval backend unavailable');
      };
      const client = await connect();
      const result = await client.callTool({ name: 'gated', arguments: {} });
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'approval backend unavailable' }],
      });
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('rejects incomplete or mismatched turn headers', async () => {
    const { app, post, issued, turns, contextFactory, collective } = await setupServer();
    try {
      const authorization = `Bearer ${issued.token}`;
      const missingTurn = await post({
        Authorization: authorization,
        'X-Legion-Conversation-Id': 'conv-turn',
      });
      expect(missingTurn.status).toBe(400);
      const missingConversation = await post({
        Authorization: authorization,
        'X-Legion-Turn-Id': 'ext-turn-missing',
      });
      expect(missingConversation.status).toBe(400);
      const participant = collective.getOrThrow('ext-1') as ExternalConfig;
      const foreignConversationTurn = turns.create({
        participantId: 'ext-1',
        conversationId: 'conv-other',
        context: contextFactory.build(participant, '/tmp', 'conv-other'),
        controller: new AbortController(),
      });
      const conversationMismatch = await post({
        Authorization: authorization,
        'X-Legion-Conversation-Id': 'conv-turn',
        'X-Legion-Turn-Id': foreignConversationTurn.turnId,
      });
      expect(conversationMismatch.status).toBe(403);
      const foreignParticipantTurn = turns.create({
        participantId: 'ext-2',
        conversationId: 'conv-turn',
        context: contextFactory.build(participant, '/tmp', 'conv-turn'),
        controller: new AbortController(),
      });
      const participantMismatch = await post({
        Authorization: authorization,
        'X-Legion-Conversation-Id': 'conv-turn',
        'X-Legion-Turn-Id': foreignParticipantTurn.turnId,
      });
      expect(participantMismatch.status).toBe(403);
      const unknownTurn = await post({
        Authorization: authorization,
        'X-Legion-Conversation-Id': 'conv-turn',
        'X-Legion-Turn-Id': 'ext-turn-missing',
      });
      expect(unknownTurn.status).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('binds turn headers and rejects further calls once the turn is paused', async () => {
    const { app, connect, turns, contextFactory, approvals, collective, openConversationCalls } =
      await setupServer();
    try {
      const participant: ParticipantConfig = collective.getOrThrow('ext-1');
      const turn = turns.create({
        participantId: 'ext-1',
        conversationId: 'conv-turn',
        context: contextFactory.build(participant, '/tmp', 'conv-turn'),
        controller: new AbortController(),
      });
      const client = await connect({
        'X-Legion-Conversation-Id': 'conv-turn',
        'X-Legion-Turn-Id': turn.turnId,
      });
      const gated = await client.callTool({ name: 'gated', arguments: {} });
      expect(gated.structuredContent).toMatchObject({ status: 'pending_approval' });
      const pending = approvals.listPending();
      expect(pending).toHaveLength(1);
      expect(gated.structuredContent).toMatchObject({
        approvalId: pending[0].approvalId,
        approval: { tool: 'gated', requesterId: 'ext-1' },
      });
      expect(pending[0]).toMatchObject({
        conversationId: 'conv-turn',
        requesterId: 'ext-1',
        tool: 'gated',
      });
      expect(turn.paused).toBe(true);
      expect(turn.pendingApprovals).toHaveLength(1);
      expect(openConversationCalls).toEqual([]);
      const again = await client.callTool({ name: 'echo', arguments: { text: 'nope' } });
      expect(again).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'Turn paused pending approval' }],
      });
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('uses a generated ephemeral one-off context and returns pending approval without side effects', async () => {
    const {
      app,
      connect,
      openConversationCalls,
      buildCalls,
      storage,
      routerCalls,
      turns,
      approvals,
    } = await setupServer();
    try {
      const client = await connect();
      const echo = await client.callTool({ name: 'echo', arguments: { text: 'one off' } });
      expect(echo).toMatchObject({ structuredContent: { echoed: 'one off' } });
      const gated = await client.callTool({ name: 'gated', arguments: {} });
      expect(gated.structuredContent).toMatchObject({ status: 'pending_approval' });
      const pending = approvals.listPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ requesterId: 'ext-1', tool: 'gated' });
      expect(pending[0].conversationId).not.toBe('');
      expect(gated.structuredContent).toMatchObject({
        approvalId: pending[0].approvalId,
        approval: { tool: 'gated', requesterId: 'ext-1' },
      });
      expect(openConversationCalls.length).toBeGreaterThan(0);
      expect(openConversationCalls.every((id) => id === '')).toBe(true);
      expect(buildCalls.length).toBeGreaterThan(0);
      expect(
        buildCalls.every(
          (call) =>
            call.participantId === 'ext-1' &&
            call.effectiveRoot === '/tmp' &&
            call.conversationId.length > 0 &&
            call.conversationId === call.contextConversationId &&
            call.threadConversationId === call.conversationId &&
            call.hasExternalTurns,
        ),
      ).toBe(true);
      expect(buildCalls[0].conversationId).toBe(pending[0].conversationId);
      await expect(storage.list('conversations')).resolves.toEqual([]);
      expect(routerCalls).toEqual([]);
      expect(
        turns.findByParticipantConversation('ext-1', buildCalls[0].conversationId),
      ).toBeUndefined();
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('delivers communicate over /mcp without turn headers as a new top-level conversation', async () => {
    const { app, connect, collective, store, routerCalls } = await setupServer();
    try {
      const current = collective.getOrThrow('ext-1');
      await collective.update('ext-1', {
        tools: { ...current.tools, communicate: 'auto' },
      });
      const client = await connect();
      const result = await client.callTool({
        name: 'communicate',
        arguments: { to: 'responder', message: 'ping' },
      });
      await client.close();
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        response: 'pong',
        status: 'success',
      });
      const conversationId = (result.structuredContent as { conversationId: string })
        .conversationId;
      expect(conversationId).toMatch(/^conv-/);
      const conversation = await store.load(conversationId);
      expect(conversation?.parentConversationId).toBeUndefined();
      const contents = Object.values(conversation?.messages ?? {})
        .map((message) => message.content)
        .sort();
      expect(contents).toEqual(['ping', 'pong']);
      expect(routerCalls).toContain('sendStream:responder');
    } finally {
      await app.close();
    }
  });

  it('emits progress notifications and aborts a streaming tool when the client cancels', async () => {
    const { app, connect, cancelled, cancelledObserved, hangStarted } = await setupServer();
    try {
      const client = await connect();
      const progress: number[] = [];
      const result = await client.callTool({ name: 'streamy', arguments: {} }, undefined, {
        onprogress: (update) => progress.push(update.progress),
      });
      expect(result.structuredContent).toEqual({ done: true });
      expect(progress.length).toBeGreaterThan(0);
      const controller = new AbortController();
      const call = client.callTool({ name: 'hang', arguments: {} }, undefined, {
        signal: controller.signal,
      });
      await hangStarted;
      controller.abort();
      await expect(call).rejects.toThrow();
      await cancelledObserved;
      expect(cancelled()).toBe(true);
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('correlates cancellation to one of two concurrent same-participant client sessions', async () => {
    const { app, connect, collective, heldCalls, waitForHeld } = await setupServer();
    try {
      const current = collective.getOrThrow('ext-1');
      await collective.update('ext-1', {
        tools: { ...current.tools, hold: 'auto' },
      });
      const clientA = await connect();
      const clientB = await connect();
      const controller = new AbortController();
      const callA = clientA.callTool({ name: 'hold', arguments: { key: 'a' } }, undefined, {
        signal: controller.signal,
      });
      const callB = clientB.callTool({ name: 'hold', arguments: { key: 'b' } });
      await Promise.all([waitForHeld('a'), waitForHeld('b')]);
      controller.abort();
      await expect(callA).rejects.toThrow();
      const heldA = heldCalls.get('a')!;
      const heldB = heldCalls.get('b')!;
      await heldA.abortedSignal;
      expect(heldA.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(heldB.aborted).toBe(false);
      heldB.release();
      const resultB = await callB;
      expect(resultB.structuredContent).toEqual({ key: 'b', aborted: false });
      await clientA.close();
      await clientB.close();
    } finally {
      await app.close();
    }
  });

  it('closes and removes a session when its turn completes', async () => {
    const { app, connect, turns, collective, contextFactory, sessions } = await setupServer();
    try {
      const participant = collective.getOrThrow('ext-1');
      const turn = turns.create({
        participantId: 'ext-1',
        conversationId: 'conv-complete',
        context: contextFactory.build(participant, '/tmp', 'conv-complete'),
        controller: new AbortController(),
      });
      const client = await connect({
        'X-Legion-Conversation-Id': 'conv-complete',
        'X-Legion-Turn-Id': turn.turnId,
      });
      expect(sessions.size).toBe(1);
      const session = [...sessions.values()][0];
      const originalClose = session.transport.close.bind(session.transport);
      let closeCalls = 0;
      session.transport.close = async () => {
        closeCalls += 1;
        await originalClose();
      };
      turns.remove(turn.turnId);
      expect(sessions.size).toBe(0);
      await waitFor(() => closeCalls === 1);
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('rejects an existing session after its turn is removed', async () => {
    const { app, connect, turns, collective, contextFactory, sessions, issued, post } =
      await setupServer();
    try {
      const participant = collective.getOrThrow('ext-1');
      const turn = turns.create({
        participantId: 'ext-1',
        conversationId: 'conv-stale',
        context: contextFactory.build(participant, '/tmp', 'conv-stale'),
        controller: new AbortController(),
      });
      const headers = {
        'X-Legion-Conversation-Id': 'conv-stale',
        'X-Legion-Turn-Id': turn.turnId,
      };
      const client = await connect(headers);
      const sessionId = [...sessions.keys()][0];
      const echo = await client.callTool({ name: 'echo', arguments: { text: 'before' } });
      expect(echo.structuredContent).toEqual({ echoed: 'before' });
      turns.remove(turn.turnId);
      expect(sessions.size).toBe(0);
      const response = await post(
        {
          Authorization: `Bearer ${issued.token}`,
          'mcp-session-id': sessionId,
          ...headers,
        },
        { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} },
      );
      expect(response.status).toBe(404);
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('re-validates turn ownership on each session request and drops stale sessions', async () => {
    const { app, url, turns, collective, contextFactory, sessions, issued, post } =
      await setupServer();
    const initializeSession = async (headers: Record<string, string>): Promise<string> => {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${issued.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
        }),
      });
      expect(response.status).toBe(200);
      const sessionId = response.headers.get('mcp-session-id');
      await response.text();
      if (!sessionId) throw new Error('Missing session id');
      return sessionId;
    };
    try {
      const participant = collective.getOrThrow('ext-1');
      const turn = turns.create({
        participantId: 'ext-1',
        conversationId: 'conv-ownership',
        context: contextFactory.build(participant, '/tmp', 'conv-ownership'),
        controller: new AbortController(),
      });
      const headers = {
        'X-Legion-Conversation-Id': 'conv-ownership',
        'X-Legion-Turn-Id': turn.turnId,
      };
      const sessionId = await initializeSession(headers);
      expect(sessions.size).toBe(1);
      turn.participantId = 'ext-2';
      const participantMismatch = await post(
        {
          Authorization: `Bearer ${issued.token}`,
          'mcp-session-id': sessionId,
          ...headers,
        },
        { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} },
      );
      expect(participantMismatch.status).toBe(403);
      expect(sessions.size).toBe(0);

      const secondTurn = turns.create({
        participantId: 'ext-1',
        conversationId: 'conv-ownership-2',
        context: contextFactory.build(participant, '/tmp', 'conv-ownership-2'),
        controller: new AbortController(),
      });
      const secondHeaders = {
        'X-Legion-Conversation-Id': 'conv-ownership-2',
        'X-Legion-Turn-Id': secondTurn.turnId,
      };
      const secondSessionId = await initializeSession(secondHeaders);
      expect(sessions.size).toBe(1);
      secondTurn.conversationId = 'conv-other';
      const conversationMismatch = await post(
        {
          Authorization: `Bearer ${issued.token}`,
          'mcp-session-id': secondSessionId,
          ...secondHeaders,
        },
        { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} },
      );
      expect(conversationMismatch.status).toBe(403);
      expect(sessions.size).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('reflects participant policy changes during an active session', async () => {
    const { app, connect, turns, collective, contextFactory } = await setupServer();
    try {
      const participant = collective.getOrThrow('ext-1') as ExternalConfig;
      const turn = turns.create({
        participantId: 'ext-1',
        conversationId: 'conv-policy',
        context: contextFactory.build(participant, '/tmp', 'conv-policy'),
        controller: new AbortController(),
      });
      const client = await connect({
        'X-Legion-Conversation-Id': 'conv-policy',
        'X-Legion-Turn-Id': turn.turnId,
      });
      const before = await client.listTools();
      expect(before.tools.map((tool) => tool.name).sort()).toEqual([
        'echo',
        'gated',
        'hang',
        'streamy',
      ]);
      await collective.update('ext-1', {
        tools: { echo: 'requires_approval', hidden: 'auto' },
      });
      const after = await client.listTools();
      expect(after.tools.map((tool) => tool.name).sort()).toEqual(['echo', 'hidden']);
      const removed = await client.callTool({ name: 'gated', arguments: {} });
      expect(removed).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: "Tool 'gated' not available" }],
      });
      const added = await client.callTool({ name: 'hidden', arguments: {} });
      expect(added.isError).not.toBe(true);
      const gated = await client.callTool({ name: 'echo', arguments: { text: 'policy' } });
      expect(gated.structuredContent).toMatchObject({ status: 'pending_approval' });
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('expires idle one-off sessions after the configured TTL', async () => {
    const { app, connect, sessions, issued, post } = await setupServer({
      sessionIdleTtlMs: 500,
    });
    try {
      const client = await connect();
      expect(sessions.size).toBe(1);
      const sessionId = [...sessions.keys()][0];
      await waitFor(() => sessions.size === 0);
      const response = await post(
        {
          Authorization: `Bearer ${issued.token}`,
          'mcp-session-id': sessionId,
        },
        { jsonrpc: '2.0', id: 12, method: 'tools/list', params: {} },
      );
      expect(response.status).toBe(404);
      await client.close();
    } finally {
      await app.close();
    }
  });

  it('aborts an in-flight tool call when its turn is aborted', async () => {
    const { app, connect, turns, collective, contextFactory, heldCalls, waitForHeld } =
      await setupServer();
    try {
      const current = collective.getOrThrow('ext-1');
      await collective.update('ext-1', {
        tools: { ...current.tools, hold: 'auto' },
      });
      const participant = collective.getOrThrow('ext-1');
      const turn = turns.create({
        participantId: 'ext-1',
        conversationId: 'conv-abort',
        context: contextFactory.build(participant, '/tmp', 'conv-abort'),
        controller: new AbortController(),
      });
      const client = await connect({
        'X-Legion-Conversation-Id': 'conv-abort',
        'X-Legion-Turn-Id': turn.turnId,
      });
      const call = client.callTool({ name: 'hold', arguments: { key: 'turn-abort' } });
      await waitForHeld('turn-abort');
      turn.controller.abort();
      const held = heldCalls.get('turn-abort')!;
      await held.abortedSignal;
      expect(held.aborted).toBe(true);
      const result = await call;
      expect(result.structuredContent).toEqual({ key: 'turn-abort', aborted: true });
      await client.close();
    } finally {
      await app.close();
    }
  });
});
