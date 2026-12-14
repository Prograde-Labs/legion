import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import knex from 'knex';
import { createDatabase } from './Database.js';
import { migrationSource, migrations, runMigrations } from './Migrations.js';
import { SqlConversationStore } from '../../conversation/SqlConversationStore.js';

describe('SQL database and migrations', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-'));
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

  it('destroys the pool when connection initialization fails', async () => {
    const filename = join(dir, 'invalid.sqlite');
    await writeFile(filename, 'not a SQLite database');
    const destroy = vi.spyOn(knex.Client.prototype, 'destroy');
    try {
      await expect(
        createDatabase({ backend: 'sql', sql: { connection: filename } }, dir),
      ).rejects.toThrow(/not a database/i);
      expect(destroy).toHaveBeenCalledOnce();
    } finally {
      destroy.mockRestore();
    }
  });

  it('upgrades populated initial schemas without losing messages or sequence uniqueness', async () => {
    const { db } = await createDatabase({ backend: 'sql' }, dir);
    try {
      await db.migrate.up({ migrationSource, name: '001-initial-schema' });
      const store = new SqlConversationStore(db);
      const id = 'original';
      const timestamp = '2026-01-01T00:00:00Z';
      await db('conversations').insert({
        id,
        schema_version: '2.0',
        created_at: timestamp,
        updated_at: timestamp,
        updated_at_ms: Date.parse(timestamp),
        status_effective: 'active',
        active_branch_head: 'shared',
      });
      await db('messages').insert({
        id: 'shared',
        conversation_id: id,
        seq: 1,
        sender_id: 'a',
        recipient_id: 'b',
        role: 'user',
        status: 'active',
        content: 'preserve me',
        timestamp,
        timestamp_ms: Date.parse(timestamp),
      });
      await expect(runMigrations(db, { auto: false })).rejects.toThrow('legion db migrate');
      await runMigrations(db);
      await runMigrations(db, { auto: false });
      const original = (await store.load(id))!;
      expect(original.messages.shared.content).toBe('preserve me');
      expect(original.activeBranchHead).toBe('shared');
      expect(original.workspaceByParticipant).toBeUndefined();
      await store.importConversation({
        ...original,
        id: 'second',
        messages: { shared: { ...original.messages.shared, conversationId: 'second' } },
      });
      const row = await db('messages').where({ conversation_id: original.id }).first();
      await expect(db('messages').insert({ ...row, id: 'new' })).rejects.toThrow(/UNIQUE/);
      await store.delete(original.id);
      expect(await db('messages').where({ conversation_id: original.id })).toEqual([]);
    } finally {
      await db.destroy();
    }
  });

  it('resolves relative filenames against the workspace root', async () => {
    const { db, filename } = await createDatabase({ backend: 'sql' }, dir);
    expect(filename).toBe(join(dir, '.legion', 'legion.sqlite3'));
    await db.destroy();
  });

  it('prefers a database URL override to the configured filename', async () => {
    const configured = join(dir, 'configured.sqlite');
    const override = join(dir, 'override.sqlite');
    process.env.LEGION_DATABASE_URL = override;
    const { db, filename } = await createDatabase(
      { backend: 'sql', sql: { connection: configured } },
      dir,
    );
    try {
      expect(filename).toBe(override);
      await access(override);
      await expect(access(configured)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await db.destroy();
    }
  });
});
