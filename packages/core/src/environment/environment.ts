export const ENVIRONMENT_LABEL_PATTERN = /^[a-z][a-z0-9-]*$/;
export const MAX_ENVIRONMENT_LABEL_LENGTH = 32;
export const RESERVED_ENVIRONMENTS = new Set(['local']);

export class EnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentError';
  }
}

export function validateEnvironmentLabel(label: unknown): string {
  if (typeof label !== 'string' || label.length === 0) {
    throw new EnvironmentError('environment label must be a non-empty string');
  }
  if (label.length > MAX_ENVIRONMENT_LABEL_LENGTH) {
    throw new EnvironmentError(
      `environment label "${label}" exceeds ${MAX_ENVIRONMENT_LABEL_LENGTH} characters`,
    );
  }
  if (!ENVIRONMENT_LABEL_PATTERN.test(label)) {
    throw new EnvironmentError(
      `environment label "${label}" must match ${ENVIRONMENT_LABEL_PATTERN}`,
    );
  }
  if (RESERVED_ENVIRONMENTS.has(label)) {
    throw new EnvironmentError(`environment label "${label}" is reserved`);
  }
  return label;
}

export function validateEnvironmentAllowList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new EnvironmentError('config.environments must be a non-empty array');
  }
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const label = validateEnvironmentLabel(item);
    if (seen.has(label)) {
      throw new EnvironmentError(`duplicate environment label "${label}" in config.environments`);
    }
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

export function resolveEnvironment(
  raw: string | null | undefined,
  allowed?: string[],
): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const label = validateEnvironmentLabel(raw);
  if (allowed && !allowed.includes(label)) {
    throw new EnvironmentError(
      `environment "${label}" is not allowed; allowed: ${allowed.join(', ')}`,
    );
  }
  return label;
}

/**
 * Strict write-target resolver: only an omitted (`undefined`) value selects the
 * base record. A supplied value must be a non-empty string and a valid label,
 * and a member of the base allow-list when one is configured.
 */
export function resolveWriteEnvironment(value: unknown, allowed?: string[]): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') throw new EnvironmentError('environment must be a string');
  if (value === '') throw new EnvironmentError('environment must be a non-empty string');
  return resolveEnvironment(value, allowed);
}
