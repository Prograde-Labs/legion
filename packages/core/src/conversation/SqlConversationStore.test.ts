import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { EventBus } from '../events/EventBus.js';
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

describe('SqlConversationStore mutations', () => {
  let dir: string;
  let db: Knex;
  let store: SqlConversationStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-conv-mutate-'));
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

  async function createEmpty(): Promise<string> {
    const created = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    return created.id;
  }

  function message(id: string, conversationId: string, content = id) {
    return {
      id,
      parentId: null,
      conversationId,
      senderId: 'operator',
      recipientId: 'agent',
      role: 'user' as const,
      content,
      status: 'active' as const,
      timestamp: '2026-01-01T00:00:00.000Z',
    };
  }

  it('appends, updates, and moves the head', async () => {
    const id = await createEmpty();
    await store.appendMessage(id, message('m1', id, 'hello'));
    await store.updateHead(id, 'm1');
    await store.updateMessage(id, 'm1', { content: 'edited' });

    const loaded = await store.load(id);
    expect(loaded?.messages['m1'].content).toBe('edited');
    expect(loaded?.activeBranchHead).toBe('m1');
    expect(Object.keys(loaded!.messages)).toEqual(['m1']);
  });

  it('rejects a stale active branch guard before writing', async () => {
    const id = await createEmpty();
    await expect(
      store.mutate(id, (conversation) => conversation, { expectedActiveBranchHead: 'wrong' }),
    ).rejects.toThrow('Conversation active branch head changed');
  });

  it('checks mutation abort after the callback and before persistence', async () => {
    const id = await createEmpty();
    const controller = new AbortController();
    await expect(
      store.mutate(
        id,
        (conversation) => {
          controller.abort();
          return { ...conversation, title: 'changed' };
        },
        { signal: controller.signal },
      ),
    ).rejects.toThrow('aborted before persistence');
    expect((await store.load(id))?.title).toBeUndefined();
  });

  it('rejects id and origin mutations', async () => {
    const id = await createEmpty();
    await expect(
      store.mutate(id, (conversation) => ({ ...conversation, id: 'other' })),
    ).rejects.toThrow('Conversation id is immutable');
    expect(await store.exists('other')).toBe(false);

    await expect(
      store.mutate(id, (conversation) => ({
        ...conversation,
        origin: { kind: 'tool', participantId: 'agent' },
      })),
    ).rejects.toThrow('Conversation origin is immutable');
    await expect(
      store.mutate(id, (conversation) => ({
        ...conversation,
        origin: { kind: 'participant', participantId: 'operator' },
      })),
    ).rejects.toThrow('Conversation origin is immutable');
  });

  it('returns changed:false for a no-op', async () => {
    const id = await createEmpty();
    const before = await store.load(id);
    const result = await store.mutate(id, (conversation) => ({ ...conversation }));
    expect(result.changed).toBe(false);
    expect((await store.load(id))?.updatedAt).toBe(before!.updatedAt);
  });

  it('emits created and updated events', async () => {
    const bus = new EventBus();
    const eventStore = new SqlConversationStore(db, bus);
    const events: string[] = [];
    bus.on('conversation:created', () => events.push('created'));
    bus.on('conversation:updated', () => events.push('updated'));

    const created = await eventStore.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    expect(events).toEqual(['created']);

    await eventStore.mutate(created.id, (conversation) => ({
      ...conversation,
      title: 'named',
    }));
    expect(events).toEqual(['created', 'updated']);
  });
});
