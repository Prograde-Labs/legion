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
    await storage.write('a%b/x.json', '1');
    await storage.write('axb/y.json', '2');
    await storage.write('a_b/q.json', '3');
    await storage.write('aXb/r.json', '4');
    await storage.write('a\\b/s.json', '5');
    await storage.write('axb/t.json', '6');
    await storage.write('a😀b/z.json', '7');
    expect(await storage.list('a%b')).toEqual(['x.json']);
    expect(await storage.list('a_b')).toEqual(['q.json']);
    expect(await storage.list('a\\b')).toEqual(['s.json']);
    expect(await storage.list('a😀b')).toEqual(['z.json']);
    await db.destroy();
  });
});
