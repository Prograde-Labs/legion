<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useToolStream } from '../composables/useToolStream.js';
import { useWebSocket } from '../composables/useWebSocket.js';
import MessagePart from './MessagePart.vue';
import ToolCallList from './ToolCallList.vue';
import { pairToolCalls, type LiveToolCall, type ToolCallPair } from './toolActivity.js';
import ForkControls from './ForkControls.vue';
import MessageActions from './MessageActions.vue';
import ApprovalCard from './ApprovalCard.vue';
import { useApprovals, type PendingApproval } from '../composables/useApprovals.js';
import { useAuth } from '../composables/useAuth.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useParticipants } from '../composables/useParticipants.js';
import { friendlyToolError } from '../composables/friendlyToolError.js';
import type {
  DetailLevel,
  MessageData,
  StreamChunk,
  ToolCallResult,
} from '@legion-collective/types';

// Shape returned by the get_conversation tool (messages already as ordered array).
type MessageWithAlternates = MessageData & {
  alternates?: Array<{ id: string; content: string; timestamp: string; status: string }>;
};

const props = defineProps<{
  conversationId: string | null;
  highlight?: { outboundMessageId?: string; replyMessageId?: string } | null;
  compactTarget?: string;
}>();

const emit = defineEmits<{
  open: [tool: string, payload: Record<string, unknown>];
  created: [conversationId: string];
  toolResultsLoaded: [conversationId: string, results: ToolCallResult[]];
  sendFailed: [failure: { conversationId: string | null; original: string; reason: string }];
}>();

const { execute } = useLegionApi();

const approvals = useApprovals();
const auth = useAuth();
const toolAccess = useToolAccess();
const { participants } = useParticipants();
const participantNames = computed(
  () => new Map(participants.value.map((participant) => [participant.id, participant.name])),
);

interface ConversationResponse {
  id: string;
  title?: string;
  messages: MessageWithAlternates[];
}

const messages = ref<MessageWithAlternates[]>([]);
const latestLoad = shallowRef<Promise<boolean> | null>(null);
const error = ref<string | null>(null);
const streamError = ref<string | null>(null);
const streamTimedOut = ref<number | null>(null);
const loadingSavedReply = ref(false);
const switchingBranch = ref(false);
const tailEl = ref<HTMLElement | null>(null);
const transcriptEl = ref<HTMLElement | null>(null);
const followTail = ref(true);
let loadSeq = 0;
let sendSeq = 0;
let lastHighlight: string | undefined;

interface LiveTurn {
  message: MessageData;
  calls: Array<LiveToolCall & { index: number }>;
  savedId?: string;
}

interface LiveRun {
  conversationId: string | null;
  outbound: MessageData;
  original: string;
  detail: DetailLevel;
  priorMessageIds: Set<string>;
  turns: LiveTurn[];
  finished: boolean;
  replyId?: string;
}

const liveRun = ref<LiveRun | null>(null);
const visibleRun = computed(() => {
  const run = liveRun.value;
  if (!run) return null;
  return run.conversationId === props.conversationId ||
    (props.conversationId === null && run.outbound.conversationId === '' && loadingSavedReply.value)
    ? run
    : null;
});
// Keep Vue's row keys stable when temporary messages acquire persisted IDs.
const savedRowKeys = new Map<string, string>();
const currentTurn = computed(() => liveRun.value?.turns.at(-1));
const savedRows = computed(() =>
  messages.value.map((message) => ({
    key: savedRowKeys.get(message.id) ?? message.id,
    message,
    live: false,
    streaming: false,
    calls: undefined as LiveTurn['calls'] | undefined,
  })),
);
const rows = computed(() => {
  const run = visibleRun.value;
  if (!run) return savedRows.value;
  const reservedId = earlyReplyId(run, currentTurn.value);
  const saved = savedRows.value.filter(({ message }) => message.id !== reservedId);
  const draft = run.outbound.conversationId === '';
  if (draft && !messages.value.some((message) => isDraftOutbound(message, run))) {
    saved.push({
      key: run.outbound.id,
      message: run.outbound,
      live: true,
      streaming: false,
      calls: undefined,
    });
  }
  for (const turn of run.turns) {
    const calls = run.detail === 'minimal' ? [] : turn.calls;
    if (turn.savedId || (!turn.message.content && !turn.message.reasoning && !calls.length)) {
      continue;
    }
    saved.push({
      key: turn.message.id,
      message: turn.message,
      live: true,
      streaming: turn === currentTurn.value && !run.finished,
      calls,
    });
  }
  return saved;
});

