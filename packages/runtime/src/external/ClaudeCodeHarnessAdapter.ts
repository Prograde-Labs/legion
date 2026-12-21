import type {
  ExternalHarnessConfig,
  HarnessAdapter,
  HarnessProcessRunner,
  HarnessTurnRequest,
  HarnessTurnResult,
} from '@legion-collective/core';
import { DEFAULT_EXTERNAL_MCP_SERVER_NAME, HarnessTurnError } from '@legion-collective/core';
import {
  normalizeUsage,
  parseExtraArgs,
  parseJsonLines,
  parseMaxOutputBytes,
  redact,
  throwForProcessFailure,
  writePrivateConfig,
} from './adapter-utils.js';

interface ClaudeAdapterOptions {
  extraArgs: string[];
  strictMcpConfig: boolean;
  allowedTools: string[] | false;
  permissionMode: string | false;
  maxOutputBytes: number | undefined;
}

function parseClaudeOptions(
  options: Record<string, unknown> | undefined,
  serverName: string,
): ClaudeAdapterOptions {
  const extraArgs = parseExtraArgs(options);
  const maxOutputBytes = parseMaxOutputBytes(options);
  const rawStrict = options?.strictMcpConfig;
  if (rawStrict !== undefined && typeof rawStrict !== 'boolean') {
    throw new HarnessTurnError(
      'harness.options.strictMcpConfig must be a boolean',
      'invalid_config',
    );
  }
  const strictMcpConfig = rawStrict ?? true;

  const rawAllowed = options?.allowedTools;
  let allowedTools: string[] | false;
  if (rawAllowed === undefined) {
    allowedTools = [`mcp__${serverName}__*`];
  } else if (rawAllowed === false) {
    allowedTools = false;
  } else if (
    !Array.isArray(rawAllowed) ||
    rawAllowed.some((value) => typeof value !== 'string' || value.trim() === '')
  ) {
    throw new HarnessTurnError(
      'harness.options.allowedTools must be false or an array of non-empty strings',
      'invalid_config',
    );
  } else {
    allowedTools = rawAllowed.map((value) => (value as string).trim());
  }

  const rawPermission = options?.permissionMode;
  let permissionMode: string | false;
  if (rawPermission === undefined) {
    permissionMode = 'dontAsk';
  } else if (rawPermission === false) {
    permissionMode = false;
  } else if (typeof rawPermission !== 'string' || rawPermission.trim() === '') {
    throw new HarnessTurnError(
      'harness.options.permissionMode must be false or a non-empty string',
      'invalid_config',
    );
  } else {
    permissionMode = rawPermission.trim();
  }

  return { extraArgs, strictMcpConfig, allowedTools, permissionMode, maxOutputBytes };
}

export class ClaudeCodeHarnessAdapter implements HarnessAdapter {
  readonly id = 'claude-code';
  readonly supportsSystemPrompt = true;

  constructor(private readonly runner: HarnessProcessRunner) {}

  validateConfig(config: ExternalHarnessConfig): void {
    if (typeof config.adapter !== 'string' || config.adapter.trim() === '') {
      throw new HarnessTurnError('external.harness.adapter is required', 'invalid_config');
    }
    if (config.command !== undefined && config.command.trim() === '') {
      throw new HarnessTurnError('external.harness.command must be non-empty', 'invalid_config');
    }
    const serverName = config.mcp?.serverName?.trim() || DEFAULT_EXTERNAL_MCP_SERVER_NAME;
    parseClaudeOptions(config.options, serverName);
  }

  async run(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    this.validateConfig(request.participant.harness);
    const config = request.participant.harness;
    const serverName = config.mcp?.serverName?.trim() || DEFAULT_EXTERNAL_MCP_SERVER_NAME;
    const options = parseClaudeOptions(config.options, serverName);
    const command = config.command ?? 'claude';
    const mcpConfig = await writePrivateConfig('legion-claude-', {
      mcpServers: {
        [serverName]: {
          type: 'http',
          url: request.mcp.url,
          headers: {
            Authorization: `Bearer ${request.mcp.token}`,
            'X-Legion-Conversation-Id': request.mcp.conversationId,
            'X-Legion-Turn-Id': request.mcp.turnId,
          },
        },
      },
    });
    const args = [
      '-p',
      request.prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--mcp-config',
      mcpConfig.path,
    ];
    if (options.strictMcpConfig) args.push('--strict-mcp-config');
    if (options.allowedTools !== false && options.allowedTools.length > 0) {
      args.push('--allowedTools', ...options.allowedTools);
    }
    if (options.permissionMode !== false) {
      args.push('--permission-mode', options.permissionMode);
    }
    if (request.systemPrompt !== undefined && request.systemPrompt.trim() !== '') {
      args.push(
        config.systemPromptMode === 'replace' ? '--system-prompt' : '--append-system-prompt',
        request.systemPrompt,
      );
    }
    if (config.model) args.push('--model', config.model);
    if (request.sessionId) args.push('--resume', request.sessionId);
    args.push(...options.extraArgs);
    try {
      const result = await this.runner.run({
        command,
        args,
        cwd: request.cwd,
        signal: request.signal,
        timeoutMs: config.timeoutMs,
        maxOutputBytes: options.maxOutputBytes,
      });
      throwForProcessFailure(result, request.sessionId, 'claude-code', request.mcp.token);
      const events = parseJsonLines(result.stdout);
      const final = [...events].reverse().find((event) => event.type === 'result');
      if (!final)
        throw new HarnessTurnError(
          'Claude Code output did not include a result event',
          'invalid_output',
        );
      const sessionId = typeof final.session_id === 'string' ? final.session_id : request.sessionId;
      if (!sessionId)
        throw new HarnessTurnError(
          'Claude Code output did not include a session id',
          'invalid_output',
        );
      if (final.is_error === true) {
        const errorText = redact(
          String(final.result ?? 'Claude Code returned an error'),
          request.mcp.token,
        );
        throw new HarnessTurnError(`Harness 'claude-code' failed: ${errorText}`, 'process_failed');
      }
      const text = typeof final.result === 'string' ? final.result : '';
      if (text.trim() === '')
        throw new HarnessTurnError('Claude Code returned an empty response', 'empty_output');
      const usage = normalizeUsage(final.usage, {
        modelId: config.model ?? 'claude',
        providerId: 'anthropic',
        cost: typeof final.total_cost_usd === 'number' ? final.total_cost_usd : undefined,
      });
      return { text, sessionId, ...(usage ? { usage } : {}) };
    } finally {
      await mcpConfig.cleanup();
    }
  }
}
