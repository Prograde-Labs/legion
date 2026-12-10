import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase } from '@legion-collective/core';
import { runDbCommand } from './db.js';

describe('runDbCommand', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-db-cli-'));
    await mkdir(join(dir, '.legion', 'conversations'), { recursive: true });
    await writeFile(
      join(dir, '.legion', 'config.json'),
      JSON.stringify({
        version: '2',
        storage: { backend: 'sql', sql: { client: 'better-sqlite3' } },
      }),
    );
    await writeFile(
      join(dir, '.legion', 'conversations', 'conv-1.json'),
      JSON.stringify({
        id: 'conv-1',
        schemaVersion: '2.0',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        activeBranchHead: '',
        messages: {},
      }),
    );
    await writeFile(join(dir, '.legion', 'config.local.json'), '{}');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('migrates and imports a file workspace', async () => {
    await runDbCommand(['migrate', '--workspace', dir]);
    await runDbCommand(['import', '--workspace', dir]);

    const { db } = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, '.legion', 'legion.sqlite3') } } },
      dir,
    );
    expect(await db('conversations').where({ id: 'conv-1' }).first()).toBeTruthy();
    await db.destroy();
  });

  it.each(['import', 'migrate'])(
    '%s ignores the configured database before runtime startup',
    async (command) => {
      await writeFile(
        join(dir, '.legion/config.local.json'),
        JSON.stringify({ storage: { sql: { connection: '.legion/db/state.sqlite' } } }),
      );
      await runDbCommand([command, '--workspace', dir]);
      expect((await readFile(join(dir, '.legion/.gitignore'), 'utf8')).trim().split('\n')).toEqual([
        'db/state.sqlite',
        'db/state.sqlite-wal',
        'db/state.sqlite-shm',
      ]);
    },
  );

  it.each(['invalid JSON', 'directory'])(
    'aborts force import before opening SQL on %s in local config',
    async (kind) => {
      const path = join(dir, '.legion/config.local.json');
      await rm(path);
      if (kind === 'directory') await mkdir(path);
      else await writeFile(path, '{');
      await expect(runDbCommand(['import', '--workspace', dir, '--force'])).rejects.toThrow(path);
      await expect(access(join(dir, '.legion/legion.sqlite3'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it('rejects a non-SQL workspace', async () => {
    await writeFile(
      join(dir, '.legion', 'config.json'),
      JSON.stringify({ version: '2', storage: { backend: 'file' } }),
    );
    await expect(runDbCommand(['migrate', '--workspace', dir])).rejects.toThrow(
      'storage.backend = "sql"',
    );
  });
});
