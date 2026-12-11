import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { createDatabase } from './Database.js';
import { importWorkspace } from './Import.js';
import { runMigrations } from './Migrations.js';

describe('importWorkspace', () => {
  let dir: string;
  let legionRoot: string;
  let db: Knex;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-import-'));
    legionRoot = join(dir, '.legion');
    await mkdir(join(legionRoot, 'conversations'), { recursive: true });
    await mkdir(join(legionRoot, 'collective', 'participants'), { recursive: true });

    await writeFile(
      join(legionRoot, 'collective', 'participants', 'operator.json'),
      JSON.stringify({ id: 'operator', type: 'user' }),
    );
    await writeFile(
      join(legionRoot, 'conversations', 'conv-1.json'),
      JSON.stringify({
        id: 'conv-1',
        schemaVersion: '2.0',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        activeBranchHead: 'm1',
        messages: {
          m1: {
            id: 'm1',
            parentId: null,
            conversationId: 'conv-1',
            senderId: 'operator',
            recipientId: 'agent',
            role: 'user',
            content: 'hello',
            status: 'active',
            timestamp: '2026-01-01T00:00:00.000Z',
          },
        },
      }),
    );
    await writeFile(
      join(legionRoot, 'config.json'),
      JSON.stringify({ version: '2', storage: { backend: 'sql' } }),
    );
    await writeFile(join(legionRoot, 'credentials.json'), '{"operator":"hash"}');

    const handle = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(legionRoot, 'legion.sqlite3') } } },
      dir,
    );
    db = handle.db;
    await runMigrations(db);
  });

  afterEach(async () => {
    await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  it('copies KV state and conversations', async () => {
    await mkdir(join(legionRoot, 'secrets'));
    await writeFile(join(legionRoot, 'secrets/secrets.json'), 'encrypted');
    await mkdir(join(legionRoot, 'processes/p'), { recursive: true });
    await writeFile(join(legionRoot, 'processes/p/output.log'), 'private output');
    await writeFile(join(legionRoot, 'processes/p/meta.json'), '{"status":"exited"}');
    const result = await importWorkspace({
      db,
      legionRoot,
      databaseFilename: join(legionRoot, 'legion.sqlite3'),
    });

    expect(await db('storage').where({ key: 'secrets/secrets.json' }).first()).toBeUndefined();
    expect(await db('storage').where({ key: 'processes/p/output.log' }).first()).toBeUndefined();
    expect(await db('storage').where({ key: 'processes/p/meta.json' }).first('value')).toEqual({
      value: '{"status":"exited"}',
    });
    expect(result).toEqual({ storageKeys: 2, conversations: 1 });
    const conversation = await db('conversations').where({ id: 'conv-1' }).first();
    expect(conversation).toBeTruthy();
    expect(await db('messages').where({ conversation_id: 'conv-1' }).first()).toBeTruthy();
    expect(
      await db('storage').where({ key: 'collective/participants/operator.json' }).first(),
    ).toBeTruthy();
    expect(await db('storage').where({ key: 'config.json' }).first()).toBeUndefined();
    expect(await db('storage').where({ key: 'credentials.json' }).first()).toBeUndefined();
    expect(await db('storage').where({ key: 'legion.sqlite3' }).first()).toBeUndefined();
  });

  it('aborts on a non-empty database unless forced', async () => {
    await importWorkspace({
      db,
      legionRoot,
      databaseFilename: join(legionRoot, 'legion.sqlite3'),
    });
    await expect(
      importWorkspace({
        db,
        legionRoot,
        databaseFilename: join(legionRoot, 'legion.sqlite3'),
      }),
    ).rejects.toThrow('not empty');

    const result = await importWorkspace({
      db,
      legionRoot,
      databaseFilename: join(legionRoot, 'legion.sqlite3'),
      force: true,
    });
    expect(result.conversations).toBe(1);
    expect(await db('conversations').count('* as count').first()).toEqual({ count: 1 });
  });
});
