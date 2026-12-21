import { chmod, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostHarnessProcessRunner } from './HostHarnessProcessRunner.js';
import { OpenCodeHarnessAdapter } from './OpenCodeHarnessAdapter.js';
import type { ExternalConfig } from '@legion-collective/types';
import type {
  HarnessProcessRunner,
  HarnessProcessSpec,
  HarnessTurnRequest,
} from '@legion-collective/core';

async function fixture(dir: string, body: string): Promise<string> {
  const path = join(dir, 'fake-opencode.mjs');
  await writeFile(path, `#!/usr/bin/env node\n${body}`, 'utf8');
  await chmod(path, 0o755);
  return path;
}

const request = (command: string): HarnessTurnRequest => ({
  participant: {
    id: 'ext-1',
    name: 'Ext',
    type: 'external',
    tools: {},
    harness: { adapter: 'opencode', command, model: 'provider/model', timeoutMs: 5000 },
  } as ExternalConfig,
  conversationId: 'conv-1',
  sessionId: 'ses_old',
  prompt: 'hello',
  cwd: process.cwd(),
  mcp: {
    url: 'http://127.0.0.1:3000/mcp',
    token: 'secret-token',
    conversationId: 'conv-1',
    turnId: 'turn-1',
  },
  signal: new AbortController().signal,
});

describe('OpenCodeHarnessAdapter', () => {
  it('injects private MCP config, resumes sessions, parses output/usage, and deletes config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opencode-fixture-'));
    const observe = join(dir, 'observe.json');
    try {
      const command = await fixture(
        dir,
        `
        import fs from 'node:fs';
        const args = process.argv.slice(2);
        const configPath = process.env.OPENCODE_CONFIG;
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const mode = fs.statSync(configPath).mode & 0o777;
        fs.writeFileSync(${JSON.stringify(observe)}, JSON.stringify({ args, configPath, config, mode, argv: args }));
        console.log(JSON.stringify({ type: 'text', sessionID: 'ses_new', part: { type: 'text', text: 'opencode reply' } }));
        console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_new', part: { type: 'step-finish', tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.01 } }));
      `,
      );
      const adapter = new OpenCodeHarnessAdapter(new HostHarnessProcessRunner());
      const result = await adapter.run(request(command));
      expect(result).toEqual({
        text: 'opencode reply',
        sessionId: 'ses_new',
        usage: {
          input: 10,
          output: 2,
          reasoning: 0,
          cache: { read: 0, write: 0 },
          cost: 0.01,
          modelId: 'model',
          providerId: 'provider',
        },
      });
      const seen = JSON.parse(await readFile(observe, 'utf8')) as {
        args: string[];
        configPath: string;
        config: any;
        mode: number;
      };
      expect(seen.args).toContain('--session');
      expect(seen.args).toContain('ses_old');
      expect(seen.args).not.toContain('--prompt');
      expect(seen.args[seen.args.length - 1]).toBe('hello');
      expect(seen.mode).toBe(0o600);
      expect(seen.config.mcp.servers.legion.url).toBe('http://127.0.0.1:3000/mcp');
      expect(seen.config.mcp.servers.legion.oauth).toBe(false);
      expect(seen.config.mcp.servers.legion.headers.Authorization).toBe('Bearer secret-token');
      expect(seen.config.mcp.servers.legion.headers['X-Legion-Conversation-Id']).toBe('conv-1');
      expect(seen.config.mcp.servers.legion.headers['X-Legion-Turn-Id']).toBe('turn-1');
      expect(seen.args.join(' ')).not.toContain('secret-token');
      await expect(access(seen.configPath)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('uses a configured MCP server name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opencode-fixture-'));
    const observe = join(dir, 'observe.json');
    try {
      const command = await fixture(
        dir,
        `
        import fs from 'node:fs';
        const config = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, 'utf8'));
        fs.writeFileSync(${JSON.stringify(observe)}, JSON.stringify(config));
        console.log(JSON.stringify({ type: 'text', sessionID: 'ses_new', part: { type: 'text', text: 'ok' } }));
      `,
      );
      const adapter = new OpenCodeHarnessAdapter(new HostHarnessProcessRunner());
      const req = request(command);
      req.participant.harness.mcp = { serverName: 'tools' };
      await adapter.run(req);
      const config = JSON.parse(await readFile(observe, 'utf8')) as {
        mcp: { servers: Record<string, unknown> };
      };
      expect(Object.keys(config.mcp.servers)).toEqual(['tools']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects systemPrompt configuration when injection is unsupported', () => {
    const adapter = new OpenCodeHarnessAdapter(new HostHarnessProcessRunner());
    expect(() =>
      adapter.validateConfig({
        adapter: 'opencode',
        systemPrompt: 'Be concise.',
      }),
    ).toThrow(/does not support systemPrompt/);
  });

  it('maps a missing session to session_not_found', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opencode-fixture-'));
    try {
      const command = await fixture(
        dir,
        `console.error('Session not found: ses_old'); process.exit(1);`,
      );
      const adapter = new OpenCodeHarnessAdapter(new HostHarnessProcessRunner());
      await expect(adapter.run(request(command))).rejects.toMatchObject({
        failure: 'session_not_found',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('forwards maxOutputBytes to the process runner', async () => {
    const specs: HarnessProcessSpec[] = [];
    const runner: HarnessProcessRunner = {
      async run(spec) {
        specs.push(spec);
        return {
          exitCode: 0,
          signal: null,
          stdout: `${JSON.stringify({ type: 'text', sessionID: 'ses_new', part: { type: 'text', text: 'ok' } })}\n`,
          stderr: '',
          timedOut: false,
          aborted: false,
          outputLimitExceeded: false,
        };
      },
    };
    const adapter = new OpenCodeHarnessAdapter(runner);
    const req = request('opencode');
    req.participant.harness.options = { maxOutputBytes: 128 * 1024 * 1024 };
    await adapter.run(req);
    expect(specs).toHaveLength(1);
    expect(specs[0].maxOutputBytes).toBe(128 * 1024 * 1024);
  });

  it.each([0, -1, 1.5, '1024', null, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid maxOutputBytes option %p',
    (value) => {
      const adapter = new OpenCodeHarnessAdapter(new HostHarnessProcessRunner());
      expect(() =>
        adapter.validateConfig({
          adapter: 'opencode',
          options: { maxOutputBytes: value },
        }),
      ).toThrow(/maxOutputBytes must be a positive integer/);
    },
  );

  it('redacts the MCP token from process failure detail', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opencode-fixture-'));
    try {
      const command = await fixture(dir, `console.error('failure secret-token'); process.exit(1);`);
      const adapter = new OpenCodeHarnessAdapter(new HostHarnessProcessRunner());
      await expect(adapter.run(request(command))).rejects.toMatchObject({
        failure: 'process_failed',
        message: expect.stringContaining('[redacted]'),
      });
      await expect(adapter.run(request(command))).rejects.not.toMatchObject({
        message: expect.stringContaining('secret-token'),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
