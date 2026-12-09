import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { verifyToken, extractBearerToken } from '../auth.js';
import type { JwtSecret } from '../auth.js';
import type { ConnectorContext, Collective, StreamChunk } from '@legion-collective/core';
import { StreamRegistry } from '@legion-collective/core';
import { applySecurityHeaders } from '../securityHeaders.js';

export interface ExecuteRouteDeps {
  collective: Collective;
  ctx: ConnectorContext;
  jwtSecret: JwtSecret;
  streamRegistry: StreamRegistry;
  sendToStream: (connectionId: string, participantId: string, data: object) => boolean;
}

export async function registerExecuteRoute(
  app: FastifyInstance,
  deps: ExecuteRouteDeps,
): Promise<void> {
  const { collective, ctx, jwtSecret, streamRegistry, sendToStream } = deps;

  // Guarded writes accept 1 MiB of UTF-8; JSON can expand a byte to six bytes.
  // This cap is local to execute and does not change the guarded file byte limit.
  app.post<{
    Body: { tool?: string; args?: unknown; conversationId?: string };
    Querystring: { stream?: string };
  }>('/api/execute', { bodyLimit: 6 * 1024 * 1024 + 32 * 1024 }, async (req, reply) => {
    // ── Auth ─────────────────────────────────────────────────────────────────
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return reply.status(401).send({ error: 'Unauthenticated' });

    let participantId: string;
    try {
      ({ participantId } = await verifyToken(token, jwtSecret));
    } catch {
      return reply.status(401).send({ error: 'Invalid or expired token' });
    }

    if (!collective.get(participantId)) {
      return reply.status(401).send({ error: 'Participant not found' });
    }

    const { tool: toolName, args = {}, conversationId } = req.body ?? {};
    if (!toolName) return reply.status(400).send({ error: 'tool is required' });

    // ── Buffered mode (?stream=false) ────────────────────────────────────────
    if (req.query.stream === 'false') {
      const { result, conversationId: convId } = await ctx.callTool(participantId, toolName, args, {
        conversationId: conversationId ?? '',
        cancelStream: (sid: string) => streamRegistry.cancelForParticipant(sid, participantId),
      });
      return reply.send({ result, conversationId: convId });
    }

    // ── WS streaming mode (X-Stream-Connection header) ────────────────────────
    const connectionId = req.headers['x-stream-connection'] as string | undefined;
    if (connectionId) {
      const streamId = randomUUID();
      const signal = streamRegistry.register(streamId, connectionId, participantId);
      const cancelStream = (sid: string) => streamRegistry.cancelForParticipant(sid, participantId);

      let gen: AsyncGenerator<StreamChunk>;
      let convId: string;
      try {
        ({ gen, conversationId: convId } = await ctx.streamTool(participantId, toolName, args, {
          conversationId: conversationId ?? '',
          signal,
          cancelStream,
        }));
      } catch (err) {
        streamRegistry.cancelForParticipant(streamId, participantId);
        return reply.status(500).send({ error: String(err) });
      }

      // Return streamId immediately; background task routes chunks to WS socket.
      await reply.send({ streamId, conversationId: convId });

      // Background iteration — fire-and-forget, errors silently cleaned up.
      void (async () => {
        let seq = 0;
        try {
          for await (const chunk of gen) {
            const sent = sendToStream(connectionId, participantId, {
              type: 'stream:chunk',
              streamId,
              seq: seq++,
              data: chunk,
            });
            if (!sent) {
              // Socket gone — abort the generator.
              streamRegistry.cancelForParticipant(streamId, participantId);
              break;
            }
            if (chunk.type === 'stream:done' || chunk.type === 'stream:error') break;
          }
        } catch (err) {
          sendToStream(connectionId, participantId, {
            type: 'stream:chunk',
            streamId,
            seq: seq++,
            data: { type: 'stream:error', error: String(err) },
          });
        } finally {
          streamRegistry.cancelForParticipant(streamId, participantId); // no-op if already done
        }
      })();

      return;
    }

    // ── SSE mode (no special header, not stream=false) ────────────────────────
    const controller = new AbortController();
    let disconnected = false;
    const disconnect = () => {
      disconnected = true;
      controller.abort();
    };
    const requestClosed = () => {
      if (req.raw.aborted || !req.raw.complete) disconnect();
    };
    const socket = req.raw.socket;
    req.raw.once('aborted', disconnect);
    req.raw.once('close', requestClosed);
    socket.once('close', disconnect);
    reply.raw.once('close', disconnect);
    const removeDisconnectListeners = () => {
      req.raw.off('aborted', disconnect);
      req.raw.off('close', requestClosed);
      socket.off('close', disconnect);
      reply.raw.off('close', disconnect);
    };

    let gen: AsyncGenerator<StreamChunk>;
    let convId: string;
    try {
      ({ gen, conversationId: convId } = await ctx.streamTool(participantId, toolName, args, {
        conversationId: conversationId ?? '',
        signal: controller.signal,
      }));
    } catch (err) {
      removeDisconnectListeners();
      controller.abort();
      if (disconnected) {
        reply.hijack();
        return;
      }
      return reply.status(500).send({ error: String(err) });
    }

    if (disconnected) {
      removeDisconnectListeners();
      try {
        await gen.return(undefined);
      } catch {
        // Client is gone; cleanup failure cannot be reported.
      }
      reply.hijack();
      return;
    }

    // SSE hijacks the response, so Fastify's onSend hook never runs — set the
    // security headers directly on the raw response before writing the head.
    applySecurityHeaders((name, value) => reply.raw.setHeader(name, value));
    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.writeHead(200);

    // First event carries conversationId
    let seq = 0;
    const write = (data: object): boolean => {
      if (disconnected || reply.raw.destroyed || reply.raw.writableEnded) return false;
      try {
        reply.raw.write(`data: ${JSON.stringify({ seq: seq++, data })}\n\n`);
        return true;
      } catch {
        disconnect();
        return false;
      }
    };

    write({ type: 'stream:start', conversationId: convId });

    try {
      while (!disconnected) {
        const result = await gen.next();
        if (result.done) break;
        const chunk = result.value;
        if (!write(chunk)) break;
        if (chunk.type === 'stream:done' || chunk.type === 'stream:error') break;
      }
    } catch (err) {
      if (!disconnected) write({ type: 'stream:error', error: String(err) });
    } finally {
      controller.abort();
      removeDisconnectListeners();
      try {
        await gen.return(undefined);
      } catch (err) {
        if (!disconnected) write({ type: 'stream:error', error: String(err) });
      } finally {
        if (!disconnected && !reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    }

    reply.hijack();
  });
}
