import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase } from './Database.js';
import { migrationSource, migrations, runMigrations } from './Migrations.js';

describe('SQL database and migrations', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-'));
    delete process.env['LEGION_DATABASE_URL'];
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates the schema and is idempotent', async () => {
    const { db } = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    await runMigrations(db);
    const tables = (await db('sqlite_master').select('name').where('type', 'table')).map(
      (row: { name: string }) => row.name,
    );
    expect(tables).toEqual(
      expect.arrayContaining([
        'storage',
        'conversations',
        'conversation_tags',
        'conversation_participants',
        'messages',
      ]),
    );
    expect(await db.migrate.currentVersion({ migrationSource })).toBe(
      migrations[migrations.length - 1].name,
    );
    await runMigrations(db);
    await db.destroy();
  });

  it('fails when auto migrations are off and the schema is stale', async () => {
    const { db } = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    await expect(runMigrations(db, { auto: false })).rejects.toThrow('legion db migrate');
    await db.destroy();
  });

  it('resolves relative filenames against the workspace root', async () => {
    const { db, filename } = await createDatabase({ backend: 'sql' }, dir);
    expect(filename).toBe(join(dir, '.legion', 'legion.sqlite3'));
    await db.destroy();
  });
});
