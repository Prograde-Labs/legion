import { describe, expect, it } from 'vitest';
import {
  EnvironmentError,
  resolveEnvironment,
  validateEnvironmentAllowList,
  validateEnvironmentLabel,
} from './environment.js';

describe('validateEnvironmentLabel', () => {
  it('accepts lower-case labels', () => {
    expect(validateEnvironmentLabel('dev')).toBe('dev');
    expect(validateEnvironmentLabel('prod-2')).toBe('prod-2');
  });

  it('rejects invalid shapes and reserved labels', () => {
    expect(() => validateEnvironmentLabel('Dev')).toThrow(EnvironmentError);
    expect(() => validateEnvironmentLabel('1dev')).toThrow(EnvironmentError);
    expect(() => validateEnvironmentLabel('dev_1')).toThrow(EnvironmentError);
    expect(() => validateEnvironmentLabel('a'.repeat(33))).toThrow(/32/);
    expect(() => validateEnvironmentLabel('local')).toThrow(/reserved/);
  });
});

describe('validateEnvironmentAllowList', () => {
  it('returns undefined when absent', () => {
    expect(validateEnvironmentAllowList(undefined)).toBeUndefined();
  });

  it('accepts a valid list', () => {
    expect(validateEnvironmentAllowList(['dev', 'prod'])).toEqual(['dev', 'prod']);
  });

  it('rejects empty, duplicate, and invalid entries', () => {
    expect(() => validateEnvironmentAllowList([])).toThrow(/non-empty/);
    expect(() => validateEnvironmentAllowList(['dev', 'dev'])).toThrow(/duplicate/);
    expect(() => validateEnvironmentAllowList(['dev', 'Prod'])).toThrow(EnvironmentError);
  });
});

describe('resolveEnvironment', () => {
  it('returns null for unset or empty values', () => {
    expect(resolveEnvironment(undefined)).toBeNull();
    expect(resolveEnvironment(null)).toBeNull();
    expect(resolveEnvironment('')).toBeNull();
  });

  it('returns a valid label', () => {
    expect(resolveEnvironment('dev')).toBe('dev');
  });

  it('enforces the allow-list', () => {
    expect(resolveEnvironment('prod', ['dev', 'prod'])).toBe('prod');
    expect(() => resolveEnvironment('staging', ['dev', 'prod'])).toThrow(/allowed: dev, prod/);
  });
});
