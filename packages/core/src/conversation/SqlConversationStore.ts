import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import type {
  ConversationData,
  ConversationEventMetadata,
  ConversationFilter,
  ConversationMeta,
  ConversationOrigin,
  ConversationStatus,
  JSONValue,
  MessageData,
  MessageRole,
  MessageStatus,
  MessageType,
  ToolCallData,
  ToolCallResult,
} from '@legion-collective/types';
import { ConversationNotFoundError } from '../errors/LegionError.js';
import type { EventBus } from '../events/EventBus.js';
import { withKeyedLock } from '../storage/keyed-lock.js';
import { createConversationId, nowIso } from '../util/ids.js';
import {
  getConversationEventMetadata,
  parseConversationTimestampMs,
  resolveConversationTitle,
  timestampIsAtOrAfter,
} from './conversation-metadata.js';
import type {
  ConversationMutationGuard,
  ConversationMutationResult,
  ConversationStore,
} from './ConversationStore.js';

const conversationLocks = new WeakMap<object, Map<string, Promise<void>>>();

function* batches<T>(items: T[], size: number): Generator<T[]> {
  for (let offset = 0; offset < items.length; offset += size) {
    yield items.slice(offset, offset + size);
  }
}

export class SqlConversationStore implements ConversationStore {
  private readonly locks: Map<string, Promise<void>>;

  constructor(
    private db: Knex,
    private eventBus?: EventBus,
  ) {
    let locks = conversationLocks.get(db);
    if (!locks) {
      locks = new Map();
      conversationLocks.set(db, locks);
    }
    this.locks = locks;
  }

  private key(conversationId: string): string {
    return `conversations/${conversationId}`;
  }

  async create(
    data: Omit<ConversationData, 'id' | 'createdAt' | 'updatedAt'>,
    guard?: ConversationMutationGuard,
  ): Promise<ConversationData> {
    if (guard?.signal?.aborted) throw new Error('Conversation creation aborted before persistence');
    const parentConversationId = data.parentConversationId;
    const now = nowIso();
    const id = createConversationId();
    const messages: Record<string, MessageData> = {};
    for (const [messageId, message] of Object.entries(data.messages ?? {})) {
      messages[messageId] = { ...message, conversationId: id };
    }
    const conversation: ConversationData = {
      ...data,
      messages,
      id,
      createdAt: now,
      updatedAt: now,
    };

    const persist = async (): Promise<ConversationData> => {
      if (guard?.signal?.aborted) {
        throw new Error('Conversation creation aborted before persistence');
      }
      await this.db.transaction(async (trx) => {
        if (parentConversationId) {
          const parent = await trx('conversations').where({ id: parentConversationId }).first('id');
          if (!parent) throw new ConversationNotFoundError(parentConversationId);
        }
        await insertConversation(trx, conversation);
      });
      return conversation;
    };

    const persisted = parentConversationId
      ? await withKeyedLock(this.locks, this.key(parentConversationId), persist)
      : await persist();
    this.eventBus?.emit('conversation:created', {
      conversation: getConversationEventMetadata(persisted),
    });
    return structuredClone(persisted);
  }

  async load(conversationId: string): Promise<ConversationData | null> {
    return this.db.transaction((trx) => this.loadWith(trx, conversationId));
  }

  async loadWorkspaceOverride(
    conversationId: string,
    participantId: string,
  ): Promise<string | undefined> {
    const row = await this.db<ConversationRow>('conversations')
      .where({ id: conversationId })
      .first('workspace_by_participant_json');
    const overrides = row && parseJson<Record<string, string>>(row.workspace_by_participant_json);
    return overrides && Object.hasOwn(overrides, participantId)
      ? overrides[participantId]
      : undefined;
  }

  async exists(conversationId: string): Promise<boolean> {
    const row = await this.db('conversations').where({ id: conversationId }).first('id');
    return Boolean(row);
  }

  async importConversation(
    data: ConversationData,
    executor?: Knex | Knex.Transaction,
  ): Promise<void> {
    const snapshot = structuredClone(data);
    if (executor?.isTransaction) await insertConversation(executor, snapshot);
    else await (executor ?? this.db).transaction((trx) => insertConversation(trx, snapshot));
  }

