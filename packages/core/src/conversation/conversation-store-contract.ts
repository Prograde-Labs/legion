import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EventBus } from '../events/EventBus.js';
import { ConversationNotFoundError } from '../errors/LegionError.js';
import type { ConversationStore } from './ConversationStore.js';

export interface ConversationStoreHandle {
  store: ConversationStore;
  sibling(): ConversationStore;
  eventBus: EventBus;
  close(): Promise<void>;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function message(id: string, conversationId: string, senderId = 'agent', recipientId = 'operator') {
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

export function runConversationStoreContract(
  name: string,
  makeStore: () => Promise<ConversationStoreHandle>,
): void {
  describe(`ConversationStore contract: ${name}`, () => {
    let handle: ConversationStoreHandle;

    beforeEach(async () => {
      handle = await makeStore();
    });

    afterEach(async () => {
      await handle.close();
    });

    it('creates, loads, and checks existence', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      expect(created.id).toMatch(/^conv-/);
      expect(await handle.store.exists(created.id)).toBe(true);
      expect(await handle.store.load(created.id)).toEqual(created);
      expect(await handle.store.load('conv-missing')).toBeNull();
    });

    it('appends messages, patches them, and moves the head', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      await handle.store.appendMessage(created.id, message('m1', created.id, 'operator', 'agent'));
      await handle.store.updateHead(created.id, 'm1');
      await handle.store.updateMessage(created.id, 'm1', { content: 'edited' });
      const loaded = await handle.store.load(created.id);
      expect(loaded?.messages['m1'].content).toBe('edited');
      expect(loaded?.activeBranchHead).toBe('m1');
    });

    it('rejects a stale active branch guard before writing', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      await expect(
        handle.store.mutate(created.id, (conversation) => conversation, {
          expectedActiveBranchHead: 'wrong',
        }),
      ).rejects.toThrow('Conversation active branch head changed');
    });

    it('checks mutation abort after the callback and before persistence', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      const controller = new AbortController();
      await expect(
        handle.store.mutate(
          created.id,
          (conversation) => {
            controller.abort();
            return { ...conversation, title: 'changed' };
          },
          { signal: controller.signal },
        ),
      ).rejects.toThrow('aborted before persistence');
      expect((await handle.store.load(created.id))?.title).toBeUndefined();
    });

    it('rejects id and origin mutations', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      await expect(
        handle.store.mutate(created.id, (conversation) => ({ ...conversation, id: 'other' })),
      ).rejects.toThrow('Conversation id is immutable');
      expect(await handle.store.exists('other')).toBe(false);

      await expect(
        handle.store.mutate(created.id, (conversation) => ({
          ...conversation,
          origin: { kind: 'tool', participantId: 'agent' },
        })),
      ).rejects.toThrow('Conversation origin is immutable');
      await expect(
        handle.store.mutate(created.id, (conversation) => ({
          ...conversation,
          origin: { kind: 'participant', participantId: 'operator' },
        })),
      ).rejects.toThrow('Conversation origin is immutable');
    });

    it('emits created and updated events', async () => {
      const events: string[] = [];
      handle.eventBus.on('conversation:created', () => events.push('created'));
      handle.eventBus.on('conversation:updated', () => events.push('updated'));
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      expect(events).toEqual(['created']);
      await handle.store.mutate(created.id, (conversation) => ({
        ...conversation,
        title: 'named',
      }));
      expect(events).toEqual(['created', 'updated']);
    });

    it('round-trips optional fields and empty tags', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        title: 'Shared',
        titles: { viewer: 'Mine' },
        tags: [],
        origin: { kind: 'tool', participantId: 'agent' },
        middlewareState: { agent: { instance: { enabled: true } } },
      });
      const loaded = await handle.store.load(created.id);
      expect(loaded).toEqual(created);
      expect(loaded?.tags).toEqual([]);
    });

    it('lists active conversations by default and supports status, tags, and participants', async () => {
      const active = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        tags: ['one', 'two'],
      });
      const archived = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        status: 'archived',
        tags: ['one'],
      });
      const withParticipant = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      await handle.store.appendMessage(
        withParticipant.id,
        message('m1', withParticipant.id, 'agent-1'),
      );

      expect((await handle.store.list()).map((meta) => meta.id).sort()).toEqual(
        [active.id, withParticipant.id].sort(),
      );
      expect((await handle.store.list({ status: 'archived' })).map((meta) => meta.id)).toEqual([
        archived.id,
      ]);
      expect((await handle.store.list({ status: 'all' })).map((meta) => meta.id).sort()).toEqual(
        [active.id, archived.id, withParticipant.id].sort(),
      );
      expect((await handle.store.list({ tags: ['one', 'two'] })).map((meta) => meta.id)).toEqual([
        active.id,
      ]);
      expect(
        (await handle.store.list({ participantId: 'agent-1' })).map((meta) => meta.id),
      ).toEqual([withParticipant.id]);
    });

    it('lists by parent and excludes sub-threads by default', async () => {
      const parent = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      const child = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        parentConversationId: parent.id,
      });
      expect((await handle.store.list()).map((meta) => meta.id)).toEqual([parent.id]);
      expect(
        (await handle.store.list({ status: 'all', includeSubThreads: true }))
          .map((meta) => meta.id)
          .sort(),
      ).toEqual([parent.id, child.id].sort());
      expect(
        (await handle.store.listByParent(parent.id)).map((conversation) => conversation.id),
      ).toEqual([child.id]);
    });

    it('rejects a child of a missing parent', async () => {
      await expect(
        handle.store.create({
          schemaVersion: '2.0',
          activeBranchHead: '',
          messages: {},
          parentConversationId: 'conv-missing',
        }),
      ).rejects.toThrow(ConversationNotFoundError);
    });

    it('deletes conversations and their descendants', async () => {
      const parent = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      const child = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        parentConversationId: parent.id,
      });
      const grandchild = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        parentConversationId: child.id,
      });
      const unrelated = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });

      await handle.store.delete(parent.id);
      expect(await handle.store.exists(parent.id)).toBe(false);
      expect(await handle.store.exists(child.id)).toBe(false);
      expect(await handle.store.exists(grandchild.id)).toBe(false);
      expect(await handle.store.exists(unrelated.id)).toBe(true);

      await handle.store.delete(parent.id);
    });

    it('serializes mutations across sibling stores', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      const sibling = handle.sibling();
      const order: string[] = [];
      await Promise.all([
        handle.store.mutate(created.id, async (conversation) => {
          order.push('a:start');
          await delay(10);
          order.push('a:end');
          return { ...conversation, title: 'a' };
        }),
        sibling.mutate(created.id, (conversation) => {
          order.push('b:start');
          order.push('b:end');
          return { ...conversation, title: 'b' };
        }),
      ]);
      expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
      expect((await handle.store.load(created.id))?.title).toBe('b');
    });
  });
}
