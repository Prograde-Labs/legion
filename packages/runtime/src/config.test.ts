import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadMergedConfig } from './config.js';

describe('loadMergedConfig', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-config-'));
    await mkdir(join(dir, '.legion'), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('merges local config over workspace config and strips routing', async () => {
    await writeFile(
      join(dir, '.legion', 'config.json'),
      JSON.stringify({ version: '2', server: { port: 1 }, storage: { backend: 'file' } }),
    );
    await writeFile(
      join(dir, '.legion', 'config.local.json'),
      JSON.stringify({ server: { port: 2 }, routing: { models: {} } }),
    );

    const loaded = await loadMergedConfig(dir);
    expect(loaded.config.server?.port).toBe(2);
    expect(loaded.config.storage?.backend).toBe('file');
    expect('routing' in loaded.config).toBe(false);
    expect(loaded.local.routing).toEqual({ models: {} });
    expect(loaded.legionRoot).toBe(join(dir, '.legion'));
  });
});
