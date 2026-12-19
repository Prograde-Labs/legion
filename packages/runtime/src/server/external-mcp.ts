import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ToolResult } from '@legion-collective/types';
import {
  createConversationId,
  externalMcpInstructions,
  type Collective,
  type ExternalTokenStore,
  type ExternalTurn,
  type ExternalTurnRegistry,
  type PendingApproval,
  type ToolCallGateway,
  type ToolContext,
  type ParticipantConfig,
} from '@legion-collective/core';
import { applySecurityHeaders } from './securityHeaders.js';
import type { RuntimeToolContextFactory } from './tool-context.js';

export interface LegionMcpEndpointDeps {
  tokens: ExternalTokenStore;
  turns: ExternalTurnRegistry;
  collective: Collective;
  gateway: ToolCallGateway;
  contextFactory: RuntimeToolContextFactory;
}

interface McpSession {
  sessionId: string;
  participantId: string;
  conversationHeader: string | undefined;
  turnHeader: string | undefined;
  transport: StreamableHTTPServerTransport;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

interface JsonRpcMessage {
  method?: unknown;
  id?: unknown;
  params?: unknown;
}

function jsonRpcMessages(body: unknown): JsonRpcMessage[] {
  const values = Array.isArray(body) ? body : body === undefined ? [] : [body];
  return values.filter(
    (value): value is JsonRpcMessage => typeof value === 'object' && value !== null,
  );
}

function activeRequestKey(sessionId: string, requestId: string | number): string {
  return [sessionId, String(requestId)].join('\u0000');
}

function textContent(text: string) {
  return [{ type: 'text' as const, text }];
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  try {
    const clone: unknown = JSON.parse(JSON.stringify(value));
    return typeof clone === 'object' && clone !== null && !Array.isArray(clone)
      ? (clone as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function pendingPayload(result: ToolResult, approval: PendingApproval | undefined) {
  return {
    status: 'pending_approval',
    approvalId: result.approvalId,
    ...(approval ? { approval } : {}),
  };
}

function toMcpResult(result: ToolResult, approval?: PendingApproval) {
  if (result.status === 'success') {
    const text = result.content ?? JSON.stringify(result.data ?? null);
    const structured = jsonObject(result.data);
    return {
      content: textContent(text),
      ...(structured ? { structuredContent: structured } : {}),
    };
  }
  if (result.status === 'error') {
    return { isError: true, content: textContent(result.error ?? 'Tool error') };
  }
  if (result.status === 'rejected') {
    return { isError: true, content: textContent(result.message ?? 'Request rejected') };
  }
  const payload = pendingPayload(result, approval);
  return { content: textContent(JSON.stringify(payload)), structuredContent: payload };
}

export class LegionMcpEndpoint {
  private readonly sessions = new Map<string, McpSession>();
  private readonly inFlight = new Map<string, Set<() => void>>();

  constructor(private readonly deps: LegionMcpEndpointDeps) {}

  private registerInFlight(key: string, close: () => void): () => void {
    let closers = this.inFlight.get(key);
    if (!closers) {
      closers = new Set();
      this.inFlight.set(key, closers);
    }
    closers.add(close);
    return () => {
      const current = this.inFlight.get(key);
      if (!current) return;
      current.delete(close);
      if (current.size === 0) this.inFlight.delete(key);
    };
  }

  private trackSessionRequests(session: McpSession, body: unknown): Array<() => void> {
    const releases: Array<() => void> = [];
    for (const message of jsonRpcMessages(body)) {
      if (typeof message.method !== 'string') continue;
      const requestId = message.id;
      if (typeof requestId !== 'string' && typeof requestId !== 'number') continue;
      releases.push(
        this.registerInFlight(activeRequestKey(session.sessionId, requestId), () => {
          session.transport.closeSSEStream(requestId);
        }),
      );
    }
    return releases;
  }

  private cancelInFlight(sessionId: string, body: unknown): void {
    for (const message of jsonRpcMessages(body)) {
      if (message.method !== 'notifications/cancelled') continue;
      if (typeof message.params !== 'object' || message.params === null) continue;
      const requestId = (message.params as { requestId?: unknown }).requestId;
      if (typeof requestId !== 'string' && typeof requestId !== 'number') continue;
      const key = activeRequestKey(sessionId, requestId);
      const closers = this.inFlight.get(key);
      if (!closers) continue;
      this.inFlight.delete(key);
      for (const close of [...closers]) close();
    }
  }

  private async authenticate(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{ participant: ParticipantConfig; token: string } | undefined> {
    const authorization = req.headers.authorization;
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    if (token === '') {
      reply.header('WWW-Authenticate', 'Bearer').status(401).send({ error: 'Unauthorized' });
      return undefined;
    }
    const identity = await this.deps.tokens.authenticate(token);
    const participant = identity ? this.deps.collective.get(identity.participantId) : undefined;
    if (
      !identity ||
      !participant ||
      participant.type !== 'external' ||
      (participant.status ?? 'active') !== 'active'
    ) {
      reply.header('WWW-Authenticate', 'Bearer').status(401).send({ error: 'Unauthorized' });
      return undefined;
    }
    return { participant, token };
  }

  async register(app: FastifyInstance): Promise<void> {
    app.addHook('onClose', async () => {
      const sessions = [...this.sessions.values()];
      this.sessions.clear();
      await Promise.all(
        sessions.map((session) => session.transport.close().catch(() => undefined)),
      );
    });

    app.route({
      method: ['GET', 'POST', 'DELETE'],
      url: '/mcp',
      handler: async (req, reply) => {
        const authenticated = await this.authenticate(req, reply);
        if (!authenticated) return;
        const { participant } = authenticated;
        const conversationHeader = headerValue(req.headers['x-legion-conversation-id']);
        const turnHeader = headerValue(req.headers['x-legion-turn-id']);
        if (
          (conversationHeader !== undefined || turnHeader !== undefined) &&
          (!conversationHeader || !turnHeader)
        ) {
          return reply.status(400).send({
            error: 'X-Legion-Conversation-Id and X-Legion-Turn-Id must be sent together',
          });
        }

        const sessionHeader = headerValue(req.headers['mcp-session-id']);
        if (sessionHeader !== undefined) {
          const session = this.sessions.get(sessionHeader);
          if (!session) return reply.status(404).send({ error: 'Session not found' });
          if (
            session.participantId !== participant.id ||
            session.conversationHeader !== conversationHeader ||
            session.turnHeader !== turnHeader
          ) {
            return reply.status(403).send({
              error: 'Session does not belong to the authenticated participant and turn context',
            });
          }
          const releaseInFlight = this.trackSessionRequests(session, req.body);
          this.cancelInFlight(session.sessionId, req.body);
          reply.hijack();
          applySecurityHeaders((name, value) => reply.raw.setHeader(name, value));
          try {
            await session.transport.handleRequest(req.raw, reply.raw, req.body);
          } finally {
            for (const release of releaseInFlight) release();
          }
          return;
        }

        let turn: ExternalTurn | undefined;
        let toolContext: ToolContext;
        if (conversationHeader !== undefined) {
          turn = this.deps.turns.get(turnHeader ?? '');
          if (
            !turn ||
            turn.participantId !== participant.id ||
            turn.conversationId !== conversationHeader
          ) {
            return reply.status(403).send({
              error:
                'Turn context does not belong to the authenticated participant and conversation',
            });
          }
          toolContext = turn.context;
        } else {
          const thread = await this.deps.contextFactory.openConversation('');
          const conversationId = thread?.id ?? createConversationId();
          toolContext = this.deps.contextFactory.build(
            participant,
            this.deps.contextFactory.resolveRoot(participant),
            conversationId,
            thread ?? undefined,
          );
        }

        const server = new Server(
          { name: 'legion', version: '2.0.0' },
          {
            capabilities: { tools: {} },
            instructions: externalMcpInstructions(participant.id),
          },
        );
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: this.deps.gateway.visibleTools(participant).map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
          })),
        }));
        server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
          try {
            if (turn?.paused) {
              return {
                isError: true,
                content: textContent('Turn paused pending approval'),
              };
            }
            const progressToken = request.params._meta?.progressToken;
            let progress = 0;
            const sendProgress = async (message: string) => {
              if (progressToken === undefined) return;
              await extra.sendNotification({
                method: 'notifications/progress',
                params: { progressToken, progress: (progress += 1), message },
              });
            };
            await sendProgress(`starting ${request.params.name}`);
            const result = await this.deps.gateway.call(
              request.params.name,
              request.params.arguments ?? {},
              toolContext,
              {
                signal: extra.signal,
                onProgress: (chunk) => {
                  void sendProgress(chunk.type).catch(() => undefined);
                },
              },
            );
            if (result.status === 'pending_approval' && result.approvalId) {
              const approval = toolContext.pendingApprovalRegistry?.get(result.approvalId);
              if (approval && turn) this.deps.turns.markPending(turn.turnId, approval);
              return toMcpResult(result, approval);
            }
            await sendProgress('completed');
            return toMcpResult(result);
          } catch (error) {
            return {
              isError: true,
              content: textContent(error instanceof Error ? error.message : String(error)),
            };
          }
        });

        let session: McpSession | undefined;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sessionId) => {
            session = {
              sessionId,
              participantId: participant.id,
              conversationHeader,
              turnHeader,
              transport,
            };
            this.sessions.set(sessionId, session);
          },
        });
        transport.onclose = () => {
          if (session && this.sessions.get(session.sessionId) === session) {
            this.sessions.delete(session.sessionId);
          }
        };
        await server.connect(transport);
        reply.hijack();
        applySecurityHeaders((name, value) => reply.raw.setHeader(name, value));
        try {
          await transport.handleRequest(req.raw, reply.raw, req.body);
        } finally {
          if (!session) await server.close().catch(() => undefined);
        }
      },
    });
  }
}
