import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { createDatabase } from '../storage/sql/Database.js';
import { runMigrations } from '../storage/sql/Migrations.js';
import { SqlConversationStore } from './SqlConversationStore.js';

describe('SqlConversationStore', () => {
  let dir: string;
  let db: Knex;
  let store: SqlConversationStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-conv-'));
    const handle = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    db = handle.db;
    await runMigrations(db);
    store = new SqlConversationStore(db);
  });

  afterEach(async () => {
    await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  it('creates, persists, and reloads a conversation', async () => {
    const parent = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });

    const created = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: 'm2',
      parentConversationId: parent.id,
      parentToolCallId: 'tc-1',
      title: 'Shared',
      titles: { viewer: 'Mine' },
      status: 'archived',
      tags: ['one', 'two'],
      origin: { kind: 'tool', participantId: 'agent' },
      middlewareState: { agent: { instance: { enabled: true } } },
      messages: {
        m2: {
          id: 'm2',
          parentId: 'm1',
          conversationId: 'conv-placeholder',
          senderId: 'agent',
          recipientId: 'operator',
          replyTo: 'm1',
          role: 'assistant',
          content: 'answer',
          reasoning: 'thinking',
          type: 'message',
          status: 'active',
          timestamp: '2026-01-01T00:00:02.000Z',
          internal: false,
          editOf: 'm0',
          supersededBy: 'm3',
          compacts: ['c1'],
          prunedAt: '2026-01-02T00:00:00.000Z',
          prunedBy: 'agent',
          toolCalls: [{ id: 'tc', name: 'tool', arguments: { x: 1 } }],
          toolResults: [
            { id: 'tc', name: 'tool', result: { status: 'success', data: { ok: true } } },
          ],
          usage: {
            input: 1,
            output: 2,
            reasoning: 3,
            cache: { read: 4, write: 5 },
            cost: 0.5,
            modelId: 'model',
            providerId: 'provider',
          },
        },
        m1: {
          id: 'm1',
          parentId: null,
          conversationId: 'conv-placeholder',
          senderId: 'operator',
          recipientId: 'agent',
          role: 'user',
          content: 'hi',
          status: 'active',
          timestamp: '2026-01-01T00:00:01.000Z',
        },
      },
    });

    expect(created.id).toMatch(/^conv-/);
    expect(await store.exists(created.id)).toBe(true);
    const loaded = await store.load(created.id);
    expect(loaded).toEqual(created);
    expect(Object.keys(loaded!.messages)).toEqual(['m2', 'm1']);
  });

  it('returns null loading a missing conversation', async () => {
    expect(await store.load('conv-missing')).toBeNull();
  });

  it('omits absent optional fields on load', async () => {
    const created = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    const loaded = await store.load(created.id);
    expect(loaded).toEqual(created);
    expect('title' in loaded!).toBe(false);
    expect('tags' in loaded!).toBe(false);
    expect('origin' in loaded!).toBe(false);
  });
});
