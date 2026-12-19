import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECURITY_HEADERS, WebConnector } from './WebConnector.js';
import type { WebConnectorDeps } from './WebConnector.js';
import { signToken, verifyToken } from './auth.js';
import type { ConnectorContext } from '@legion-collective/core';
import type { ToolResult } from '@legion-collective/core';
import { MemoryStorage } from '@legion-collective/core';
import { Collective } from '@legion-collective/core';
import { EventBus } from '@legion-collective/core';
import { FileCredentialStore } from '@legion-collective/core';

vi.mock('./auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./auth.js')>();
  return { ...actual, verifyToken: vi.fn(actual.verifyToken) };
});

// ── Test helpers ─────────────────────────────────────────────────────────────

async function makeCollective() {
  const storage = new MemoryStorage();
  await storage.writeJson('collective/participants/op-1.json', {
    id: 'op-1',
    name: 'Operator',
    type: 'user',
    tools: { list_participants: 'auto' },
    operator: true,
    protected: true,
    status: 'active',
    identities: [{ connector: 'web', externalId: 'op-1' }],
  });
  return Collective.load(storage);
}

function makeCredentials(storage: MemoryStorage) {
  return new FileCredentialStore(storage);
}

function makeConnectorContext(
  toolResult: ToolResult = { status: 'success', data: 'ok' },
): ConnectorContext {
  return {
    submit: vi.fn().mockResolvedValue({ status: 'success', conversationId: 'conv-1' }),
    callTool: vi.fn().mockResolvedValue({ result: toolResult, conversationId: 'conv-test' }),
    streamTool: vi.fn().mockResolvedValue({
      gen: (async function* () {
        yield { type: 'stream:done', result: toolResult };
      })(),
      conversationId: 'conv-test',
    }),
    registry: {
      setActive: vi.fn(),
      clearActive: vi.fn(),
      register: vi.fn(),
      deregister: vi.fn(),
      get: vi.fn(),
      getAll: vi.fn().mockReturnValue([]),
      getActiveConnectors: vi.fn().mockReturnValue([]),
    } as any,
  };
}

async function makeConnector(
  opts: {
    toolResult?: ToolResult;
    webDistPath?: string;
    environment?: string | null;
    mcp?: WebConnectorDeps['mcp'];
  } = {},
) {
  const storage = new MemoryStorage();
  const collective = await makeCollective();
  const credentials = makeCredentials(storage);
  const eventBus = new EventBus();
  await credentials.setCredential('op-1', 'hunter2');

  const connector = new WebConnector({
    collective,
    credentials,
    eventBus,
    serverConfig: { port: 0 },
    webDistPath: opts.webDistPath,
    environment: opts.environment ?? null,
    mcp: opts.mcp,
  });

  const ctx = makeConnectorContext(opts.toolResult);
  await connector.start(ctx);

  return { connector, ctx, collective, credentials, eventBus };
}

// Helper: call app.inject() through the connector's internal Fastify instance.
async function inject(
  connector: WebConnector,
  opts: Parameters<ReturnType<typeof Fastify>['inject']>[0],
) {
  return (connector as any).app!.inject(opts);
}

/**
 * Send a raw HTTP GET whose request-target is used verbatim. Needed for
 * absolute-form targets, which light-my-request/inject normalises away.
 */
async function rawGet(
  connector: WebConnector,
  path: string,
): Promise<{
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}> {
  const app = (connector as any).app as ReturnType<typeof Fastify>;
  const address = app.server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: address.port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.once('error', reject);
    req.end();
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('WebConnector: GET /api/health', () => {
  afterEach(async () => {
    // cleanup handled per-test
  });

  it('returns { status: "ok", environment: null }', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, { method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: 'ok', environment: null });
    await connector.stop();
  });
});

