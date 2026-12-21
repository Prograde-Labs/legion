import { chmod, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostHarnessProcessRunner } from './HostHarnessProcessRunner.js';
import { ClaudeCodeHarnessAdapter } from './ClaudeCodeHarnessAdapter.js';
import type { ExternalConfig } from '@legion-collective/types';
import type {
  HarnessProcessRunner,
  HarnessProcessSpec,
  HarnessTurnRequest,
} from '@legion-collective/core';

async function fixture(dir: string, body: string): Promise<string> {
  const path = join(dir, 'fake-claude.mjs');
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
    harness: { adapter: 'claude-code', command, model: 'sonnet', timeoutMs: 5000 },
  } as ExternalConfig,
  conversationId: 'conv-1',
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

describe('ClaudeCodeHarnessAdapter', () => {
  it('writes a private --mcp-config, parses stream-json, and deletes config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-fixture-'));
    const observe = join(dir, 'observe.json');
    try {
      const command = await fixture(
        dir,
        `
        import fs from 'node:fs';
        const args = process.argv.slice(2);
        const i = args.indexOf('--mcp-config');
        const configPath = args[i + 1];
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const mode = fs.statSync(configPath).mode & 0o777;
        fs.writeFileSync(${JSON.stringify(observe)}, JSON.stringify({ args, configPath, config, mode }));
        console.log(JSON.stringify({ type: 'system', session_id: 'claude-session' }));
        console.log(JSON.stringify({ type: 'result', session_id: 'claude-session', result: 'claude reply', is_error: false, usage: { input_tokens: 9, output_tokens: 3 }, total_cost_usd: 0.02 }));
      `,
      );
      const adapter = new ClaudeCodeHarnessAdapter(new HostHarnessProcessRunner());
      const result = await adapter.run(request(command));
      expect(result).toEqual({
        text: 'claude reply',
        sessionId: 'claude-session',
        usage: {
          input: 9,
          output: 3,
          reasoning: 0,
          cache: { read: 0, write: 0 },
          cost: 0.02,
          modelId: 'sonnet',
          providerId: 'anthropic',
        },
      });
      const seen = JSON.parse(await readFile(observe, 'utf8')) as {
        args: string[];
        configPath: string;
        config: any;
        mode: number;
      };
      expect(seen.args).toContain('--mcp-config');
      expect(seen.args).toContain('--output-format');
      expect(seen.args).toContain('stream-json');
      expect(seen.args).toContain('--allowedTools');
      expect(seen.args).toContain('mcp__legion__*');
      expect(seen.mode).toBe(0o600);
      expect(seen.config.mcpServers.legion.url).toBe('http://127.0.0.1:3000/mcp');
      expect(seen.config.mcpServers.legion.headers.Authorization).toBe('Bearer secret-token');
      expect(seen.config.mcpServers.legion.headers['X-Legion-Conversation-Id']).toBe('conv-1');
      expect(seen.config.mcpServers.legion.headers['X-Legion-Turn-Id']).toBe('turn-1');
      expect(seen.args.join(' ')).not.toContain('secret-token');
      await expect(access(seen.configPath)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('passes --resume when a session id is supplied', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-fixture-'));
    const observe = join(dir, 'observe.json');
    try {
      const command = await fixture(
        dir,
        `
        import fs from 'node:fs';
        fs.writeFileSync(${JSON.stringify(observe)}, JSON.stringify(process.argv.slice(2)));
        console.log(JSON.stringify({ type: 'result', session_id: 'claude-session', result: 'ok', is_error: false }));
      `,
      );
      const adapter = new ClaudeCodeHarnessAdapter(new HostHarnessProcessRunner());
      const req = request(command);
      await adapter.run({ ...req, sessionId: 'claude-session' });
      const args = JSON.parse(await readFile(observe, 'utf8')) as string[];
      expect(args[args.indexOf('--resume') + 1]).toBe('claude-session');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('honors configured MCP server name, Claude flags, and system prompt mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-fixture-'));
    const observe = join(dir, 'observe.json');
    try {
      const command = await fixture(
        dir,
        `
        import fs from 'node:fs';
        const args = process.argv.slice(2);
        const i = args.indexOf('--mcp-config');
        const config = JSON.parse(fs.readFileSync(args[i + 1], 'utf8'));
        fs.writeFileSync(${JSON.stringify(observe)}, JSON.stringify({ args, config }));
        console.log(JSON.stringify({ type: 'result', session_id: 'claude-session', result: 'ok', is_error: false }));
      `,
      );
      const adapter = new ClaudeCodeHarnessAdapter(new HostHarnessProcessRunner());
      const req = request(command);
      req.participant.harness = {
        adapter: 'claude-code',
        command,
        timeoutMs: 5000,
        systemPrompt: 'Base prompt',
        systemPromptMode: 'replace',
        mcp: { serverName: 'tools' },
        options: {
          strictMcpConfig: false,
          allowedTools: ['Bash'],
          permissionMode: 'default',
        },
      };
      await adapter.run({ ...req, systemPrompt: 'Replacement prompt' });
      const seen = JSON.parse(await readFile(observe, 'utf8')) as {
        args: string[];
        config: { mcpServers: Record<string, unknown> };
      };
      expect(Object.keys(seen.config.mcpServers)).toEqual(['tools']);
      expect(seen.args).not.toContain('--strict-mcp-config');
      expect(seen.args).toContain('--allowedTools');
      expect(seen.args).toContain('Bash');
      expect(seen.args).toContain('--permission-mode');
      expect(seen.args[seen.args.indexOf('--permission-mode') + 1]).toBe('default');
      expect(seen.args).toContain('--system-prompt');
      expect(seen.args[seen.args.indexOf('--system-prompt') + 1]).toBe('Replacement prompt');
      expect(seen.args).not.toContain('--append-system-prompt');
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
          stdout: `${JSON.stringify({ type: 'result', session_id: 'claude-session', result: 'ok', is_error: false })}\n`,
          stderr: '',
          timedOut: false,
          aborted: false,
          outputLimitExceeded: false,
        };
      },
    };
    const adapter = new ClaudeCodeHarnessAdapter(runner);
    const req = request('claude');
    req.participant.harness.options = { maxOutputBytes: 128 * 1024 * 1024 };
    await adapter.run(req);
    expect(specs).toHaveLength(1);
    expect(specs[0].maxOutputBytes).toBe(128 * 1024 * 1024);
  });

  it.each([0, -1, 1.5, '1024', null, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid maxOutputBytes option %p',
    (value) => {
      const adapter = new ClaudeCodeHarnessAdapter(new HostHarnessProcessRunner());
      expect(() =>
        adapter.validateConfig({
          adapter: 'claude-code',
          options: { maxOutputBytes: value },
        }),
      ).toThrow(/maxOutputBytes must be a positive integer/);
    },
  );
});