  async list(filter: ConversationFilter = {}): Promise<ConversationMeta[]> {
    const sinceMs = filter.since ? parseConversationTimestampMs(filter.since) : undefined;
    if (filter.since && sinceMs === undefined) return [];
    return this.db.transaction((trx) => this.listWith(trx, filter, sinceMs));
  }

  private async listWith(
    trx: Knex.Transaction,
    filter: ConversationFilter,
    sinceMs?: number,
  ): Promise<ConversationMeta[]> {
    let query = trx('conversations').select('*');
    if ((filter.status ?? 'active') !== 'all') {
      query = query.where('status_effective', filter.status ?? 'active');
    }
    if (!filter.includeSubThreads) query = query.whereNull('parent_conversation_id');
    if (sinceMs !== undefined) query = query.where('updated_at_ms', '>=', sinceMs);

    for (const tag of filter.tags ?? []) {
      query = query.whereExists(function (this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('conversation_tags')
          .whereRaw('?? = ??', ['conversation_tags.conversation_id', 'conversations.id'])
          .andWhere('conversation_tags.tag', tag);
      });
    }

    if (filter.participantId) {
      const participantId = filter.participantId;
      query = query.whereExists(function (this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('conversation_participants')
          .whereRaw('?? = ??', ['conversation_participants.conversation_id', 'conversations.id'])
          .andWhere('conversation_participants.participant_id', participantId);
      });
    }

    const candidates = (await query.orderBy([
      { column: 'updated_at_ms', order: 'desc' },
      { column: 'id', order: 'asc' },
    ])) as ConversationRow[];
    const { since } = filter;
    const rows = since
      ? candidates.filter((row) => timestampIsAtOrAfter(row.updated_at, since))
      : candidates;
    const ids = rows.map((row) => row.id);

    const messageCounts = new Map<string, number>();
    const participants = new Map<string, string[]>();
    for (const batch of batches(ids, 500)) {
      const countRows = (await trx('messages')
        .select('conversation_id')
        .count('* as count')
        .whereIn('conversation_id', batch)
        .groupBy('conversation_id')) as Array<{ conversation_id: string; count: number | string }>;
      for (const row of countRows) {
        messageCounts.set(row.conversation_id, Number(row.count));
      }
      const participantRows = (await trx('conversation_participants')
        .select('*')
        .whereIn('conversation_id', batch)
        .orderBy('first_seq', 'asc')) as ParticipantRow[];
      for (const row of participantRows) {
        const list = participants.get(row.conversation_id) ?? [];
        list.push(row.participant_id);
        participants.set(row.conversation_id, list);
      }
    }

    return rows.map((row) => {
      const metadata = rowToMetadata(row, participants.get(row.id) ?? []);
      const resolvedTitle = resolveConversationTitle(
        {
          title: row.title ?? undefined,
          titles: parseJson<Record<string, string>>(row.titles_json),
        },
        filter.viewerParticipantId,
      );
      return {
        ...metadata,
        title: resolvedTitle,
        resolvedTitle,
        sharedTitle: row.title ?? undefined,
        messageCount: messageCounts.get(row.id) ?? 0,
      };
    });
  }

