import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessTurnError } from '@legion-collective/core';
import type { HarnessProcessResult, MessageUsage } from '@legion-collective/core';

export interface PrivateConfig {
  path: string;
  cleanup: () => Promise<void>;
}

export async function writePrivateConfig(prefix: string, content: unknown): Promise<PrivateConfig> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify(content, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(path, 0o600);
  return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export function parseJsonLines(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('event is not an object');
      }
      events.push(value as Record<string, unknown>);
    } catch {
      throw new HarnessTurnError('Harness produced invalid JSON output', 'invalid_output');
    }
  }
  return events;
}

export function redact(text: string, token: string): string {
  return token === '' ? text : text.split(token).join('[redacted]');
}

export function throwForProcessFailure(
  result: HarnessProcessResult,
  sessionId: string | undefined,
  label: string,
  token: string,
): void {
  const output = redact(`${result.stdout}\n${result.stderr}`, token);
  if (result.timedOut) throw new HarnessTurnError(`Harness '${label}' timed out`, 'timeout');
  if (result.aborted) throw new HarnessTurnError(`Harness '${label}' was cancelled`, 'cancelled');
  if (result.outputLimitExceeded) {
    throw new HarnessTurnError(`Harness '${label}' exceeded the output limit`, 'invalid_output');
  }
  if (result.exitCode !== 0) {
    if (sessionId && /session.*not found|no conversation found|unknown session/i.test(output)) {
      throw new HarnessTurnError(
        `Harness '${label}' session not found: ${sessionId}`,
        'session_not_found',
      );
    }
    const detail = output.trim().slice(0, 2000) || `exit code ${result.exitCode ?? 'unknown'}`;
    throw new HarnessTurnError(`Harness '${label}' failed: ${detail}`, 'process_failed');
  }
}

export function parseMaxOutputBytes(
  options: Record<string, unknown> | undefined,
): number | undefined {
  const value = options?.maxOutputBytes;
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new HarnessTurnError(
      'harness.options.maxOutputBytes must be a positive integer',
      'invalid_config',
    );
  }
  return value;
}

export function parseExtraArgs(options: Record<string, unknown> | undefined): string[] {
  const extra = options?.extraArgs;
  if (extra === undefined) return [];
  if (!Array.isArray(extra) || extra.some((value) => typeof value !== 'string')) {
    throw new HarnessTurnError(
      'harness.options.extraArgs must be an array of strings',
      'invalid_config',
    );
  }
  return [...extra];
}

export function normalizeUsage(
  raw: unknown,
  defaults: { modelId: string; providerId: string; cost?: number },
): MessageUsage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const cache = (value.cache ?? {}) as Record<string, unknown>;
  const num = (candidate: unknown): number | undefined =>
    typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : undefined;
  const input = num(value.input) ?? num(value.input_tokens);
  const output = num(value.output) ?? num(value.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  return {
    input,
    output,
    reasoning: num(value.reasoning) ?? 0,
    cache: {
      read: num(cache.read) ?? num(value.cache_read_input_tokens) ?? 0,
      write: num(cache.write) ?? num(value.cache_creation_input_tokens) ?? 0,
    },
    cost: num(value.cost) ?? defaults.cost ?? 0,
    modelId: typeof value.modelId === 'string' ? value.modelId : defaults.modelId,
    providerId: typeof value.providerId === 'string' ? value.providerId : defaults.providerId,
  };
}
