import { describe, expect, it } from 'vitest';
import type { WorkspaceConfig } from '@legion-collective/types';
import { deepMerge, mergeEnvironmentConfig, validateEnvironmentConfig } from './config-merge.js';

const base: WorkspaceConfig = {
  version: '2',
  environments: ['dev', 'prod'],
  logging: { level: 'info' },
  connectors: [
    { name: 'web' },
    { name: 'telegram', module: 'telegram.js', options: { a: 1, nested: { keep: true } } },
  ],
  mcpServers: [
    { name: 'collective', command: 'node' },
    { name: 'playwright', command: 'npx', enabled: true },
  ],
  middlewareModules: [{ id: 'a', module: 'a.js' }],
};

describe('mergeEnvironmentConfig', () => {
  it('merges scalars and nested objects', () => {
    const merged = mergeEnvironmentConfig(base, { logging: { level: 'debug' } });
    expect(merged.logging?.level).toBe('debug');
    expect(merged.version).toBe('2');
  });

  it('merges connectors by name and preserves other entries', () => {
    const merged = mergeEnvironmentConfig(base, {
      connectors: [{ name: 'telegram', options: { b: 2, nested: { added: 1 } } }],
    });
    expect(merged.connectors).toHaveLength(2);
    expect(merged.connectors?.[0].name).toBe('web');
    expect(merged.connectors?.[1].options).toEqual({
      a: 1,
      b: 2,
      nested: { keep: true, added: 1 },
    });
  });

  it('appends new connectors and honors enabled:false', () => {
    const merged = mergeEnvironmentConfig(base, {
      connectors: [
        { name: 'telegram', enabled: false },
        { name: 'slack', module: 'slack.js' },
      ],
    });
    expect(merged.connectors?.[1]).toMatchObject({ name: 'telegram', enabled: false });
    expect(merged.connectors?.[2]).toMatchObject({ name: 'slack' });
  });

  it('treats an empty overlay array as no change', () => {
    const merged = mergeEnvironmentConfig(base, { connectors: [] });
    expect(merged.connectors).toEqual(base.connectors);
  });

  it('merges mcpServers by name and honors enabled:false', () => {
    const merged = mergeEnvironmentConfig(base, {
      mcpServers: [{ name: 'playwright', enabled: false }],
    });
    expect(merged.mcpServers?.[1]).toMatchObject({ name: 'playwright', enabled: false });
  });

  it('replaces other arrays', () => {
    const merged = mergeEnvironmentConfig(base, {
      middlewareModules: [{ id: 'b', module: 'b.js' }],
    });
    expect(merged.middlewareModules).toEqual([{ id: 'b', module: 'b.js' }]);
  });

  it('ignores environments in the overlay', () => {
    const merged = mergeEnvironmentConfig(base, { environments: ['prod'] });
    expect(merged.environments).toEqual(['dev', 'prod']);
  });

  it('rejects duplicate connector names after merging', () => {
    expect(() =>
      mergeEnvironmentConfig({ ...base, connectors: [{ name: 'web' }, { name: 'web' }] }, {}),
    ).toThrow(/duplicate connector name/);
  });

  it('deepMerge still replaces arrays for the local overlay', () => {
    expect(deepMerge(base, { connectors: [{ name: 'web' }] }).connectors).toEqual([
      { name: 'web' },
    ]);
  });
});

describe('validateEnvironmentConfig', () => {
  it('rejects null and non-object overlays', () => {
    expect(() => validateEnvironmentConfig(null, 'config.dev.json')).toThrow(
      /must be a JSON object in config\.dev\.json/,
    );
    expect(() => validateEnvironmentConfig([], 'config.dev.json')).toThrow(/config\.dev\.json/);
  });

  it('rejects duplicate names within one overlay layer', () => {
    expect(() =>
      validateEnvironmentConfig(
        { connectors: [{ name: 'web' }, { name: 'web' }] },
        'config.dev.json',
      ),
    ).toThrow(/duplicate connectors name "web" in config\.dev\.json/);
    expect(() => validateEnvironmentConfig({ mcpServers: [{ name: 'x' }, { name: 'x' }] })).toThrow(
      /duplicate mcpServers name "x"/,
    );
  });

  it('accepts one match across layers and rejects malformed sections', () => {
    expect(() =>
      validateEnvironmentConfig({ connectors: [{ name: 'web' }] }, 'config.dev.json'),
    ).not.toThrow();
    expect(() => validateEnvironmentConfig({ logging: [] })).toThrow(/logging must be an object/);
    expect(() => validateEnvironmentConfig({ connectors: [{ name: '' }] })).toThrow(
      /non-empty name/,
    );
  });
});