  async listByParent(parentId: string): Promise<ConversationData[]> {
    const rows = (await this.db('conversations')
      .select('id')
      .where({ parent_conversation_id: parentId })
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')) as Array<{ id: string }>;
    const results: ConversationData[] = [];
    for (const row of rows) {
      const conversation = await this.load(row.id);
      if (conversation) results.push(conversation);
    }
    return results;
  }

  async delete(conversationId: string): Promise<void> {
    await withKeyedLock(this.locks, this.key(conversationId), async () => {
      await this.db.transaction(async (trx) => {
        const root = await trx('conversations').where({ id: conversationId }).first('id');
        if (!root) return;
        const descendants = await collectDescendantIds(trx, conversationId);
        for (const id of descendants.reverse()) {
          await trx('conversations').where({ id }).del();
        }
        await trx('conversations').where({ id: conversationId }).del();
      });
    });
  }

  async mutate(
    conversationId: string,
    callback: (conversation: ConversationData) => ConversationData | Promise<ConversationData>,
    guard?: ConversationMutationGuard,
  ): Promise<ConversationMutationResult> {
    return withKeyedLock(this.locks, this.key(conversationId), async () => {
      const before = await this.load(conversationId);
      assertMutationHead(before, conversationId, guard);
      const candidate = structuredClone(await callback(structuredClone(before)));
      if (candidate.id !== before.id) throw new Error('Conversation id is immutable');
      if (!isDeepStrictEqual(candidate.origin, before.origin)) {
        throw new Error('Conversation origin is immutable');
      }
      const changed = !isDeepStrictEqual(candidate, before);
      await this.db.transaction(async (trx) => {
        const current = await this.loadWith(trx, conversationId);
        assertMutationHead(current, conversationId, guard);
        if (!isDeepStrictEqual(current, before))
          throw new Error('Conversation changed during mutation');
        if (!changed) return;
        if (guard?.signal?.aborted) {
          throw new Error('Conversation mutation aborted before persistence');
        }
        candidate.updatedAt = nowIso();
        await this.persistDiff(trx, current, candidate);
      });
      if (changed) {
        const beforeMetadata = getConversationEventMetadata(before);
        const afterMetadata = getConversationEventMetadata(candidate);
        if (!isDeepStrictEqual(beforeMetadata, afterMetadata)) {
          this.eventBus?.emit('conversation:updated', {
            conversationId,
            before: beforeMetadata,
            after: afterMetadata,
          });
        }
      }
      return { before, after: candidate, changed };
    });
  }

  async appendMessage(conversationId: string, message: MessageData): Promise<void> {
    await this.mutate(conversationId, (conversation) => ({
      ...conversation,
      messages: { ...conversation.messages, [message.id]: message },
    }));
  }

  async updateMessage(
    conversationId: string,
    messageId: string,
    patch: Partial<MessageData>,
  ): Promise<void> {
    await this.mutate(conversationId, (conversation) => {
      const existing = conversation.messages[messageId];
      if (!existing) throw new ConversationNotFoundError(`${conversationId}#${messageId}`);
      return {
        ...conversation,
        messages: { ...conversation.messages, [messageId]: { ...existing, ...patch } },
      };
    });
  }

  async updateHead(conversationId: string, newHeadId: string): Promise<void> {
    await this.mutate(conversationId, (conversation) => ({
      ...conversation,
      activeBranchHead: newHeadId,
    }));
  }

  private async persistDiff(
    trx: Knex.Transaction,
    current: ConversationData,
    persisted: ConversationData,
  ): Promise<void> {
    await trx('conversations').where({ id: persisted.id }).update(conversationRow(persisted));
    await writeTags(trx, persisted.id, persisted.tags);

    const currentIds = new Set(Object.keys(current.messages));
    const nextIds = new Set(Object.keys(persisted.messages));
    for (const id of currentIds) {
      if (!nextIds.has(id)) {
        await trx('messages').where({ conversation_id: persisted.id, id }).del();
      }
    }

    const maxRow = (await trx('messages')
      .where({ conversation_id: persisted.id })
      .max('seq as max')
      .first()) as { max: number | string | null } | undefined;
    let nextSeq = Number(maxRow?.max ?? 0);

    for (const [id, message] of Object.entries(persisted.messages)) {
      if (currentIds.has(id)) {
        if (!isDeepStrictEqual(message, current.messages[id])) {
          await trx('messages')
            .where({ conversation_id: persisted.id, id })
            .update(messageFields(persisted.id, id, message));
        }
      } else {
        nextSeq += 1;
        await trx('messages').insert({ ...messageFields(persisted.id, id, message), seq: nextSeq });
      }
    }

    const participantRows = (await trx('messages')
      .select('sender_id', 'recipient_id')
      .where({ conversation_id: persisted.id })
      .orderBy('seq', 'asc')) as Array<{ sender_id: string; recipient_id: string }>;
    await writeParticipants(trx, persisted.id, participantsFromRows(participantRows));
  }

  private async loadWith(
    executor: Knex | Knex.Transaction,
    conversationId: string,
  ): Promise<ConversationData | null> {
    const row = (await executor('conversations').where({ id: conversationId }).first()) as
      ConversationRow | undefined;
    if (!row) return null;
    const messageRows = (await executor('messages')
      .where({ conversation_id: conversationId })
      .orderBy('seq', 'asc')) as MessageRow[];
    const messages: Record<string, MessageData> = {};
    for (const messageRow of messageRows) {
      messages[messageRow.id] = rowToMessage(messageRow);
    }
    return rowToConversation(row, messages);
  }
}

function assertMutationHead(
  conversation: ConversationData | null,
  id: string,
  guard?: ConversationMutationGuard,
): asserts conversation is ConversationData {
  if (!conversation) throw new ConversationNotFoundError(id);
  if (
    guard?.expectedActiveBranchHead !== undefined &&
    guard.expectedActiveBranchHead !== conversation.activeBranchHead
  ) {
    throw new Error(
      `Conversation active branch head changed: expected ${guard.expectedActiveBranchHead}, got ${conversation.activeBranchHead}`,
    );
  }
}

interface ConversationRow {
  id: string;
  schema_version: string;
  created_at: string;
  updated_at: string;
  updated_at_ms: number | string;
  title: string | null;
  status: string | null;
  status_effective: string;
  active_branch_head: string;
  parent_conversation_id: string | null;
  parent_tool_call_id: string | null;
  origin_json: string | null;
  titles_json: string | null;
  tags_json: string | null;
  middleware_state_json: string | null;
  workspace_by_participant_json: string | null;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  seq: number | string;
  parent_id: string | null;
  sender_id: string;
  recipient_id: string;
  reply_to: string | null;
  role: string;
  content: string;
  reasoning: string | null;
  type: string | null;
  status: string;
  timestamp: string;
  timestamp_ms: number | string;
  internal: number | boolean | null;
  edit_of: string | null;
  superseded_by: string | null;
  pruned_at: string | null;
  pruned_by: string | null;
  compacts_json: string | null;
  tool_calls_json: string | null;
  tool_results_json: string | null;
  usage_input: number | string | null;
  usage_output: number | string | null;
  usage_reasoning: number | string | null;
  usage_cache_read: number | string | null;
  usage_cache_write: number | string | null;
  usage_cost: number | string | null;
  usage_model_id: string | null;
  usage_provider_id: string | null;
}

interface ParticipantRow {
  conversation_id: string;
  participant_id: string;
  first_seq: number | string;
}

function toEpochMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function parseJson<T>(value: string | null): T | undefined {
  return value === null ? undefined : (JSON.parse(value) as T);
}

function conversationRow(data: ConversationData): Record<string, unknown> {
  return {
    id: data.id,
    schema_version: data.schemaVersion,
    created_at: data.createdAt,
    updated_at: data.updatedAt,
    updated_at_ms: toEpochMs(data.updatedAt),
    title: data.title ?? null,
    status: data.status ?? null,
    status_effective: data.status ?? 'active',
    active_branch_head: data.activeBranchHead,
    parent_conversation_id: data.parentConversationId ?? null,
    parent_tool_call_id: data.parentToolCallId ?? null,
    origin_json: data.origin === undefined ? null : JSON.stringify(data.origin),
    titles_json: data.titles === undefined ? null : JSON.stringify(data.titles),
    tags_json: data.tags === undefined ? null : JSON.stringify(data.tags),
    middleware_state_json:
      data.middlewareState === undefined ? null : JSON.stringify(data.middlewareState),
    workspace_by_participant_json:
      data.workspaceByParticipant === undefined
        ? null
        : JSON.stringify(data.workspaceByParticipant),
  };
}

function rowToConversation(
  row: ConversationRow,
  messages: Record<string, MessageData>,
): ConversationData {
  const conversation: ConversationData = {
    id: row.id,
    schemaVersion: row.schema_version as ConversationData['schemaVersion'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    activeBranchHead: row.active_branch_head,
    messages,
  };
  if (row.title !== null) conversation.title = row.title;
  const titles = parseJson<Record<string, string>>(row.titles_json);
  if (titles !== undefined) conversation.titles = titles;
  if (row.status !== null) conversation.status = row.status as ConversationStatus;
  const tags = parseJson<string[]>(row.tags_json);
  if (tags !== undefined) conversation.tags = tags;
  const origin = parseJson<ConversationOrigin>(row.origin_json);
  if (origin !== undefined) conversation.origin = origin;
  const middlewareState = parseJson<Record<string, Record<string, JSONValue>>>(
    row.middleware_state_json,
  );
  if (middlewareState !== undefined) conversation.middlewareState = middlewareState;
  const workspaceByParticipant = parseJson<Record<string, string>>(
    row.workspace_by_participant_json,
  );
  if (workspaceByParticipant !== undefined)
    conversation.workspaceByParticipant = workspaceByParticipant;
  if (row.parent_conversation_id !== null) {
    conversation.parentConversationId = row.parent_conversation_id;
  }
  if (row.parent_tool_call_id !== null) conversation.parentToolCallId = row.parent_tool_call_id;
  return conversation;
}

function rowToMetadata(row: ConversationRow, participants: string[]): ConversationEventMetadata {
  return {
    id: row.id,
    title: row.title ?? undefined,
    titles: parseJson<Record<string, string>>(row.titles_json),
    status: row.status_effective as ConversationStatus,
    tags: parseJson<string[]>(row.tags_json) ?? [],
    origin: parseJson<ConversationOrigin>(row.origin_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    participants,
    parentConversationId: row.parent_conversation_id ?? undefined,
    parentToolCallId: row.parent_tool_call_id ?? undefined,
  };
}

function messageFields(
  conversationId: string,
  id: string,
  message: MessageData,
): Record<string, unknown> {
  if (id !== message.id || conversationId !== message.conversationId) {
    throw new Error(`Message identity does not match its document key: ${conversationId}#${id}`);
  }
  return {
    id,
    conversation_id: conversationId,
    parent_id: message.parentId,
    sender_id: message.senderId,
    recipient_id: message.recipientId,
    reply_to: message.replyTo ?? null,
    role: message.role,
    content: message.content,
    reasoning: message.reasoning ?? null,
    type: message.type ?? null,
    status: message.status,
    timestamp: message.timestamp,
    timestamp_ms: toEpochMs(message.timestamp),
    internal: message.internal === undefined ? null : message.internal ? 1 : 0,
    edit_of: message.editOf ?? null,
    superseded_by: message.supersededBy ?? null,
    pruned_at: message.prunedAt ?? null,
    pruned_by: message.prunedBy ?? null,
    compacts_json: message.compacts === undefined ? null : JSON.stringify(message.compacts),
    tool_calls_json: message.toolCalls === undefined ? null : JSON.stringify(message.toolCalls),
    tool_results_json:
      message.toolResults === undefined ? null : JSON.stringify(message.toolResults),
    usage_input: message.usage?.input ?? null,
    usage_output: message.usage?.output ?? null,
    usage_reasoning: message.usage?.reasoning ?? null,
    usage_cache_read: message.usage?.cache.read ?? null,
    usage_cache_write: message.usage?.cache.write ?? null,
    usage_cost: message.usage?.cost ?? null,
    usage_model_id: message.usage?.modelId ?? null,
    usage_provider_id: message.usage?.providerId ?? null,
  };
}

function rowToMessage(row: MessageRow): MessageData {
  const message: MessageData = {
    id: row.id,
    parentId: row.parent_id ?? null,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    role: row.role as MessageRole,
    content: row.content,
    status: row.status as MessageStatus,
    timestamp: row.timestamp,
  };
  if (row.reply_to !== null) message.replyTo = row.reply_to;
  if (row.reasoning !== null) message.reasoning = row.reasoning;
  if (row.type !== null) message.type = row.type as MessageType;
  if (row.internal !== null) message.internal = Boolean(row.internal);
  if (row.edit_of !== null) message.editOf = row.edit_of;
  if (row.superseded_by !== null) message.supersededBy = row.superseded_by;
  if (row.pruned_at !== null) message.prunedAt = row.pruned_at;
  if (row.pruned_by !== null) message.prunedBy = row.pruned_by;
  const compacts = parseJson<string[]>(row.compacts_json);
  if (compacts !== undefined) message.compacts = compacts;
  const toolCalls = parseJson<ToolCallData[]>(row.tool_calls_json);
  if (toolCalls !== undefined) message.toolCalls = toolCalls;
  const toolResults = parseJson<ToolCallResult[]>(row.tool_results_json);
  if (toolResults !== undefined) message.toolResults = toolResults;
  if (row.usage_model_id !== null) {
    message.usage = {
      input: Number(row.usage_input ?? 0),
      output: Number(row.usage_output ?? 0),
      reasoning: Number(row.usage_reasoning ?? 0),
      cache: {
        read: Number(row.usage_cache_read ?? 0),
        write: Number(row.usage_cache_write ?? 0),
      },
      cost: Number(row.usage_cost ?? 0),
      modelId: row.usage_model_id,
      providerId: row.usage_provider_id ?? '',
    };
  }
  return message;
}

async function insertConversation(
  executor: Knex | Knex.Transaction,
  data: ConversationData,
): Promise<void> {
  await executor('conversations').insert(conversationRow(data));
  let seq = 0;
  // Even wide message rows stay below SQLite's 999-variable compatibility limit.
  for (const batch of batches(Object.entries(data.messages), 25)) {
    await executor('messages').insert(
      batch.map(([key, message]) => ({
        ...messageFields(data.id, key, message),
        seq: ++seq,
      })),
    );
  }
  await writeTags(executor, data.id, data.tags);
  await writeParticipants(executor, data.id, computeParticipants(Object.values(data.messages)));
}

async function writeTags(
  executor: Knex | Knex.Transaction,
  conversationId: string,
  tags: string[] | undefined,
): Promise<void> {
  await executor('conversation_tags').where({ conversation_id: conversationId }).del();
  const uniqueTags = tags ? [...new Set(tags)] : [];
  for (const batch of batches(uniqueTags, 300)) {
    await executor('conversation_tags').insert(
      batch.map((tag) => ({ conversation_id: conversationId, tag })),
    );
  }
}

async function writeParticipants(
  executor: Knex | Knex.Transaction,
  conversationId: string,
  participants: string[],
): Promise<void> {
  await executor('conversation_participants').where({ conversation_id: conversationId }).del();
  let firstSeq = 0;
  for (const batch of batches(participants, 300)) {
    await executor('conversation_participants').insert(
      batch.map((participantId) => ({
        conversation_id: conversationId,
        participant_id: participantId,
        first_seq: ++firstSeq,
      })),
    );
  }
}

function computeParticipants(messages: MessageData[]): string[] {
  const participants = new Set<string>();
  for (const message of messages) {
    participants.add(message.senderId);
    participants.add(message.recipientId);
  }
  return [...participants];
}

function participantsFromRows(rows: Array<{ sender_id: string; recipient_id: string }>): string[] {
  const participants = new Set<string>();
  for (const row of rows) {
    participants.add(row.sender_id);
    participants.add(row.recipient_id);
  }
  return [...participants];
}

async function collectDescendantIds(
  executor: Knex | Knex.Transaction,
  rootId: string,
): Promise<string[]> {
  const descendants: string[] = [];
  const visited = new Set([rootId]);
  let frontier = [rootId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const batch of batches(frontier, 500)) {
      const rows = (await executor('conversations')
        .select('id')
        .whereIn('parent_conversation_id', batch)) as Array<{ id: string }>;
      for (const { id } of rows) {
        if (visited.has(id)) continue;
        visited.add(id);
        next.push(id);
        descendants.push(id);
      }
    }
    frontier = next;
  }
  return descendants;
}