function earlyReplyId(run: LiveRun, turn: LiveTurn | undefined): string | undefined {
  if (!turn || turn.savedId) return;
  if (run.replyId) return run.replyId;
  const preview = turn.message.content;
  const reasoning = turn.message.reasoning ?? '';
  if (!preview && !reasoning) return;
  // History may include the reply before its text has streamed. Keep the preview
  // until the terminal packet supplies the exact ID for the keyed handoff.
  return [...messages.value]
    .reverse()
    .find(
      (message) =>
        !run.priorMessageIds.has(message.id) &&
        !savedRowKeys.has(message.id) &&
        message.senderId === turn.message.senderId &&
        message.recipientId === turn.message.recipientId &&
        message.role === 'assistant' &&
        (preview
          ? message.content.startsWith(preview)
          : !message.reasoning || message.reasoning.startsWith(reasoning)),
    )?.id;
}

function isDraftOutbound(message: MessageData, run: LiveRun): boolean {
  return (
    message.role === 'user' &&
    message.senderId === run.outbound.senderId &&
    message.recipientId === run.outbound.recipientId &&
    message.content === run.outbound.content
  );
}

function reconcileLiveRows(saved: MessageWithAlternates[], conversationId: string): void {
  const run = liveRun.value;
  if (!run || run.conversationId !== conversationId) return;

  if (run.outbound.conversationId === '' && run.finished) {
    const outbound = saved.find((message) => isDraftOutbound(message, run));
    if (outbound) savedRowKeys.set(outbound.id, run.outbound.id);
  }
  for (const turn of run.turns) {
    if (turn.savedId) continue;
    const replyId = turn === currentTurn.value && run.finished ? run.replyId : undefined;
    const callIds = new Set(turn.calls.map((call) => call.id));
    const match = saved.find(
      (message) =>
        message.id === replyId ||
        (message.senderId === turn.message.senderId &&
          !run.priorMessageIds.has(message.id) &&
          !savedRowKeys.has(message.id) &&
          message.toolCalls?.some((call) => callIds.has(call.id))),
    );
    if (match) {
      turn.savedId = match.id;
      savedRowKeys.set(match.id, turn.message.id);
    }
  }
  if (run.finished) liveRun.value = null;
}

function load(): Promise<boolean> {
  const conversationId = props.conversationId;
  if (!conversationId) return Promise.resolve(false);
  error.value = null;
  const request = fetchHistory(conversationId, ++loadSeq);
  latestLoad.value = request;
  return request;
}

async function fetchHistory(conversationId: string, seq: number): Promise<boolean> {
  try {
    const data = await execute<ConversationResponse>('get_conversation', { conversationId });
    if (seq !== loadSeq) return false;
    reconcileLiveRows(data.messages, conversationId);
    messages.value = data.messages;
    emit(
      'toolResultsLoaded',
      conversationId,
      data.messages.flatMap((message) => message.toolResults ?? []),
    );
    return true;
  } catch (err) {
    if (seq === loadSeq) error.value = friendlyToolError(err);
    return false;
  } finally {
    if (seq === loadSeq) loadingSavedReply.value = false;
  }
}

function refresh(): Promise<boolean> {
  const conversationId = props.conversationId;
  if (!conversationId) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stop = watch(latestLoad, waitForHistory, { flush: 'sync' });
    function finish(success: boolean): void {
      stop();
      resolve(success);
    }
    function waitForHistory(request: Promise<boolean> | null): void {
      if (!request || conversationId !== props.conversationId) {
        finish(false);
        return;
      }
      void request.then((success) => {
        if (latestLoad.value === request) finish(success);
      });
    }
    void load();
  });
}

// Attach each pending approval to exactly one message: the first tool call in
// chain order whose name matches. Matching by tool name alone attached the
// same approval to every message that called that tool.
const approvalsByMessage = computed(() => {
  const map = new Map<string, PendingApproval[]>();
  if (!props.conversationId) return map;
  const used = new Set<string>();
  for (const message of messages.value) {
    for (const call of message.toolCalls ?? []) {
      const matches = approvals.pending.value.filter(
        (pending) =>
          pending.conversationId === props.conversationId &&
          pending.tool === call.name &&
          !used.has(pending.approvalId),
      );
      if (matches.length === 0) continue;
      map.set(message.id, [...(map.get(message.id) ?? []), ...matches]);
      for (const match of matches) used.add(match.approvalId);
    }
  }
  return map;
});

