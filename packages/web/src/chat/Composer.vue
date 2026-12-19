<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useParticipants } from '../composables/useParticipants.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useCoarsePointer } from '../composables/useCoarsePointer.js';

const props = defineProps<{
  conversationId: string | null;
  recipientId: string | null;
  branchLabel?: string;
  streaming?: boolean;
  loadingSavedReply?: boolean;
  sendBlocked?: boolean;
  canStop?: boolean;
  stopping?: boolean;
}>();

const emit = defineEmits<{
  stop: [];
  streamSend: [payload: { to: string | null; message: string }, original: string];
}>();

const { participants } = useParticipants();
const toolAccess = useToolAccess();
const { isCoarse } = useCoarsePointer();

const draft = defineModel<string>('draft', { default: '' });
const input = ref<HTMLTextAreaElement | null>(null);
const mentionQuery = ref<string | null>(null);
watch(
  () => props.conversationId,
  () => (mentionQuery.value = null),
);
const cannotSend = computed(() => props.streaming || props.loadingSavedReply || props.sendBlocked);
const actionLabel = computed(() => {
  if (!props.streaming) return 'Send';
  if (props.stopping) return 'Stopping…';
  return props.canStop === false ? 'Sending…' : 'Stop';
});

const agents = computed(() =>
  participants.value.filter(
    (p) =>
      (p.type === 'agent' || p.type === 'external') &&
      (p as { status?: string }).status !== 'retired',
  ),
);

const mentionList = computed(() => {
  if (mentionQuery.value === null) return [];
  const q = mentionQuery.value.toLowerCase();
  return agents.value.filter((a) => a.id.toLowerCase().includes(q));
});

// The caller policy map contains every tool the participant may invoke,
// including subscription internals (watch_*), cancellation, management and
// runtime/config tools. Hints are for the human user, so show only the curated
// set of tools that make sense to invoke from the composer. A 40-tool policy
// must not render 40 chips.
const USER_FACING_TOOLS = new Set([
  'communicate',
  'file_read',
  'file_write',
  'file_list',
  'execute_command',
  'start_process',
  'list_processes',
  'get_process',
  'read_process_output',
  'write_process_input',
  'stop_process',
  'delete_process',
]);

const toolHints = computed<string[]>(() =>
  Object.keys(toolAccess.access.value).filter(
    (tool) => USER_FACING_TOOLS.has(tool) && toolAccess.can(tool) !== 'hidden',
  ),
);

function onInput(event: Event): void {
  const value = (event.target as HTMLTextAreaElement).value;
  draft.value = value;
  const match = /(?:^|\s)@([\w-]*)$/.exec(value);
  mentionQuery.value = match ? (match[1] ?? '') : null;
}

function pickMention(id: string): void {
  draft.value = draft.value.replace(/@([\w-]*)$/, `@${id} `);
  mentionQuery.value = null;
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  if (isCoarse.value) return; // touch: Enter is a newline; button sends
  if (!event.shiftKey) {
    event.preventDefault();
    send();
  }
}

async function send(): Promise<void> {
  const original = draft.value;
  const message = original.trim();
  if (!message || !props.recipientId || cannotSend.value) return;
  // ALL sends — draft and existing — hand off to Thread.send → the streaming
  // communicate POST (ChatView wires @stream-send). Composer never executes
  // communicate itself; for a draft the server-created conversation id
  // arrives with the terminal stream result and bubbles up via Thread's
  // `created` emit, so no `sent` event exists here anymore.
  draft.value = '';
  mentionQuery.value = null;
  emit('streamSend', { to: props.recipientId, message }, original);
}

function keepInputFocus(event: PointerEvent): void {
  if (document.activeElement === input.value) event.preventDefault();
}

function onAction(): void {
  if (props.streaming) emit('stop');
  else void send();
}
</script>

<template>
  <div data-test="composer" class="shrink-0 bg-bg pb-[max(0.75rem,env(safe-area-inset-bottom))]">
    <div class="mx-auto flex w-full max-w-3xl flex-col gap-1.5 px-4 pt-2 md:px-6">
      <div v-if="branchLabel" data-test="branch-indicator" class="text-xs text-faint">
        ⎇ replying on branch {{ branchLabel }}
      </div>
      <div
        v-if="mentionList.length"
        data-test="mention-list"
        class="max-h-[min(8rem,25dvh)] overflow-y-auto rounded-lg border border-line bg-surface-raised p-1 text-sm"
      >
        <button
          v-for="a in mentionList"
          :key="a.id"
          type="button"
          class="block w-full rounded px-2 py-1 text-left hover:bg-surface"
          @click="pickMention(a.id)"
        >
          @{{ a.id }}
        </button>
      </div>
      <details v-if="toolHints.length" data-test="tool-hints" class="text-xs text-muted">
        <summary class="w-fit cursor-pointer rounded px-1 py-1 hover:text-ink">
          Available tools
        </summary>
        <div class="mt-1 flex max-h-16 flex-wrap gap-1 overflow-y-auto px-1 pb-1">
          <span
            v-for="t in toolHints"
            :key="t"
            class="rounded bg-surface px-1.5 py-0.5 font-mono"
            >{{ t }}</span
          >
        </div>
      </details>
      <div
        class="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 rounded-2xl border border-line bg-surface-raised p-1.5 focus-within:border-accent/60"
      >
        <textarea
          ref="input"
          :value="draft"
          rows="2"
          data-test="composer-input"
          aria-label="Message"
          :placeholder="recipientId ? 'Write a message…' : 'Choose a recipient to send a message…'"
          class="min-h-12 w-full max-h-[min(9rem,28dvh)] resize-none bg-transparent px-2.5 py-2 text-base leading-6 outline-none placeholder:text-muted supports-[field-sizing:content]:field-sizing-content"
          @input="onInput"
          @keydown="onKeydown"
        />
        <button
          type="button"
          :data-test="streaming ? 'composer-stop' : 'composer-send'"
          class="min-h-11 w-[6.25rem] rounded-xl px-2 text-sm font-semibold disabled:opacity-50"
          :class="streaming ? 'border border-line bg-bg text-ink' : 'bg-accent text-on-accent'"
          :disabled="
            streaming ? canStop === false || stopping : !draft.trim() || !recipientId || cannotSend
          "
          @pointerdown="keepInputFocus"
          @click="onAction"
        >
          {{ actionLabel }}
        </button>
      </div>
      <p v-if="!isCoarse" class="px-1 text-xs text-muted">
        Enter to send · Shift+Enter for a new line · @ to mention
      </p>
    </div>
  </div>
</template>
