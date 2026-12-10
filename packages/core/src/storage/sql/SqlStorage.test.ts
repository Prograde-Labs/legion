import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase } from './Database.js';
import { runMigrations } from './Migrations.js';
import { SqlStorage } from './SqlStorage.js';

describe('SqlStorage', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-storage-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('escapes LIKE wildcards in prefixes', async () => {
    const { db } = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    await runMigrations(db);
    const storage = new SqlStorage(db);
    await storage.write('a%b/one.json', '1');
    await storage.write('axb/one.json', '2');
    expect(await storage.list('a%b')).toEqual(['one.json']);
    await db.destroy();
  });
});