function approvalsFor(message: MessageWithAlternates): PendingApproval[] {
  return approvalsByMessage.value.get(message.id) ?? [];
}

type TranscriptRow = (typeof rows.value)[number];
interface ToolGroup {
  kind: 'tools';
  key: string;
  batches: Array<{ row: TranscriptRow; pairs: ToolCallPair[]; toolOnly: boolean }>;
  count: number;
  running: number;
  failed: number;
}

const transcript = computed(() => {
  const entries: Array<{ kind: 'message'; key: string; row: TranscriptRow } | ToolGroup> = [];
  let group: ToolGroup | undefined;
  for (const row of rows.value) {
    const { message } = row;
    const pairs = message.type === 'summary' ? [] : pairToolCalls(message, row.calls);
    const hasControls = !!message.alternates?.length || approvalsFor(message).length > 0;
    const toolOnly =
      pairs.length > 0 &&
      message.role === 'assistant' &&
      !message.content &&
      !message.reasoning &&
      !hasControls;
    if (!toolOnly) {
      entries.push({ kind: 'message', key: row.key, row });
      group = undefined;
    }
    if (!pairs.length) continue;

    if (!group) {
      // Reconciliation reuses the live row key when call IDs match saved history.
      group = {
        kind: 'tools',
        key: `tools:${row.key}`,
        batches: [],
        count: 0,
        running: 0,
        failed: 0,
      };
      entries.push(group);
    }
    group.batches.push({ row, pairs, toolOnly });
    group.count += pairs.length;
    group.running += pairs.filter(({ status }) => status === 'running').length;
    group.failed += pairs.filter(({ status }) => status === 'error').length;
  }
  return entries;
});

// Keep each open batch open when an approval or branch control splits or joins groups.
// Row keys already follow call identity across the live-to-saved handoff.
const openToolRows = ref(new Set<string>());

function isToolGroupOpen(group: ToolGroup): boolean {
  return group.batches.some(({ row }) => openToolRows.value.has(row.key));
}

function toggleToolGroup(group: ToolGroup, event: MouseEvent): void {
  // The browser can reveal a closed disclosure during Find in Page.
  const summary = event.currentTarget as HTMLElement;
  const details = summary.parentElement as HTMLDetailsElement;
  details.open = !details.open;
  for (const { row } of group.batches) {
    if (details.open) openToolRows.value.add(row.key);
    else openToolRows.value.delete(row.key);
  }
}

watch(transcript, (entries) => {
  const visibleOpenRows = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== 'tools' || !isToolGroupOpen(entry)) continue;
    for (const { row } of entry.batches) visibleOpenRows.add(row.key);
  }
  openToolRows.value = visibleOpenRows;
});

function authorFor(message: MessageData): string {
  return message.senderId === auth.participantId.value
    ? 'You'
    : participantNames.value.get(message.senderId) || message.senderId;
}

function isHighlighted(message: MessageData): boolean {
  return (
    message.id === props.highlight?.outboundMessageId ||
    message.id === props.highlight?.replyMessageId
  );
}

// Compact action (review feedback #11): manual compaction from the thread
// header, gated by the tool-access gate (Task 2) like MessageActions/ForkControls.
const canCompact = computed(() => toolAccess.can('compact_conversation') === 'auto');
const compacting = ref(false);
const compactConfirm = ref(false);
// Manual compaction needs an agentId summarizer. Follow the auto-compaction
// middleware's choice: the first active agent participant. Without one, the
// request still goes out WITHOUT agentId — the backend rejects agentId-less
// manual compaction ("Summary agent did not complete") and the raw error text
// surfaces via the compact-error banner (Task 11 humanizes residual errors).
async function compact(): Promise<void> {
  if (!props.conversationId) return;
  compacting.value = true;
  error.value = null;
  try {
    const agent = participants.value.find((p) => p.type === 'agent' && p.status !== 'retired');
    const messageIds = messages.value.map((m) => m.id);
    await execute('compact_conversation', {
      conversationId: props.conversationId,
      messageIds,
      ...(agent ? { agentId: agent.id } : {}),
    });
    await load();
  } catch (err) {
    error.value = friendlyToolError(err);
  } finally {
    compacting.value = false;
    compactConfirm.value = false;
  }
}

