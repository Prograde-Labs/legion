<script setup lang="ts">
import {
  computed,
  nextTick,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  ref,
  watch,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import ConversationList from './ConversationList.vue';
import Thread from './Thread.vue';
import Composer from './Composer.vue';
import SearchableCombobox from '../components/common/SearchableCombobox.vue';
import DockPanel from '../panels/DockPanel.vue';
import { useDock, lookupPanel, CommunicatePanel, toolCallTabId } from '../panels/registry.js';
import { useConversations } from '../composables/useConversations.js';
import { useReadState } from '../composables/useReadState.js';
import { useApprovals } from '../composables/useApprovals.js';
import { useParticipants } from '../composables/useParticipants.js';
import { useAuth } from '../composables/useAuth.js';
import { useWebSocket } from '../composables/useWebSocket.js';

const route = useRoute();
const router = useRouter();
const store = useConversations();
const frame = ref<HTMLElement | null>(null);
const maxHeight = ref<string>();
const drawerViewport = ref<{ maxHeight: string; top: string }>();
const viewport = window.visualViewport;

function fitVisualViewport(): void {
  // The keyboard can shrink only the visual viewport; dvh then stays unchanged.
  if (!viewport || !frame.value || viewport.scale !== 1 || viewport.height >= window.innerHeight) {
    maxHeight.value = undefined;
    drawerViewport.value = undefined;
    return;
  }
  const available = viewport.height + viewport.offsetTop - frame.value.getBoundingClientRect().top;
  maxHeight.value = `${Math.max(0, Math.floor(available))}px`;
  drawerViewport.value = {
    maxHeight: `${Math.floor(viewport.height)}px`,
    top: `${viewport.offsetTop}px`,
  };
}

onMounted(() => {
  fitVisualViewport();
  viewport?.addEventListener('resize', fitVisualViewport);
  viewport?.addEventListener('scroll', fitVisualViewport);
});
onActivated(fitVisualViewport);
onUnmounted(() => {
  viewport?.removeEventListener('resize', fitVisualViewport);
  viewport?.removeEventListener('scroll', fitVisualViewport);
});

// Badge initial load on the home surface (WS subscription alone does not fetch).
onMounted(
  () =>
    void useApprovals()
      .refresh()
      .catch(() => {}),
);

// Sidebar (spec §4.1): nothing else loads the conversation list — without this
// the list is empty at boot and the non-draft reply-recipient derivation (which
// reads the active conversation's participants) has no data to work with.
onMounted(() => void store.load().catch(() => {}));

const drawerOpen = ref(false);
const inChat = computed(() => route.path === '/chat' || route.path.startsWith('/chat/'));
let deferredCreated: string | null = null;
let selection: Promise<unknown> | null = null;
const drawer = ref<HTMLElement | null>(null);
const drawerToggle = ref<HTMLButtonElement | null>(null);
const threadHeading = ref<HTMLElement | null>(null);
const desktopSidebar = window.matchMedia('(min-width: 768px)');

function closeDrawerOnWiden(event: MediaQueryListEvent): void {
  if (event.matches) drawerOpen.value = false;
}
onMounted(() => desktopSidebar.addEventListener('change', closeDrawerOnWiden));
onUnmounted(() => desktopSidebar.removeEventListener('change', closeDrawerOnWiden));

async function openDrawer(): Promise<void> {
  drawerOpen.value = true;
  await nextTick();
  drawer.value?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
}

async function closeDrawer(selected = false): Promise<void> {
  if (!drawerOpen.value) return;
  drawerOpen.value = false;
  await nextTick();
  (selected ? threadHeading.value : drawerToggle.value)?.focus();
}

function wrapDrawerFocus(event: KeyboardEvent): void {
  if (!drawerOpen.value || !drawer.value) return;
  const controls = [...drawer.value.querySelectorAll<HTMLElement>('button:not(:disabled), input')];
  const first = controls[0];
  const last = controls.at(-1);
  const focused = document.activeElement;
  if (event.shiftKey && (focused === first || focused === drawer.value.querySelector('h2'))) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && focused === last) {
    event.preventDefault();
    first?.focus();
  }
}

