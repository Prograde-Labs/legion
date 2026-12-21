import type { ExternalConfig, ExternalHarnessConfig, MessageUsage } from '@legion-collective/types';
import { LegionError } from '../errors/LegionError.js';

export type HarnessFailure =
  | 'unknown_adapter'
  | 'invalid_config'
  | 'spawn_failed'
  | 'process_failed'
  | 'invalid_output'
  | 'empty_output'
  | 'timeout'
  | 'cancelled'
  | 'session_not_found'
  | 'token_unavailable';

export class HarnessTurnError extends LegionError {
  constructor(
    message: string,
    readonly failure: HarnessFailure,
  ) {
    super(message, `EXTERNAL_${failure.toUpperCase()}`);
    this.name = 'HarnessTurnError';
  }
}

export const DEFAULT_EXTERNAL_MCP_SERVER_NAME = 'legion';

/** Default stdout/stderr cap for a harness process when no option overrides it. */
export const DEFAULT_HARNESS_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface HarnessTurnRequest {
  participant: ExternalConfig;
  conversationId: string;
  sessionId?: string;
  prompt: string;
  /** Injected system prompt for adapters that support system-prompt injection. */
  systemPrompt?: string;
  cwd: string;
  mcp: {
    url: string;
    token: string;
    conversationId: string;
    turnId: string;
  };
  signal: AbortSignal;
}

export interface HarnessTurnResult {
  text: string;
  sessionId: string;
  usage?: MessageUsage;
}

export interface HarnessAdapter {
  readonly id: string;
  /** Whether this adapter can inject a system prompt into a harness invocation. */
  readonly supportsSystemPrompt?: boolean;
  validateConfig(config: ExternalHarnessConfig): void;
  run(request: HarnessTurnRequest): Promise<HarnessTurnResult>;
}

export class HarnessAdapterRegistry {
  private adapters = new Map<string, HarnessAdapter>();

  register(adapter: HarnessAdapter): void {
    if (this.adapters.has(adapter.id))
      throw new Error(`Harness adapter already registered: ${adapter.id}`);
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): HarnessAdapter | undefined {
    return this.adapters.get(id);
  }

  require(id: string): HarnessAdapter {
    const adapter = this.get(id);
    if (!adapter) throw new HarnessTurnError(`Unknown harness adapter: ${id}`, 'unknown_adapter');
    return adapter;
  }
}

export interface HarnessProcessSpec {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  signal: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface HarnessProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  outputLimitExceeded: boolean;
}

export interface HarnessProcessRunner {
  run(spec: HarnessProcessSpec): Promise<HarnessProcessResult>;
}
