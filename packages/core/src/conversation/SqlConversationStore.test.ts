import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { EventBus } from '../events/EventBus.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { createDatabase } from '../storage/sql/Database.js';
import { runMigrations } from '../storage/sql/Migrations.js';
import { UsageQuery } from '../usage/UsageQuery.js';
import { FileConversationStore } from './FileConversationStore.js';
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

describe('SqlConversationStore listing', () => {
  let dir: string;
  let db: Knex;
  let store: SqlConversationStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-conv-list-'));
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

  function message(
    id: string,
    conversationId: string,
    senderId = 'agent',
    recipientId = 'operator',
  ) {
    return {
      id,
      parentId: null,
      conversationId,
      senderId,
      recipientId,
      role: 'user' as const,
      content: id,
      status: 'active' as const,
      timestamp: '2026-01-01T00:00:00.000Z',
    };
  }

  it('lists active conversations by default and supports status, tags, and participants', async () => {
    const active = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      tags: ['one', 'two'],
    });
    const archived = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      status: 'archived',
      tags: ['one'],
    });
    const withParticipant = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    await store.appendMessage(withParticipant.id, message('m1', withParticipant.id, 'agent-1'));

    expect((await store.list()).map((meta) => meta.id).sort()).toEqual(
      [active.id, withParticipant.id].sort(),
    );
    expect((await store.list({ status: 'archived' })).map((meta) => meta.id)).toEqual([
      archived.id,
    ]);
    expect((await store.list({ status: 'all' })).map((meta) => meta.id).sort()).toEqual(
      [active.id, archived.id, withParticipant.id].sort(),
    );
    expect((await store.list({ tags: ['one', 'two'] })).map((meta) => meta.id)).toEqual([
      active.id,
    ]);
    expect((await store.list({ participantId: 'agent-1' })).map((meta) => meta.id)).toEqual([
      withParticipant.id,
    ]);
  });

  it('filters by since, includes sub-threads on request, and resolves titles', async () => {
    const parent = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      title: 'Shared',
      titles: { viewer: 'Mine' },
    });
    const child = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      parentConversationId: parent.id,
    });

    expect((await store.list()).map((meta) => meta.id)).toEqual([parent.id]);
    expect(
      (await store.list({ status: 'all', includeSubThreads: true })).map((meta) => meta.id).sort(),
    ).toEqual([parent.id, child.id].sort());

    expect((await store.list({ since: parent.updatedAt })).map((meta) => meta.id)).toEqual([
      parent.id,
    ]);
    expect(await store.list({ since: 'not-a-date' })).toEqual([]);

    const metas = await store.list({ viewerParticipantId: 'viewer' });
    expect(metas[0]).toMatchObject({
      title: 'Mine',
      resolvedTitle: 'Mine',
      sharedTitle: 'Shared',
      messageCount: 0,
    });
  });

  it('returns listByParent children', async () => {
    const parent = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    const child = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      parentConversationId: parent.id,
    });
    expect((await store.listByParent(parent.id)).map((conversation) => conversation.id)).toEqual([
      child.id,
    ]);
  });

  it('matches FileConversationStore list output for the same documents', async () => {
    const documents = [
      {
        id: 'conv-a',
        schemaVersion: '2.0' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
        title: 'A',
        tags: ['one', 'two'],
        activeBranchHead: 'm1',
        messages: {
          m1: message('m1', 'conv-a', 'agent', 'operator'),
        },
      },
      {
        id: 'conv-b',
        schemaVersion: '2.0' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        status: 'archived' as const,
        tags: ['one'],
        activeBranchHead: '',
        messages: {},
      },
      {
        id: 'conv-c',
        schemaVersion: '2.0' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        parentConversationId: 'conv-a',
        activeBranchHead: '',
        messages: {},
      },
    ];

    const memory = new MemoryStorage();
    const fileStore = new FileConversationStore(memory);
    for (const document of documents) {
      await memory.writeJson(`conversations/${document.id}.json`, document);
      await store.importConversation(document);
    }

    const filters = [
      {},
      { status: 'all' as const },
      { status: 'all' as const, includeSubThreads: true },
      { tags: ['one'] },
      { tags: ['one', 'two'] },
      { participantId: 'agent' },
    ];
    for (const filter of filters) {
      const fileMetas = (await fileStore.list(filter)).sort((a, b) => a.id.localeCompare(b.id));
      const sqlMetas = (await store.list(filter)).sort((a, b) => a.id.localeCompare(b.id));
      expect(sqlMetas).toEqual(fileMetas);
    }
  });

  it('matches UsageQuery totals against the file store', async () => {
    const conversationId = 'conv-usage';
    const usage = {
      input: 10,
      output: 5,
      reasoning: 2,
      cache: { read: 1, write: 3 },
      cost: 0.25,
      modelId: 'model',
      providerId: 'provider',
    };
    const document = {
      id: conversationId,
      schemaVersion: '2.0' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      activeBranchHead: 'm1',
      messages: {
        m1: {
          ...message('m1', conversationId, 'agent', 'operator'),
          role: 'assistant' as const,
          usage,
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      },
    };

    const memory = new MemoryStorage();
    const fileStore = new FileConversationStore(memory);
    await memory.writeJson(`conversations/${conversationId}.json`, document);
    await store.importConversation(document);

    const fileReport = await new UsageQuery(fileStore).query({});
    const sqlReport = await new UsageQuery(store).query({});
    expect(sqlReport).toEqual(fileReport);
  });
});