// Route param -> shared activeId
watch(
  () => [inChat.value, route.params.id as string | undefined] as const,
  ([active, id]) => {
    if (!active) {
      drawerOpen.value = false;
      return;
    }
    const created = deferredCreated;
    deferredCreated = null;
    if (!id && created) {
      void router.replace(`/chat/${created}`);
      return;
    }
    store.select(id ?? null);
    void closeDrawer(true);
    if (id) {
      // Reading a conversation marks it read (spec §4.1 unread dot clears).
      useReadState().markRead(id);
    }
  },
  { immediate: true },
);

// Shared activeId -> route
watch(
  () => store.activeId.value,
  (id) => {
    if (!inChat.value) return;
    const target = id ? `/chat/${id}` : '/chat';
    if (route.path !== target) void router.push(target);
  },
);

function onSelect(id: string | null): void {
  void closeDrawer(true);
  const requested = router.push(id ? `/chat/${id}` : '/chat');
  selection = requested;
  void requested.finally(() => {
    if (selection === requested) selection = null;
  });
}

// Ref values nested in a template expression do not auto-unwrap (only top-level
// bindings do), so bind the thread/composer through this computed.
const activeId = computed(() => store.activeId.value);
const drafts = ref(new Map<string | null, string>());

function setDraft(id: string | null, text: string): void {
  if (text) drafts.value.set(id, text);
  else drafts.value.delete(id);
}

const draft = computed({
  get: () => drafts.value.get(activeId.value) ?? '',
  set: (text) => setDraft(activeId.value, text),
});
const title = computed(() => {
  const conversation = store.byId(activeId.value);
  return conversation
    ? store.label(conversation)
    : activeId.value
      ? 'Conversation'
      : 'New conversation';
});

// Right dock (spec §5): one dock per ChatView; conversation switches restore
// that conversation's persisted tab set. Watch extends the route->store glue
// above rather than adding a second watcher on the same source.
const dock = useDock();
const dockToggle = ref<HTMLButtonElement | null>(null);
const wideDock = window.matchMedia('(min-width: 1200px)');
const dockOverlay = ref(!wideDock.matches);
let dockOpener: HTMLElement | null = null;

function updateDockLayout(event: MediaQueryListEvent): void {
  dockOverlay.value = !event.matches;
}
onMounted(() => wideDock.addEventListener('change', updateDockLayout));
onUnmounted(() => wideDock.removeEventListener('change', updateDockLayout));
onDeactivated(() => {
  dock.isOpen.value = false;
});

watch(dock.isOpen, async (open) => {
  if (open) return;
  await nextTick();
  if (inChat.value) {
    const opener = dockOpener?.isConnected ? dockOpener : dockToggle.value;
    const summary = opener?.closest('details:not([open])')?.querySelector(':scope > summary');
    (summary instanceof HTMLElement ? summary : opener)?.focus({ preventScroll: true });
  }
  dockOpener = null;
});

function rememberChip(event: MouseEvent): void {
  if (!(event.target instanceof Element)) return;
  const chip = event.target.closest<HTMLElement>('[data-test="tool-chip"]');
  if (chip) dockOpener = chip;
}

function toggleDock(): void {
  if (!dock.isOpen.value) dockOpener = dockToggle.value;
  dock.isOpen.value = !dock.isOpen.value;
}
watch(
  () => store.activeId.value,
  (id) => {
    dock.setConversation(id);
  },
  { immediate: true },
);

// Draft mode (spec §4.4): no route id means a new conversation. The recipient
// picker lists active agents; the first send streams through Thread (always
// mounted), the conversation is created server-side, and the new id arrives
// via Thread's `created` emit — the route then replaces /chat → /chat/<id>.
const recipientId = ref<string | null>(null);
const isDraft = computed(() => activeId.value === null);

const { participants } = useParticipants();

// Recipient options read the shared participants store; fetch it on first mount
// (the same store feeds the participants view, so this is a no-op if already loaded).
onMounted(
  () =>
    void useParticipants()
      .load()
      .catch(() => {}),
);

const recipientOptions = computed(() =>
  participants.value
    .filter(
      (p) => (p.type === 'agent' || p.type === 'external') && p.status !== 'retired',
    )
    .map((p) => ({ value: p.id, label: p.name || p.id })),
);