describe('WebConnector: environment exposure', () => {
  it('returns the environment from /api/health', async () => {
    const { connector } = await makeConnector({ environment: 'dev' });
    const res = await inject(connector, { method: 'GET', url: '/api/health' });
    expect(JSON.parse(res.body)).toEqual({ status: 'ok', environment: 'dev' });
    await connector.stop();
  });

  it('returns null when no environment is selected', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, { method: 'GET', url: '/api/health' });
    expect(JSON.parse(res.body)).toEqual({ status: 'ok', environment: null });
    await connector.stop();
  });

  it('returns the environment from /api/auth/me', async () => {
    const { connector } = await makeConnector({ environment: 'prod' });
    const loginRes = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    const { token } = JSON.parse(loginRes.body) as { token: string };
    const meRes = await inject(connector, {
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(JSON.parse(meRes.body).environment).toBe('prod');
    await connector.stop();
  });
});

describe('WebConnector: POST /api/auth/login', () => {
  it('returns 400 when name or password is missing', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator' },
    });
    expect(res.statusCode).toBe(400);
    await connector.stop();
  });

  it('returns 401 for unknown participant name', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Ghost', password: 'x' },
    });
    expect(res.statusCode).toBe(401);
    await connector.stop();
  });

  it('returns 401 for wrong password', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'wrong' },
    });
    expect(res.statusCode).toBe(401);
    await connector.stop();
  });

  it('returns 200 and a JWT token on success', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(typeof body.token).toBe('string');
    expect(body.token.split('.').length).toBe(3);
    expect(body.participantId).toBe('op-1');
    await connector.stop();
  });

  it('returns 429 after five failed attempts from the same IP', async () => {
    const { connector } = await makeConnector();
    for (let i = 0; i < 5; i += 1) {
      const res = await inject(connector, {
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'Operator', password: 'wrong' },
      });
      expect(res.statusCode).toBe(401);
    }

    const blocked = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    expect(blocked.statusCode).toBe(429);
    expect(JSON.parse(blocked.body)).toEqual({
      error: 'Too many login attempts. Try again later.',
    });
    const retryAfter = Number(blocked.headers['retry-after']);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    await connector.stop();
  });

  it('resets failed attempts after a successful login', async () => {
    const { connector } = await makeConnector();
    const attempt = (password: string) =>
      inject(connector, {
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'Operator', password },
      });

    for (let i = 0; i < 4; i += 1) {
      expect((await attempt('wrong')).statusCode).toBe(401);
    }
    expect((await attempt('hunter2')).statusCode).toBe(200);

    // The counter was reset, so five more failures are allowed before blocking.
    for (let i = 0; i < 5; i += 1) {
      expect((await attempt('wrong')).statusCode).toBe(401);
    }
    expect((await attempt('hunter2')).statusCode).toBe(429);
    await connector.stop();
  });

  it('does not count malformed login requests against the limit', async () => {
    const { connector } = await makeConnector();
    for (let i = 0; i < 5; i += 1) {
      const res = await inject(connector, {
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'Operator' },
      });
      expect(res.statusCode).toBe(400);
    }

    const res = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'wrong' },
    });
    expect(res.statusCode).toBe(401);
    await connector.stop();
  });
});