function onResolved(approvalId: string): void {
  approvals.removeLocal(approvalId);
}

const inlineApprovalIds = computed(
  () =>
    new Set(
      [...approvalsByMessage.value.values()].flatMap((list) => list.map((a) => a.approvalId)),
    ),
);
const tailApprovals = computed(() =>
  props.conversationId
    ? approvals.pending.value.filter(
        (p) =>
          p.conversationId === props.conversationId && !inlineApprovalIds.value.has(p.approvalId),
      )
    : [],
);

// Conversation-scoped activity: WebConnector does not forward eventBus events,
// so approvals and tool activity arrive through watch_activity. One Thread
// instance serves every conversation (ChatView swaps activeId), so restart the
// stream whenever the conversation changes.
const thinking = ref(false);
// watch_activity has no run-completion event, so an autonomous run would leave
// the indicator on forever. Fall back to a quiet-period inactivity deadline.
const THINKING_QUIET_MS = 60_000;
let thinkingTimer: ReturnType<typeof setTimeout> | null = null;

function clearThinkingTimer(): void {
  if (thinkingTimer !== null) {
    clearTimeout(thinkingTimer);
    thinkingTimer = null;
  }
}

/** Push the quiet-period deadline out on every activity chunk. */
function noteActivity(): void {
  clearThinkingTimer();
  thinkingTimer = setTimeout(() => {
    thinkingTimer = null;
    thinking.value = false;
  }, THINKING_QUIET_MS);
}

onUnmounted(clearThinkingTimer);

const activityStream = useToolStream(
  'watch_activity',
  () => (props.conversationId ? { conversationId: props.conversationId } : {}),
  {
    releaseOnAbort: true,
    onChunk: (chunk) => {
      noteActivity();
      if (chunk.type === 'iteration') {
        thinking.value = true;
      } else if (chunk.type === 'approval:requested' || chunk.type === 'approval:resolved') {
        void approvals.refresh().catch(() => {});
        void load();
      } else if (chunk.type === 'tool:result') {
        void load();
      }
    },
  },
);

// Live message delivery: watch_activity covers tool/approval activity but not
// plain messages from other participants. A conversation-scoped
// watch_conversation stream reloads the thread whenever a message is sent or
// delivered, so replies arrive without a manual refresh.
const conversationStream = useToolStream(
  'watch_conversation',
  () => (props.conversationId ? { conversationId: props.conversationId } : {}),
  {
    releaseOnAbort: true,
    onChunk: (chunk) => {
      const run = visibleRun.value;
      // The reply can be announced before communicate returns its stored ID.
      // Let the terminal refresh replace the preview in the same row.
      const awaitingReplyId = run && !run.finished && currentTurn.value;
      if (chunk.type === 'message:sent') {
        if (!awaitingReplyId || chunk.data.senderId !== run.outbound.recipientId) void load();
      } else if (chunk.type === 'message:delivered' && !awaitingReplyId) {
        void load();
      }
    },
  },
);

// A denied/unauthorized watch_conversation (e.g. non-participant or a missing
// grant) is non-blocking: the thread still loads/reloads, but the user should
// know live updates are off rather than silently missing replies.
const liveError = ref<string | null>(null);
watch(conversationStream.error, (err) => {
  liveError.value = err ? friendlyToolError(err) : null;
});
// A draft has no conversation stream to deny; do not carry the note over from
// the previous conversation.
watch(
  () => props.conversationId,
  (conversationId) => {
    if (!conversationId) liveError.value = null;
  },
);

watch(
  () => [useWebSocket().getConnectionId(), props.conversationId] as const,
  ([id, conversationId], _previous, onCleanup) => {
    // A conversation switch must not carry the previous thread's thinking
    // indicator (or its quiet-period deadline) into the new conversation.
    thinking.value = false;
    clearThinkingTimer();
    if (id && conversationId) {
      const controller = new AbortController();
      onCleanup(() => controller.abort());
      void activityStream.start(controller.signal).catch(() => undefined);
      void conversationStream.start(controller.signal).catch(() => undefined);
    }
  },
  { immediate: true },
);