// Thread exposes send/cancelStream/streaming: every send — draft and existing —
// routes through Thread's streaming communicate POST (Thread is mounted in
// draft mode too, so the first send of a new conversation streams), and
// Composer's Stop cancels the in-flight stream via useToolStream.cancel().
const threadRef = ref<InstanceType<typeof Thread> | null>(null);

// Composer Stop flag; driven by Thread's exposed streaming state (final-review
// C1/I1 fix) — true from the streaming POST until done/error/cancel.
const streaming = computed(() => threadRef.value?.streaming ?? false);
const busyElsewhere = computed(() => Boolean(threadRef.value?.busy && !streaming.value));
const connected = computed(() => Boolean(useWebSocket().getConnectionId()));

interface SendRecovery {
  reason: string;
  earlierText: string;
  checked: boolean;
  checking: boolean;
  checkFailed: boolean;
}
const recoveries = ref(new Map<string | null, SendRecovery>());
const recovery = computed(() => recoveries.value.get(activeId.value));
const sendBlocked = computed(
  () =>
    !connected.value || busyElsewhere.value || Boolean(recovery.value && !recovery.value.checked),
);

function onSendFailed(failure: {
  conversationId: string | null;
  original: string;
  reason: string;
}): void {
  const { conversationId, original, reason } = failure;
  let earlierText = recoveries.value.get(conversationId)?.earlierText ?? '';
  if (drafts.value.has(conversationId))
    earlierText = [earlierText, original].filter(Boolean).join('\n\n');
  else setDraft(conversationId, original);
  recoveries.value.set(conversationId, {
    reason,
    earlierText,
    checked: false,
    checking: false,
    checkFailed: false,
  });
}

async function checkDelivery(): Promise<void> {
  const id = activeId.value;
  const item = recovery.value;
  if (!item || item.checking) return;
  item.checking = true;
  item.checkFailed = false;
  try {
    if (id) item.checked = (await threadRef.value?.refresh()) === true;
    else {
      await store.load();
      item.checked = true;
    }
    item.checkFailed = !item.checked && id === activeId.value;
  } catch {
    item.checkFailed = true;
  } finally {
    item.checking = false;
  }
}

function restoreEarlierText(): void {
  const item = recovery.value;
  if (!item?.earlierText) return;
  draft.value = [item.earlierText, draft.value].filter(Boolean).join('\n\n');
  item.earlierText = '';
}

function onStreamSend(payload: { to: string | null; message: string }, original: string): void {
  if (!payload.to || !threadRef.value) return;
  if (sendBlocked.value || threadRef.value.busy) {
    setDraft(activeId.value, original);
    return;
  }
  if (!recovery.value?.earlierText) recoveries.value.delete(activeId.value);
  void threadRef.value.send(payload.to, payload.message, 'full', original);
}
const branchLabel = ref<string | undefined>(undefined);

// Non-draft conversations have no recipient picker (draft-only), so derive the
// reply target: prefer the thread's last counterpart when it is an agent, then
// the sidebar list's participants for the active conversation, and finally any
// non-agent thread counterpart (works before the list catches up after a
// draft→/chat/:id transition). Null until a source has data — Composer's send is
// a no-op without one.
const auth = useAuth();
const conversationRecipient = computed<string | null>(() => {
  if (isDraft.value) return recipientId.value;
  const fromThread = threadRef.value?.threadRecipient ?? null;
  const fromParticipant = fromThread ? useParticipants().byId(fromThread) : undefined;
  if (
    fromThread &&
    (fromParticipant?.type === 'agent' || fromParticipant?.type === 'external')
  ) {
    return fromThread;
  }
  const conv = store.byId(activeId.value);
  const others = (conv?.participants ?? []).filter((p) => p !== auth.participantId.value);
  const agent = others.find((p) => {
    const member = useParticipants().byId(p);
    return member?.type === 'agent' || member?.type === 'external';
  });
  return agent ?? others[0] ?? threadRef.value?.threadRecipient ?? null;
});

