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
const mentionQuery = ref<string | null>(null);
watch(
  () => props.conversationId,
  () => (mentionQuery.value = null),
);
const cannotSend = computed(() => props.streaming || props.loadingSavedReply || props.sendBlocked);

const agents = computed(() =>
  participants.value.filter(
    (p) => p.type === 'agent' && (p as { status?: string }).status !== 'retired',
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
</script>

<template>
  <div data-test="composer" class="flex flex-col gap-1 border-t border-line px-4 py-2">
    <div v-if="branchLabel" data-test="branch-indicator" class="text-xs text-faint">
      ⎇ replying on branch {{ branchLabel }}
    </div>
    <div
      v-if="mentionList.length"
      data-test="mention-list"
      class="rounded-md border border-line bg-surface-raised p-1 text-xs"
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
    <div
      v-if="toolHints.length"
      data-test="tool-hints"
      class="flex flex-wrap gap-1 text-xs text-faint"
    >
      <span v-for="t in toolHints" :key="t" class="rounded bg-surface px-1.5 py-0.5 font-mono">{{
        t
      }}</span>
    </div>
    <textarea
      :value="draft"
      rows="2"
      data-test="composer-input"
      :placeholder="
        isCoarse ? 'Message…  (@ to mention)' : 'Message…  (@ to mention, Enter to send)'
      "
      class="w-full resize-none rounded-md border border-line bg-surface px-3 py-2 text-sm outline-none placeholder:text-faint"
      @input="onInput"
      @keydown="onKeydown"
    />
    <div class="flex items-center justify-end gap-2">
      <button
        v-if="streaming"
        type="button"
        data-test="composer-stop"
        class="rounded border border-line px-3 py-1 text-xs text-danger hover:bg-surface"
        :disabled="canStop === false || stopping"
        @click="emit('stop')"
      >
        {{ stopping ? 'Stopping…' : canStop === false ? 'Sending…' : 'Stop' }}
      </button>
      <button
        type="button"
        data-test="composer-send"
        class="rounded bg-accent px-3 py-1 text-xs font-medium text-on-accent disabled:opacity-50"
        :disabled="!draft.trim() || !recipientId || cannotSend"
        @click="send()"
      >
        Send
      </button>
    </div>
  </div>
</template>