watch(activityStream.error, (err) => {
  if (err) {
    thinking.value = false;
    clearThinkingTimer();
  }
});

let pendingArgs: {
  to: string;
  message: string;
  conversationId?: string;
  detail: DetailLevel;
} = {
  to: '',
  message: '',
  detail: 'full',
};
const stream = useToolStream('communicate', () => pendingArgs, {
  cancelOnUnmount: false,
  retainChunks: false,
  onChunk: (chunk: StreamChunk) => {
    const run = liveRun.value;
    if (!run || run.finished) return;
    if (chunk.type === 'call_timeout') {
      if (visibleRun.value) streamTimedOut.value = chunk.timeoutMs;
      return;
    }
    const previous = currentTurn.value;
    if (chunk.type === 'iteration_start' || !previous) {
      run.turns.push({
        message: {
          ...run.outbound,
          id: `live-reply-${sendSeq}-${run.turns.length}`,
          senderId: run.outbound.recipientId,
          recipientId: run.outbound.senderId,
          role: 'assistant',
          content: '',
        },
        calls: [],
      });
      // Tool-result events can arrive before the turn is stored. The next
      // iteration starts only after the preceding tool turn has been saved.
      if (visibleRun.value && previous?.calls.length && !previous.savedId) void load();
    }
    const turn = currentTurn.value;
    if (!turn) return;
    if (chunk.type === 'message_snapshot') {
      turn.message.content = chunk.content;
      turn.message.reasoning = run.detail === 'full' ? chunk.reasoning : undefined;
    } else if (chunk.type === 'text_delta') {
      turn.message.content += chunk.delta;
    } else if (chunk.type === 'reasoning_delta' && run.detail === 'full') {
      turn.message.reasoning = (turn.message.reasoning ?? '') + chunk.delta;
    } else if (chunk.type === 'tool_call_start') {
      turn.calls.push({
        id: chunk.id,
        index: chunk.index,
        name: chunk.name,
        preview: '',
      });
    } else if (chunk.type === 'tool_call_args_delta' && run.detail === 'full') {
      const call = turn.calls.find((call) => call.index === chunk.index);
      if (call) call.preview += chunk.delta;
    }
  },
});

function finishRun(reason?: string): void {
  const run = liveRun.value;
  if (!run || run.finished) return;
  const inView = visibleRun.value !== null;
  if (inView) {
    thinking.value = false;
    clearThinkingTimer();
  }
  const result = stream.result.value as {
    status?: string;
    error?: string;
    data?: { conversationId?: string; storedMessageId?: string };
  } | null;
  const conversationId = result?.data?.conversationId;
  const origin = run.conversationId ?? conversationId ?? null;
  run.finished = true;
  run.replyId = result?.data?.storedMessageId;
  if (run.conversationId) {
    if (inView) {
      loadingSavedReply.value = true;
      void load();
    } else {
      liveRun.value = null;
    }
  } else {
    if (conversationId) {
      if (inView || props.conversationId === conversationId) {
        loadingSavedReply.value = true;
        run.conversationId = conversationId;
        if (props.conversationId === conversationId) void load();
      } else {
        liveRun.value = null;
      }
      emit('created', conversationId);
    } else {
      liveRun.value = null;
    }
  }
  if (reason) emit('sendFailed', { conversationId: origin, original: run.original, reason });
}

watch(stream.done, (done) => {
  if (!done) return;
  const result = stream.result.value as { status?: string; error?: string } | null;
  const reason =
    result?.status === 'error' && result.error !== 'Runtime cancelled'
      ? friendlyToolError(result.error ?? 'The reply failed.')
      : undefined;
  finishRun(reason);
});
watch(stream.error, (err) => {
  if (!err || !liveRun.value || liveRun.value.finished) return;
  // A rejected Stop request leaves the original stream running.
  if (stream.active.value) {
    if (visibleRun.value) streamError.value = friendlyToolError(err);
  } else {
    finishRun(friendlyToolError(err));
  }
});