// Thread emits `created` after a draft send's streaming communicate completes:
// the communicate result carried the server-created conversation id. Replace
// (not push) so back doesn't return to the empty /chat draft; refresh the
// sidebar list (loaded before this conversation existed) so it appears and the
// reply-recipient derivation can find it.
function onCreated(conversationId: string): void {
  const followUp = drafts.value.get(null);
  if (followUp) {
    setDraft(
      conversationId,
      [followUp, drafts.value.get(conversationId)].filter(Boolean).join('\n\n'),
    );
    setDraft(null, '');
  }
  if (isDraft.value && !selection) {
    if (inChat.value) void router.replace(`/chat/${conversationId}`);
    else deferredCreated = conversationId;
  }
  void store.load().catch(() => {});
}

async function onStop(): Promise<void> {
  await threadRef.value?.cancelStream();
}

// Thread `open` events (ToolCallChip inspect, Task 7) land in the dock now:
// a panel entry is looked up per tool and opened as a dock tab. `communicate`
// opens the CommunicatePanel sub-chat; anything else falls back to the
// ToolDetailPanel entry (registry fallback, 13a).
function onChipOpen(tool: string, payload: Record<string, unknown>): void {
  const entry = lookupPanel(tool);
  const { messageId, callId } = payload;
  dock.open({
    id:
      typeof messageId === 'string' && typeof callId === 'string'
        ? toolCallTabId(messageId, callId)
        : undefined,
    kind: entry.component === CommunicatePanel ? 'communicate' : 'tool-detail',
    title: entry.title(payload),
    icon: '🔧',
    payload: { ...payload, tool },
  });
}

function onDockJump(messageId: string): void {
  if (dockOverlay.value) dock.isOpen.value = false;
  threadRef.value?.scrollToMessage(messageId);
}
</script>

