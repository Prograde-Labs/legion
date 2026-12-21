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
  throwForProcessFailure,
  writePrivateConfig,
} from './adapter-utils.js';

export class OpenCodeHarnessAdapter implements HarnessAdapter {
  readonly id = 'opencode';

  constructor(private readonly runner: HarnessProcessRunner) {}

  validateConfig(config: ExternalHarnessConfig): void {
    if (typeof config.adapter !== 'string' || config.adapter.trim() === '') {
      throw new HarnessTurnError('external.harness.adapter is required', 'invalid_config');
    }
    if (config.command !== undefined && config.command.trim() === '') {
      throw new HarnessTurnError('external.harness.command must be non-empty', 'invalid_config');
    }
    if (config.systemPrompt !== undefined && config.systemPrompt.trim() !== '') {
      throw new HarnessTurnError(
        "Harness adapter 'opencode' does not support systemPrompt injection",
        'invalid_config',
      );
    }
    parseExtraArgs(config.options);
    parseMaxOutputBytes(config.options);
  }

  async run(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    this.validateConfig(request.participant.harness);
    const config = request.participant.harness;
    const extraArgs = parseExtraArgs(config.options);
    const maxOutputBytes = parseMaxOutputBytes(config.options);
    const command = config.command ?? 'opencode';
    const serverName = config.mcp?.serverName?.trim() || DEFAULT_EXTERNAL_MCP_SERVER_NAME;
    const modelId = config.model ?? 'opencode';
    const providerId = modelId.includes('/') ? modelId.split('/')[0] : 'opencode';
    const resolvedModelId = modelId.includes('/')
      ? modelId.slice(modelId.indexOf('/') + 1)
      : modelId;
    const mcpConfig = await writePrivateConfig('legion-opencode-', {
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        servers: {
          [serverName]: {
            type: 'remote',
            url: request.mcp.url,
            oauth: false,
            headers: {
              Authorization: `Bearer ${request.mcp.token}`,
              'X-Legion-Conversation-Id': request.mcp.conversationId,
              'X-Legion-Turn-Id': request.mcp.turnId,
            },
          },
        },
      },
    });
    const args = ['run', '--format', 'json'];
    if (config.model) args.push('--model', config.model);
    if (request.sessionId) args.push('--session', request.sessionId);
    args.push(...extraArgs, request.prompt);
    try {
      const result = await this.runner.run({
        command,
        args,
        cwd: request.cwd,
        env: { OPENCODE_CONFIG: mcpConfig.path },
        signal: request.signal,
        timeoutMs: config.timeoutMs,
        maxOutputBytes,
      });
      throwForProcessFailure(result, request.sessionId, 'opencode', request.mcp.token);
      const events = parseJsonLines(result.stdout);
      let sessionId = request.sessionId;
      const text: string[] = [];
      let usage: HarnessTurnResult['usage'];
      for (const event of events) {
        if (typeof event.sessionID === 'string' && event.sessionID !== '')
          sessionId = event.sessionID;
        const part =
          typeof event.part === 'object' && event.part !== null
            ? (event.part as Record<string, unknown>)
            : undefined;
        if (event.type === 'text' && part?.type === 'text' && typeof part.text === 'string') {
          text.push(part.text);
        }
        const partTokens =
          part && typeof part.tokens === 'object' && part.tokens !== null
            ? (part.tokens as Record<string, unknown>)
            : undefined;
        const partCost = part?.cost;
        const rawUsage = partTokens
          ? {
              ...partTokens,
              ...(typeof partCost === 'number' ? { cost: partCost } : {}),
            }
          : (part?.usage ?? event.usage);
        const parsed = normalizeUsage(rawUsage, { modelId: resolvedModelId, providerId });
        if (parsed) usage = parsed;
      }
      if (!sessionId)
        throw new HarnessTurnError(
          'OpenCode output did not include a session id',
          'invalid_output',
        );
      const content = text.join('');
      if (content.trim() === '')
        throw new HarnessTurnError('OpenCode returned an empty response', 'empty_output');
      return { text: content, sessionId, ...(usage ? { usage } : {}) };
    } finally {
      await mcpConfig.cleanup();
    }
  }
}