const connectionId = computed(() => useWebSocket().getConnectionId());
const startingSend = shallowRef<AbortController | null>(null);
watch(connectionId, (id, previous) => {
  if (previous && previous !== id && liveRun.value && !liveRun.value.finished) {
    startingSend.value?.abort();
    if (stream.active.value) stream.detach();
    finishRun('The connection was interrupted.');
  }
  if (id) void load();
});
onUnmounted(() => {
  loadSeq++;
  latestLoad.value = null;
  startingSend.value?.abort();
  if (stream.active.value) stream.detach();
});

const waitingForReply = computed(() => {
  const run = visibleRun.value;
  if (!run || run.finished) return thinking.value;
  const turn = currentTurn.value;
  return (
    !turn?.savedId &&
    !turn?.message.content &&
    !turn?.message.reasoning &&
    (run.detail === 'minimal' || !turn?.calls.length)
  );
});
const streaming = computed(() => Boolean(visibleRun.value && !visibleRun.value.finished));
const busy = computed(() =>
  Boolean(startingSend.value || (liveRun.value && !liveRun.value.finished)),
);

defineExpose({
  cancelStream: async (): Promise<void> => {
    if (streaming.value) await stream.cancel().catch(() => undefined);
  },
  refresh,
  send: async (
    to: string,
    message: string,
    detail: DetailLevel = 'full',
    original = message,
  ): Promise<void> => {
    if (busy.value || loadingSavedReply.value) return;
    streamError.value = null;
    streamTimedOut.value = null;
    thinking.value = false;
    clearThinkingTimer();
    liveRun.value = {
      conversationId: props.conversationId,
      original,
      outbound: {
        id: `live-outbound-${++sendSeq}`,
        parentId: null,
        conversationId: props.conversationId ?? '',
        senderId: auth.participantId.value ?? 'user',
        recipientId: to,
        role: 'user',
        content: message,
        timestamp: new Date().toISOString(),
        status: 'active',
      },
      detail,
      priorMessageIds: new Set(messages.value.map((message) => message.id)),
      turns: [],
      finished: false,
    };
    pendingArgs = {
      to,
      message,
      conversationId: props.conversationId ?? undefined,
      detail,
    };
    const controller = new AbortController();
    startingSend.value = controller;
    try {
      await stream.start(AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]));
    } catch (err) {
      if (!controller.signal.aborted) finishRun(friendlyToolError(err));
    } finally {
      startingSend.value = null;
    }
  },
  streaming,
  busy,
  canStop: computed(() => streaming.value && stream.active.value),
  stopping: computed(() => streaming.value && stream.cancelling.value),
  loadingSavedReply,
  hasDraftMessage: computed(() => visibleRun.value?.outbound.conversationId === ''),
  // Breadcrumb jump (dock sub-chat): scroll the main thread to a message by id.
  scrollToMessage,
  // Reply target for the CURRENT thread, derived from its own loaded messages
  // (last non-user message's recipientId == this conversation's other party).
  // ChatView uses this when the sidebar list hasn't loaded the conversation yet.
  threadRecipient: computed<string | null>(() => {
    const self = auth?.participantId?.value;
    for (let i = messages.value.length - 1; i >= 0; i--) {
      const m = messages.value[i];
      const sender = m.senderId;
      if (sender && sender !== self) return sender;
      const recipient = m.recipientId;
      if (recipient && recipient !== self) return recipient;
    }
    return null;
  }),
});

watch(
  () => props.conversationId,
  (conversationId, previousId) => {
    loadSeq++;
    latestLoad.value = null;
    lastHighlight = undefined;
    savedRowKeys.clear();
    messages.value = [];
    error.value = null;
    const promotingDraft =
      previousId === null &&
      liveRun.value?.outbound.conversationId === '' &&
      liveRun.value.conversationId === conversationId;
    if (!promotingDraft) openToolRows.value.clear();
    if (liveRun.value?.conversationId !== conversationId) {
      if (liveRun.value?.finished) liveRun.value = null;
      streamError.value = null;
      streamTimedOut.value = null;
      loadingSavedReply.value = false;
      followTail.value = true;
    }
    void load();
  },
  { immediate: true },
);

function onScroll(): void {
  const el = tailEl.value;
  if (el) followTail.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
}

function followLatest(): void {
  const el = tailEl.value;
  if (el && followTail.value) el.scrollTop = el.scrollHeight;
}

function jumpToLatest(): void {
  tailEl.value?.focus({ preventScroll: true });
  followTail.value = true;
  followLatest();
}