describe('WebConnector: security headers', () => {
  it('exports the expected header values', () => {
    expect(SECURITY_HEADERS).toEqual({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; font-src 'self' data:",
    });
  });

  it('applies the headers to API responses', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, { method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(res.headers[name.toLowerCase()]).toBe(value);
    }
    await connector.stop();
  });

  it('applies the headers to error and not-found responses', async () => {
    const { connector } = await makeConnector();
    const unauthorized = await inject(connector, { method: 'GET', url: '/api/auth/me' });
    expect(unauthorized.statusCode).toBe(401);

    const notFound = await inject(connector, { method: 'GET', url: '/api/does-not-exist' });
    expect(notFound.statusCode).toBe(404);

    for (const res of [unauthorized, notFound]) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(res.headers[name.toLowerCase()]).toBe(value);
      }
    }
    await connector.stop();
  });

  it('applies the headers to the SPA fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legion-webdist-'));
    writeFileSync(join(dir, 'index.html'), '<html>spa-shell</html>');
    try {
      const { connector } = await makeConnector({ webDistPath: dir });
      const res = await inject(connector, { method: 'GET', url: '/chat/123' });
      expect(res.statusCode).toBe(200);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(res.headers[name.toLowerCase()]).toBe(value);
      }
      await connector.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('WebConnector: optional MCP endpoint', () => {
  it('mounts an optional MCP endpoint on the existing HTTP listener', async () => {
    const mcp = {
      register: vi.fn(async (app: import('fastify').FastifyInstance) => {
        app.get('/mcp', async () => ({ ok: true }));
      }),
    };
    const { connector } = await makeConnector({ mcp });
    try {
      const res = await inject(connector, { method: 'GET', url: '/mcp' });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true });
      expect(mcp.register).toHaveBeenCalledOnce();
    } finally {
      await connector.stop();
    }
  });
});

describe('WebConnector: GET /api/auth/me', () => {
  it('returns 401 when no Authorization header is present', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, { method: 'GET', url: '/api/auth/me' });
    expect(res.statusCode).toBe(401);
    await connector.stop();
  });

  it('returns 401 for an invalid token', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, {
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: 'Bearer invalid.token.here' },
    });
    expect(res.statusCode).toBe(401);
    await connector.stop();
  });

  it('returns 200 + participant info for a valid token', async () => {
    const { connector } = await makeConnector();
    const loginRes = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    const { token } = JSON.parse(loginRes.body) as { token: string };

    const meRes = await inject(connector, {
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(meRes.statusCode).toBe(200);
    const body = JSON.parse(meRes.body);
    expect(body.id).toBe('op-1');
    expect(body.name).toBe('Operator');
    await connector.stop();
  });
});

describe('WebConnector: POST /api/execute', () => {
  it('returns 401 when unauthenticated', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, {
      method: 'POST',
      url: '/api/execute',
      payload: { tool: 'list_participants', args: {} },
    });
    expect(res.statusCode).toBe(401);
    await connector.stop();
  });

  it('passes a cancelStream callback to buffered tool calls', async () => {
    const { connector, ctx } = await makeConnector();
    const loginRes = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    const { token } = JSON.parse(loginRes.body) as { token: string };
    const res = await inject(connector, {
      method: 'POST',
      url: '/api/execute?stream=false',
      headers: { authorization: `Bearer ${token}` },
      payload: { tool: 'cancel_stream', args: { streamId: 'sid-1' } },
    });
    expect(res.statusCode).toBe(200);
    expect(ctx.callTool).toHaveBeenCalledWith(
      'op-1',
      'cancel_stream',
      { streamId: 'sid-1' },
      expect.objectContaining({ cancelStream: expect.any(Function) }),
    );
    await connector.stop();
  });

  it('returns 400 when tool name is missing', async () => {
    const { connector } = await makeConnector();
    const loginRes = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    const { token } = JSON.parse(loginRes.body) as { token: string };
    const res = await inject(connector, {
      method: 'POST',
      url: '/api/execute',
      headers: { authorization: `Bearer ${token}` },
      payload: { args: {} },
    });
    expect(res.statusCode).toBe(400);
    await connector.stop();
  });

  it('returns 200 + result on success', async () => {
    const { connector } = await makeConnector();
    const loginRes = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    const { token } = JSON.parse(loginRes.body) as { token: string };
    const res = await inject(connector, {
      method: 'POST',
      url: '/api/execute?stream=false',
      headers: { authorization: `Bearer ${token}` },
      payload: { tool: 'list_participants', args: {} },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.result).toBeDefined();
    expect(body.conversationId).toBe('conv-test');
    await connector.stop();
  });

  it('returns conversationId even when not supplied in request', async () => {
    const { connector } = await makeConnector();
    const loginRes = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    const { token } = JSON.parse(loginRes.body) as { token: string };
    const res = await inject(connector, {
      method: 'POST',
      url: '/api/execute?stream=false',
      headers: { authorization: `Bearer ${token}` },
      payload: { tool: 'list_participants' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(typeof body.conversationId).toBe('string');
    await connector.stop();
  });

  it('aborts and closes an SSE generator when the client disconnects', async () => {
    const { connector, ctx } = await makeConnector();
    const loginRes = await inject(connector, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'Operator', password: 'hunter2' },
    });
    const { token } = JSON.parse(loginRes.body) as { token: string };
    let signal: AbortSignal | undefined;
    let finishNext: (() => void) | undefined;
    const generator = {
      next: vi.fn(
        () =>
          new Promise<IteratorResult<never>>((resolve) => {
            finishNext = () => resolve({ done: true, value: undefined });
          }),
      ),
      return: vi.fn(async () => ({ done: true, value: undefined }) as IteratorResult<never>),
      throw: vi.fn(),
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    vi.mocked(ctx.streamTool).mockImplementation(async (_participantId, _tool, _args, opts) => {
      signal = opts?.signal;
      return { gen: generator, conversationId: 'conv-test' };
    });
    const app = (connector as any).app as ReturnType<typeof Fastify>;
    const address = app.server.address() as AddressInfo;

    await new Promise<void>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: address.port,
          path: '/api/execute',
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
        },
        (res) => {
          res.once('data', () => res.destroy());
          res.once('close', resolve);
        },
      );
      req.once('error', reject);
      req.end(JSON.stringify({ tool: 'watch_conversations', args: {} }));
    });

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    finishNext?.();
    await vi.waitFor(() => expect(generator.return).toHaveBeenCalledTimes(1));
    await connector.stop();
  });
});

