import type {
  ExternalHarnessConfig,
  HarnessAdapter,
  HarnessProcessRunner,
  HarnessTurnRequest,
  HarnessTurnResult,
} from '@legion-collective/core';
import { HarnessTurnError } from '@legion-collective/core';
import {
  normalizeUsage,
  parseExtraArgs,
  parseJsonLines,
  redact,
  throwForProcessFailure,
  writePrivateConfig,
} from './adapter-utils.js';

export class ClaudeCodeHarnessAdapter implements HarnessAdapter {
  readonly id = 'claude-code';

  constructor(private readonly runner: HarnessProcessRunner) {}

  validateConfig(config: ExternalHarnessConfig): void {
    if (typeof config.adapter !== 'string' || config.adapter.trim() === '') {
      throw new HarnessTurnError('external.harness.adapter is required', 'invalid_config');
    }
    if (config.command !== undefined && config.command.trim() === '') {
      throw new HarnessTurnError('external.harness.command must be non-empty', 'invalid_config');
    }
    parseExtraArgs(config.options);
  }

  async run(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    this.validateConfig(request.participant.harness);
    const config = request.participant.harness;
    const extraArgs = parseExtraArgs(config.options);
    const command = config.command ?? 'claude';
    const mcpConfig = await writePrivateConfig('legion-claude-', {
      mcpServers: {
        legion: {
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
      '--strict-mcp-config',
      '--allowedTools',
      'mcp__legion__*',
      '--permission-mode',
      'dontAsk',
    ];
    if (config.model) args.push('--model', config.model);
    if (request.sessionId) args.push('--resume', request.sessionId);
    args.push(...extraArgs);
    try {
      const result = await this.runner.run({
        command,
        args,
        cwd: request.cwd,
        signal: request.signal,
        timeoutMs: config.timeoutMs,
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