function scrollToMessage(messageId: string): boolean {
  const el = tailEl.value;
  const target = el?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
  if (!el || !target) return false;
  followTail.value = false;
  const anchor = target.closest('details[data-test="tool-group"]:not([open])') ?? target;
  const position = anchor.getBoundingClientRect();
  el.scrollTop +=
    position.top - el.getBoundingClientRect().top - (el.clientHeight - position.height) / 2;
  return true;
}

watch([tailEl, transcriptEl], ([tail, transcript], _previous, onCleanup) => {
  if (!tail || !transcript || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(followLatest);
  observer.observe(tail);
  observer.observe(transcript);
  onCleanup(() => observer.disconnect());
});

watch(
  [
    () => props.highlight?.replyMessageId ?? props.highlight?.outboundMessageId,
    messages,
    currentTurn,
    () => currentTurn.value?.message.content,
    () => currentTurn.value?.message.reasoning,
    () => currentTurn.value?.calls.length,
    waitingForReply,
  ],
  ([highlight]) => {
    if (highlight && highlight !== lastHighlight && scrollToMessage(highlight)) {
      lastHighlight = highlight;
    } else {
      followLatest();
    }
  },
  { flush: 'post' },
);
</script>

<template>
  <div class="relative flex min-h-0 basis-0 grow flex-col">
    <div v-if="error" data-test="thread-error" class="px-4 py-2 text-sm text-danger">
      {{ error }}
    </div>
    <div v-if="streamError" data-test="stream-error" class="px-4 py-2 text-sm text-danger">
      {{ streamError }}
    </div>
    <div
      v-if="liveError"
      data-test="live-error"
      class="px-4 py-1.5 text-xs text-muted"
      title="Live updates are unavailable; reload to see new messages."
    >
      Live updates unavailable: {{ liveError }}
    </div>
    <!--
      Compact action (review feedback #11): manual compaction of the whole
      active chain through an agent summarizer. Hidden in draft mode (no
      conversationId) and unless the tool-access gate returns 'auto'.
    -->
    <Teleport defer :to="compactTarget || 'body'" :disabled="!compactTarget">
      <div
        v-if="conversationId && canCompact"
        class="flex items-center justify-end gap-2"
        :class="{ 'mx-auto w-full max-w-3xl shrink-0 px-4 pt-1 md:px-6': !compactTarget }"
      >
        <button
          v-if="!compactConfirm"
          type="button"
          data-test="compact-btn"
          class="rounded-md px-2.5 py-2 text-xs text-muted hover:bg-surface-raised hover:text-ink"
          :disabled="compacting"
          @click="compactConfirm = true"
        >
          Compact
        </button>
        <template v-else>
          <span class="text-xs text-muted">Compact history?</span>
          <button
            type="button"
            data-test="compact-confirm"
            class="rounded bg-accent px-2 py-0.5 text-xs text-on-accent"
            :disabled="compacting"
            @click="compact()"
          >
            Yes
          </button>
          <button
            type="button"
            data-test="compact-cancel"
            class="rounded px-2 py-0.5 text-xs text-muted"
            :disabled="compacting"
            @click="compactConfirm = false"
          >
            Cancel
          </button>
        </template>
      </div>
    </Teleport>
    <div
      ref="tailEl"
      data-test="chat-transcript"
      aria-label="Conversation messages"
      role="region"
      tabindex="0"
      class="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-y-contain"
      @scroll="onScroll"
    >
      <div
        v-if="rows.length || tailApprovals.length || waitingForReply || streamTimedOut !== null"
        ref="transcriptEl"
        class="group/transcript mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-6 px-4 py-5 md:px-6"
      >
        <template v-for="entry in transcript" :key="entry.key">
          <div
            v-if="entry.kind === 'message'"
            class="min-w-0"
            :data-message-id="entry.row.message.id"
            :data-test="
              entry.row.live && entry.row.message.role === 'assistant'
                ? 'streaming-part'
                : undefined
            "
          >
            <div
              :data-highlight="isHighlighted(entry.row.message) ? 'true' : undefined"
              :class="{ 'ring-1 ring-accent': isHighlighted(entry.row.message) }"
            >
              <MessagePart
                :message="entry.row.message"
                :author="authorFor(entry.row.message)"
                :streaming="entry.row.streaming"
                hide-tools
                @open="(tool, payload) => emit('open', tool, payload)"
              >
                <template v-if="conversationId && !entry.row.live" #actions="{ message: msg }">
                  <div
                    class="flex flex-wrap items-center gap-2 text-muted has-[form]:self-stretch"
                    :inert="switchingBranch"
                  >
                    <div class="contents group-has-[[data-test=edit-area]]/transcript:hidden">
                      <ForkControls
                        :conversation-id="conversationId"
                        :message="msg"
                        @switching="switchingBranch = $event"
                        @switched="void refresh().finally(() => (switchingBranch = false))"
                      />
                    </div>
                    <MessageActions
                      :conversation-id="conversationId"
                      :message="msg"
                      @mutated="load"
                    />
                  </div>
                </template>
              </MessagePart>
              <ApprovalCard
                v-for="a in approvalsFor(entry.row.message)"
                :key="a.approvalId"
                :approval="a"
                @resolved="onResolved(a.approvalId)"
              />
            </div>
          </div>
          <div v-else class="flex min-w-0 flex-wrap items-start gap-2">
            <details
              data-test="tool-group"
              class="w-fit max-w-full min-w-0 rounded-lg border border-line bg-surface text-sm"
              :class="{
                'ring-1 ring-accent': entry.batches.some(
                  ({ row, toolOnly }) => toolOnly && isHighlighted(row.message),
                ),
              }"
              :open="isToolGroupOpen(entry)"
            >
              <summary
                class="cursor-pointer rounded-lg px-3 py-2 text-muted hover:text-ink focus-visible:outline-accent"
                @click.prevent="toggleToolGroup(entry, $event)"
              >
                {{ entry.count }} {{ entry.count === 1 ? 'tool call' : 'tool calls' }}
                <span v-if="entry.running"> · {{ entry.running }} running</span>
                <span v-if="entry.failed" class="text-danger"> · {{ entry.failed }} failed</span>
              </summary>
              <div class="flex min-w-0 flex-col gap-2 px-3 pb-3">
                <div
                  v-for="{ row, pairs, toolOnly } in entry.batches"
                  :key="row.key"
                  class="flex min-w-0 flex-col items-start gap-1"
                  :data-message-id="toolOnly ? row.message.id : undefined"
                  :data-test="row.live && toolOnly ? 'streaming-part' : undefined"
                >
                  <p v-if="toolOnly" class="max-w-full truncate text-xs font-semibold text-muted">
                    {{ authorFor(row.message) }}
                  </p>
                  <ToolCallList
                    :pairs="pairs"
                    @open="(tool, payload) => emit('open', tool, payload)"
                  />
                </div>
              </div>
            </details>
            <div
              v-if="conversationId"
              class="flex min-w-0 flex-wrap items-center gap-2 pt-2 text-muted empty:hidden has-[form]:w-full"
              :inert="switchingBranch"
            >
              <template v-for="({ row, pairs, toolOnly }, index) in entry.batches" :key="row.key">
                <MessageActions
                  v-if="toolOnly && !row.live"
                  :conversation-id="conversationId"
                  :message="row.message"
                  :context-label="`Tool turn ${index + 1}: ${pairs.map(({ call }) => call.name).join(', ')}`"
                  @mutated="load"
                />
              </template>
            </div>
          </div>
        </template>
        <ApprovalCard
          v-for="a in tailApprovals"
          :key="a.approvalId"
          :approval="a"
          @resolved="onResolved(a.approvalId)"
        />
        <div
          v-if="waitingForReply"
          data-test="thinking-indicator"
          role="status"
          class="px-1 text-xs text-faint"
        >
          Thinking…
        </div>
        <div
          v-if="streamTimedOut !== null"
          data-test="stream-timeout"
          class="px-1 text-xs text-danger"
        >
          Stopped after {{ Math.round(streamTimedOut / 1000) }}s
        </div>
      </div>
      <slot v-else name="empty" />
    </div>
    <button
      v-if="!followTail && rows.length"
      type="button"
      data-test="jump-to-latest"
      class="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-full border border-line bg-surface-raised px-4 py-2 text-sm font-medium text-ink shadow-md hover:text-accent"
      @click="jumpToLatest"
    >
      ↓ Jump to latest
    </button>
  </div>
</template>