<template>
  <div ref="frame" class="flex h-full min-h-0" :style="{ maxHeight }">
    <!-- Mobile backdrop -->
    <div
      v-if="drawerOpen"
      data-test="drawer-backdrop"
      class="fixed inset-0 z-30 bg-black/50 md:hidden"
      @click="closeDrawer()"
    />
    <!-- Conversation column: static on desktop, off-canvas drawer on mobile -->
    <aside
      id="chat-conversations"
      ref="drawer"
      aria-labelledby="chat-conversations-heading"
      :role="drawerOpen ? 'dialog' : undefined"
      :aria-modal="drawerOpen || undefined"
      class="flex w-72 shrink-0 flex-col border-r border-line bg-bg max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:w-[min(20rem,90vw)] lg:w-80"
      :class="{ 'max-md:hidden': !drawerOpen }"
      :style="drawerOpen ? drawerViewport : undefined"
      @keydown.esc.stop="closeDrawer()"
      @keydown.tab="wrapDrawerFocus"
    >
      <ConversationList @select="onSelect">
        <template v-if="drawerOpen" #header-actions>
          <button
            type="button"
            aria-label="Close conversations"
            class="rounded px-2 py-1.5 text-xs text-muted hover:bg-surface-raised md:hidden"
            @click="closeDrawer()"
          >
            <span aria-hidden="true" class="text-lg leading-none">×</span>
          </button>
        </template>
      </ConversationList>
    </aside>
    <!-- Main thread column -->
    <div class="flex min-h-0 min-w-0 flex-1 flex-col" :inert="drawerOpen">
      <header class="flex min-h-12 shrink-0 items-center gap-2 border-b border-line px-3 md:px-5">
        <button
          ref="drawerToggle"
          type="button"
          data-test="drawer-toggle"
          aria-label="Open conversations"
          aria-controls="chat-conversations"
          :aria-expanded="drawerOpen"
          class="rounded-lg px-3 py-2 text-lg leading-none text-muted hover:bg-surface md:hidden"
          @click="openDrawer"
        >
          ☰
        </button>
        <h1 ref="threadHeading" tabindex="-1" class="truncate text-sm font-semibold">
          {{ title }}
        </h1>
        <div id="chat-thread-actions" class="ml-auto flex shrink-0 items-center" />
        <button
          ref="dockToggle"
          type="button"
          data-test="dock-toggle"
          aria-label="Chat details"
          :aria-expanded="dock.isOpen.value"
          :aria-controls="dock.isOpen.value ? 'chat-details' : undefined"
          class="flex shrink-0 items-center gap-2 rounded-md px-2.5 py-2 text-xs font-medium text-muted hover:bg-surface-raised hover:text-ink"
          :class="{ 'bg-accent-soft text-accent': dock.isOpen.value }"
          @click="toggleDock"
        >
          <svg
            aria-hidden="true"
            class="size-4"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
          >
            <rect x="2.5" y="4" width="15" height="12" rx="2" stroke-width="1.5" />
            <path d="M12 4v12" stroke-width="1.5" />
          </svg>
          Details
        </button>
      </header>
      <Thread
        ref="threadRef"
        :conversation-id="activeId"
        compact-target="#chat-thread-actions"
        @open="onChipOpen"
        @created="onCreated"
        @tool-results-loaded="dock.refreshToolResults"
        @send-failed="onSendFailed"
        @click.capture="rememberChip"
      >
        <template v-if="isDraft && !streaming && !threadRef?.hasDraftMessage" #empty>
          <div
            class="flex flex-1 flex-col items-center justify-center-safe gap-4 px-6 py-3 text-center"
          >
            <div>
              <h2 class="text-xl font-semibold tracking-tight">Start a conversation</h2>
              <p class="mt-1 text-sm text-muted">
                Choose a recipient, then write your first message.
              </p>
            </div>
            <div class="w-full max-w-xs" data-test="recipient-picker">
              <SearchableCombobox
                aria-label="Conversation recipient"
                :options="recipientOptions"
                placeholder="Search agents…"
                :model-value="recipientId"
                @select="recipientId = $event"
                @update:model-value="recipientId = $event"
              />
            </div>
          </div>
        </template>
      </Thread>
      <div
        v-if="!connected || busyElsewhere"
        role="status"
        class="mx-auto w-full max-w-3xl px-4 py-1 text-xs text-muted md:px-6"
      >
        {{
          !connected
            ? 'Connecting to Legion… You can keep writing.'
            : 'A reply is in progress in another conversation.'
        }}
      </div>
      <div
        v-if="recovery"
        data-test="send-recovery"
        class="mx-auto w-full max-w-3xl px-4 py-1 md:px-6"
      >
        <div class="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
          <p role="status">
            {{ recovery.reason }}
            {{
              recovery.checked
                ? 'Look for your message before sending it again.'
                : 'Delivery could not be confirmed.'
            }}
            <span v-if="recovery.checkFailed">Could not refresh. Try again.</span>
          </p>
          <div class="mt-1 flex flex-wrap gap-x-3">
            <button
              v-if="!recovery.checked"
              type="button"
              data-test="check-delivery"
              class="py-1 font-medium text-accent disabled:opacity-50"
              :disabled="!connected || recovery.checking"
              @click="checkDelivery"
            >
              {{
                recovery.checking
                  ? 'Checking…'
                  : activeId
                    ? 'Refresh conversation'
                    : 'Refresh conversations'
              }}
            </button>
            <button
              v-if="recovery.earlierText"
              type="button"
              class="py-1 font-medium text-accent"
              @click="restoreEarlierText"
            >
              Put earlier text back in draft
            </button>
            <button
              v-if="recovery.checked && !recovery.earlierText"
              type="button"
              class="py-1 text-muted"
              @click="recoveries.delete(activeId)"
            >
              Dismiss
            </button>
          </div>
        </div>
      </div>
      <Composer
        v-model:draft="draft"
        :conversation-id="activeId"
        :recipient-id="conversationRecipient"
        :branch-label="branchLabel"
        :streaming="streaming"
        :send-blocked="sendBlocked"
        :can-stop="threadRef?.canStop"
        :stopping="threadRef?.stopping"
        :loading-saved-reply="threadRef?.loadingSavedReply"
        @stop="onStop"
        @stream-send="onStreamSend"
      />
    </div>
    <DockPanel
      v-if="dock.isOpen.value"
      :overlay="dockOverlay"
      @close="dock.isOpen.value = false"
      @jump="onDockJump"
    />
  </div>
</template>
