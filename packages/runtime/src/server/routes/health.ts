import type { FastifyInstance } from 'fastify';

export async function registerHealthRoute(
  app: FastifyInstance,
  deps: { environment: string | null },
): Promise<void> {
  app.get('/api/health', async (_req, reply) => {
    return reply.send({ status: 'ok', environment: deps.environment });
  });
}