describe('WebConnector: POST /api/auth/logout', () => {
  it('returns 200 (JWT is stateless; acknowledgement only)', async () => {
    const { connector } = await makeConnector();
    const res = await inject(connector, { method: 'POST', url: '/api/auth/logout' });
    expect(res.statusCode).toBe(200);
    await connector.stop();
  });
});

describe('WebConnector: SPA fallback', () => {
  it('returns JSON 404 for unknown /api routes and serves index.html otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legion-webdist-'));
    writeFileSync(join(dir, 'index.html'), '<html>spa-shell</html>');
    try {
      const { connector } = await makeConnector({ webDistPath: dir });

      const apiRes = await inject(connector, { method: 'GET', url: '/api/does-not-exist' });
      expect(apiRes.statusCode).toBe(404);
      expect(JSON.parse(apiRes.body)).toEqual({ error: 'Not found' });

      for (const url of ['/api', '/api?x=1']) {
        const bareApiRes = await inject(connector, { method: 'GET', url });
        expect(bareApiRes.statusCode).toBe(404);
        expect(JSON.parse(bareApiRes.body)).toEqual({ error: 'Not found' });
      }

      const spaRes = await inject(connector, { method: 'GET', url: '/chat/123' });
      expect(spaRes.statusCode).toBe(200);
      expect(spaRes.body).toContain('spa-shell');

      await connector.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks hashed assets as immutable but leaves the SPA shell uncached', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legion-webdist-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<html>spa-shell</html>');
    writeFileSync(join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
    try {
      const { connector } = await makeConnector({ webDistPath: dir });

      const asset = await inject(connector, { method: 'GET', url: '/assets/app-abc123.js' });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');

      // A missing asset must not fall through to the SPA shell or inherit the
      // immutable cache header.
      const missing = await inject(connector, { method: 'GET', url: '/assets/missing.js' });
      expect(missing.statusCode).toBe(404);
      expect(missing.headers['cache-control']).not.toBe('public, max-age=31536000, immutable');

      const spa = await inject(connector, { method: 'GET', url: '/chat/123' });
      expect(spa.statusCode).toBe(200);
      // The shell must never be cached as immutable: deploys would go stale.
      expect(spa.headers['cache-control']).not.toBe('public, max-age=31536000, immutable');

      const api = await inject(connector, { method: 'GET', url: '/api/health' });
      expect(api.headers['cache-control']).not.toBe('public, max-age=31536000, immutable');

      await connector.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves the SPA for malformed targets and keeps API 404s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legion-webdist-'));
    writeFileSync(join(dir, 'index.html'), '<html>spa-shell</html>');
    try {
      const { connector } = await makeConnector({ webDistPath: dir });

      // `new URL(req.url, base)` throws on scheme-relative targets; the fallback
      // must degrade to the SPA rather than a 500.
      for (const url of ['//', '///']) {
        const res = await inject(connector, { method: 'GET', url });
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain('spa-shell');
      }

      const apiRes = await inject(connector, { method: 'GET', url: '/api/does-not-exist' });
      expect(apiRes.statusCode).toBe(404);
      expect(JSON.parse(apiRes.body)).toEqual({ error: 'Not found' });

      await connector.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles absolute-form request targets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legion-webdist-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<html>spa-shell</html>');
    writeFileSync(join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
    try {
      const { connector } = await makeConnector({ webDistPath: dir });

      // Proxies may forward absolute-form targets; the pathname, not the full
      // URL, decides between an API 404, an immutable asset and the SPA fallback.
      const apiRes = await rawGet(connector, 'http://example.com/api/does-not-exist');
      expect(apiRes.statusCode).toBe(404);
      expect(JSON.parse(apiRes.body)).toEqual({ error: 'Not found' });

      const assetRes = await rawGet(connector, 'http://example.com/assets/app-abc123.js');
      expect(assetRes.statusCode).toBe(200);
      expect(assetRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');

      const spaRes = await rawGet(connector, 'http://example.com/chat/123');
      expect(spaRes.statusCode).toBe(200);
      expect(spaRes.body).toContain('spa-shell');

      await connector.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('WebConnector: WebSocket auth', () => {
  it('ignores a second auth frame while the first is still pending', async () => {
    const storage = new MemoryStorage();
    const collective = await makeCollective();
    const credentials = makeCredentials(storage);
    const connector = new WebConnector({
      collective,
      credentials,
      eventBus: new EventBus(),
      serverConfig: { port: 0 },
    });
    const ctx = makeConnectorContext();
    const secret = (connector as any).jwtSecret as Uint8Array;
    const { token } = await signToken('op-1', secret);

    let resolveVerify!: (value: { participantId: string }) => void;
    const verifyPending = new Promise<{ participantId: string }>((resolve) => {
      resolveVerify = resolve;
    });
    vi.mocked(verifyToken).mockClear();
    vi.mocked(verifyToken).mockReturnValueOnce(verifyPending);

    const handlers: Record<string, (arg?: unknown) => void> = {};
    const sent: string[] = [];
    let resolveConnected!: () => void;
    const connected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    const socket = {
      readyState: 1,
      send: (data: string) => {
        sent.push(data);
        if ((JSON.parse(data) as { type?: string }).type === 'connected') resolveConnected();
      },
      close: vi.fn(),
      on: (event: string, cb: (arg?: unknown) => void) => {
        handlers[event] = cb;
      },
    };
    (connector as any).handleWebSocket(socket, ctx);

    handlers.message(Buffer.from(JSON.stringify({ type: 'auth', token })));
    handlers.message(Buffer.from(JSON.stringify({ type: 'auth', token })));
    // The second frame must be ignored while the first verification is pending.
    expect(verifyToken).toHaveBeenCalledTimes(1);

    resolveVerify({ participantId: 'op-1' });
    await connected;

    const frames = sent.map((raw) => JSON.parse(raw) as { type: string });
    expect(frames.filter((frame) => frame.type === 'connected')).toHaveLength(1);
    expect(ctx.registry.setActive).toHaveBeenCalledTimes(1);

    handlers.close();
    await connector.stop();
  });
});

describe('WebConnector: deliver()', () => {
  it('reports accepted when the recipient has no active connections', async () => {
    const { connector } = await makeConnector();
    await expect(
      connector.deliver({
        id: 'm1',
        conversationId: 'c1',
        senderId: 'agent-1',
        recipientId: 'op-1',
        content: 'hello',
        timestamp: new Date().toISOString(),
      }),
    ).resolves.toEqual({ status: 'accepted' });
    await connector.stop();
  });

  it('reports delivered when it sends to an open socket', async () => {
    const { connector } = await makeConnector();
    const sent: string[] = [];
    const fakeSocket = {
      readyState: 1,
      send: (data: string) => {
        sent.push(data);
      },
    };
    (connector as any).connections.set('op-1', new Set([fakeSocket]));

    await expect(
      connector.deliver({
        id: 'm1',
        conversationId: 'c1',
        senderId: 'agent-1',
        recipientId: 'op-1',
        content: 'hi',
        timestamp: new Date().toISOString(),
      }),
    ).resolves.toEqual({ status: 'delivered' });

    expect(sent).toHaveLength(1);
    const msg = JSON.parse(sent[0]) as { type: string };
    expect(msg.type).toBe('message');
    await connector.stop();
  });

  it('reports accepted when every socket is closed', async () => {
    const { connector } = await makeConnector();
    const sent: string[] = [];
    const closedSocket = {
      readyState: 3,
      send: (data: string) => {
        sent.push(data);
      },
    };
    (connector as any).connections.set('op-1', new Set([closedSocket]));

    await expect(
      connector.deliver({
        id: 'm1',
        conversationId: 'c1',
        senderId: 'agent-1',
        recipientId: 'op-1',
        content: 'hi',
        timestamp: new Date().toISOString(),
      }),
    ).resolves.toEqual({ status: 'accepted' });
    expect(sent).toHaveLength(0);
    await connector.stop();
  });

  it('reports failed when a socket send throws', async () => {
    const { connector } = await makeConnector();
    const throwingSocket = {
      readyState: 1,
      send: () => {
        throw new Error('socket closed');
      },
    };
    (connector as any).connections.set('op-1', new Set([throwingSocket]));

    await expect(
      connector.deliver({
        id: 'm1',
        conversationId: 'c1',
        senderId: 'agent-1',
        recipientId: 'op-1',
        content: 'hi',
        timestamp: new Date().toISOString(),
      }),
    ).resolves.toEqual({ status: 'failed', reason: 'socket closed' });
    await connector.stop();
  });

  it('reports deliverability from the web identity', async () => {
    const { connector } = await makeConnector();
    expect(connector.canDeliver('op-1')).toBe(true);
    expect(connector.canDeliver('nobody')).toBe(false);
    (connector as any).connections.set('no-identity', new Set([{}]));
    expect(connector.canDeliver('no-identity')).toBe(true);
    (connector as any).connections.delete('no-identity');
    await connector.stop();
  });
});

it.runIf(process.platform === 'linux')(
  'enforces scoped file access on the real authenticated execute path',
  async () => {
    const launch = mkdtempSync(join(tmpdir(), 'legion-file-launch-'));
    const workspaceRoot = join(launch, 'isolated-files');
    const otherRoot = join(launch, 'other-files');
    const configDir = join(launch, '.legion');
    mkdirSync(join(workspaceRoot, '.legion-files-stage'), { recursive: true, mode: 0o700 });
    mkdirSync(otherRoot);
    writeFileSync(join(otherRoot, 'outside'), 'other');
    mkdirSync(configDir);
    writeFileSync(join(workspaceRoot, 'allowed'), 'first');
    writeFileSync(join(workspaceRoot, 'denied'), 'second');
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ version: '2', server: { port: 0, host: '127.0.0.1' } }),
    );
    vi.stubEnv('HOME', launch);
    vi.stubEnv('LEGION_BOOTSTRAP_PASSWORD', 'fixture-password');
    vi.stubEnv('LEGION_GUARDED_FILE_ROOTS', JSON.stringify([workspaceRoot]));
    vi.resetModules();
    let running: { stop: () => Promise<void> } | undefined;
    try {
      const { LegionProcess } = await import('../LegionProcess.js');
      const legion = await LegionProcess.start(launch);
      running = legion;
      const connector = legion.connectors.get('web') as WebConnector;
      const login = await inject(connector, {
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'Operator', password: 'fixture-password' },
      });
      expect(login.statusCode).toBe(200);
      const { token } = JSON.parse(login.body) as { token: string };
      const call = async (tool: string, args: unknown, auth = token) => {
        const response = await inject(connector, {
          method: 'POST',
          url: '/api/execute?stream=false',
          headers: { authorization: `Bearer ${auth}` },
          payload: { tool, args },
        });
        return JSON.parse(response.body).result;
      };
      expect(await call('file_rename', { path: 'allowed', destination: 'denied' })).toMatchObject({
        status: 'error',
        error: 'hidden',
      });
      const root = join(configDir, 'collective', 'participants');
      // Reload with installed scoped grants; retain the bootstrap fixture above to check default denial.
      await running.stop();
      running = undefined;
      const config = {
        id: 'operator',
        name: 'Operator',
        type: 'user',
        identities: [{ connector: 'web', externalId: 'operator' }],
        status: 'active',
        operator: true,
        protected: true,
        workspaceRoot,
        tools: {
          file_list: 'auto',
          file_rename: {
            policy: 'auto',
            scope: {
              path: { enum: ['allowed'], required: true },
              destination: { enum: ['new'], required: true },
            },
          },
        },
      };
      writeFileSync(join(root, 'operator.json'), JSON.stringify(config));
      const next = await LegionProcess.start(launch);
      running = next;
      const web = next.connectors.get('web') as WebConnector;
      const signedIn = await inject(web, {
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'Operator', password: 'fixture-password' },
      });
      expect(signedIn.statusCode).toBe(200);
      const nextToken = JSON.parse(signedIn.body).token;
      const exe = async (tool: string, args: unknown) =>
        JSON.parse(
          (
            await inject(web, {
              method: 'POST',
              url: '/api/execute?stream=false',
              headers: { authorization: `Bearer ${nextToken}` },
              payload: { tool, args },
            })
          ).body,
        ).result;
      expect(await exe('file_read', { path: 'allowed', mode: 'exact' })).toMatchObject({
        status: 'error',
        error: 'hidden',
      });
      const listed = await exe('file_list', {
        path: '.',
        mode: 'guarded',
        workspaceRoot: otherRoot,
      });
      expect(listed).toMatchObject({
        status: 'success',
        data: { entries: expect.arrayContaining([expect.objectContaining({ name: 'allowed' })]) },
      });
      expect(
        (listed.data as { entries: { name: string }[] }).entries.map((entry) => entry.name),
      ).not.toContain('outside');
      expect(await exe('file_rename', { path: 'denied', destination: 'new' })).toMatchObject({
        status: 'error',
        error: expect.stringContaining('file_rename.path'),
      });
      expect(await exe('file_rename', { path: 'allowed', destination: 'denied' })).toMatchObject({
        status: 'error',
        error: expect.stringContaining('file_rename.destination'),
      });
      expect(readFileSync(join(workspaceRoot, 'allowed'), 'utf8')).toBe('first');
      expect(readFileSync(join(workspaceRoot, 'denied'), 'utf8')).toBe('second');
      expect(await exe('file_rename', { path: 'allowed', destination: 'new' })).toMatchObject({
        status: 'success',
      });
      expect(readFileSync(join(workspaceRoot, 'new'), 'utf8')).toBe('first');
    } finally {
      await running?.stop();
      vi.unstubAllEnvs();
      rmSync(launch, { recursive: true, force: true });
    }
  },
);
