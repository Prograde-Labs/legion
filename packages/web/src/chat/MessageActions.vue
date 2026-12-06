<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useParticipants } from '../composables/useParticipants.js';
import { friendlyToolError } from '../composables/friendlyToolError.js';

const props = defineProps<{
  conversationId: string;
  contextLabel?: string;
  message: {
    id: string;
    content?: string;
    role?: 'user' | 'assistant';
    senderId?: string;
    recipientId?: string;
  };
}>();

const emit = defineEmits<{ mutated: [] }>();

const { execute } = useLegionApi();
const toolAccess = useToolAccess();
const { byId } = useParticipants();

const open = ref(false);
const editing = ref(false);
const draft = ref('');
const confirmingPrune = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);
const menuButton = ref<HTMLButtonElement | null>(null);
const editor = ref<HTMLTextAreaElement | null>(null);
const editorId = useId();
const editHintId = `${editorId}-hint`;

// The affordance exists only when at least one gated tool is invokable; the
// menu items are gated individually so a partial policy shows a partial menu.
const visible = computed(
  () =>
    toolAccess.can('edit_message') === 'auto' ||
    toolAccess.can('generate') === 'auto' ||
    toolAccess.can('prune_message') === 'auto',
);

// Menu toggle doubles as the error-dismiss: closing the menu clears a stale
// error (mirrors ApprovalCard's clear-on-next-action pattern).
function toggleMenu(): void {
  open.value = !open.value;
  if (!open.value) error.value = null;
}

async function run(action: () => Promise<unknown>): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = null;
  try {
    await action();
    open.value = false;
    editing.value = false;
    confirmingPrune.value = false;
    emit('mutated');
  } catch (err) {
    error.value = friendlyToolError(err);
  } finally {
    busy.value = false;
  }
}

async function startEdit(): Promise<void> {
  draft.value = props.message.content ?? '';
  editing.value = true;
  open.value = false;
  error.value = null;
  await nextTick();
  editor.value?.focus();
}

async function cancelEdit(): Promise<void> {
  if (busy.value) return;
  editing.value = false;
  error.value = null;
  await nextTick();
  menuButton.value?.focus();
}

function saveEdit(): void {
  void run(() =>
    execute('edit_message', {
      conversationId: props.conversationId,
      messageId: props.message.id,
      newContent: draft.value,
    }),
  );
}

function rerun(): void {
  const id = props.message.role === 'user' ? props.message.recipientId : props.message.senderId;
  const agent = id ? byId(id) : undefined;
  if (!id || agent?.type !== 'agent' || agent.status === 'retired') {
    error.value = 'No agent available to re-run this message.';
    return;
  }
  void run(() =>
    execute('generate', {
      conversationId: props.conversationId,
      agentId: id,
      messageId: props.message.id,
    }),
  );
}

function prune(): void {
  if (!confirmingPrune.value) {
    confirmingPrune.value = true;
    return;
  }
  void run(() =>
    execute('prune_message', { conversationId: props.conversationId, messageId: props.message.id }),
  );
}
</script>

<template>
  <div
    v-if="visible"
    class="relative inline-flex min-w-0 items-center gap-1"
    :class="{ 'w-full': editing }"
    data-test="message-actions"
  >
    <button
      v-if="!editing"
      ref="menuButton"
      type="button"
      data-test="actions-toggle"
      class="rounded px-1 text-xs text-faint hover:bg-surface hover:text-accent"
      :aria-label="contextLabel ? `Message actions: ${contextLabel}` : 'Message actions'"
      :title="contextLabel"
      :aria-expanded="open"
      @click="toggleMenu"
    >
      ⋯
    </button>
    <div
      v-if="open"
      class="absolute left-0 top-6 z-10 w-44 rounded-md border border-line bg-surface-raised py-1 text-xs"
    >
      <p
        v-if="contextLabel"
        class="border-b border-line px-2 py-1 text-muted [overflow-wrap:anywhere]"
      >
        {{ contextLabel }}
      </p>
      <button
        v-if="!editing && toolAccess.can('edit_message') === 'auto'"
        type="button"
        data-test="action-edit"
        :disabled="busy"
        class="block w-full px-2 py-1 text-left hover:bg-surface"
        @click="startEdit"
      >
        Edit as new branch
      </button>
      <button
        v-if="!editing && toolAccess.can('generate') === 'auto'"
        type="button"
        data-test="action-rerun"
        :disabled="busy"
        class="block w-full px-2 py-1 text-left hover:bg-surface"
        @click="rerun"
      >
        Re-run
      </button>
      <button
        v-if="!editing && toolAccess.can('prune_message') === 'auto'"
        type="button"
        data-test="action-prune"
        class="block w-full px-2 py-1 text-left text-danger hover:bg-surface"
        @click="prune"
      >
        {{ confirmingPrune ? 'Confirm prune' : 'Prune' }}
      </button>
    </div>
    <div
      v-if="error && !editing"
      data-test="actions-error"
      role="alert"
      class="px-1 text-xs text-danger"
    >
      {{ error }}
    </div>
    <form
      v-if="editing"
      data-test="edit-area"
      class="flex w-full min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface-raised p-3 sm:p-4"
      @submit.prevent="saveEdit"
      @keydown.esc.stop.prevent="cancelEdit"
    >
      <div>
        <label :for="editorId" class="block text-sm font-semibold text-ink"> Edit message </label>
        <p :id="editHintId" class="mt-1 text-xs text-muted">
          Your changes start a new branch. The original stays available.
        </p>
      </div>
      <textarea
        :id="editorId"
        ref="editor"
        v-model="draft"
        data-test="edit-textarea"
        rows="5"
        :aria-describedby="editHintId"
        :readonly="busy"
        class="min-h-28 w-full resize-y rounded-lg border border-line bg-surface px-3 py-2 text-base leading-relaxed text-ink focus-visible:outline-2 focus-visible:outline-accent sm:text-sm"
      />
      <p v-if="error" data-test="actions-error" role="alert" class="text-sm text-danger">
        {{ error }}
      </p>
      <div class="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          data-test="edit-cancel"
          :disabled="busy"
          class="min-h-10 rounded-lg px-3 py-2 text-sm text-muted hover:bg-surface focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
          @click="cancelEdit"
        >
          Cancel
        </button>
        <button
          type="submit"
          data-test="edit-save"
          :disabled="busy"
          class="min-h-10 rounded-lg bg-accent px-3 py-2 text-sm font-semibold text-on-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60"
        >
          {{ busy ? 'Sending…' : 'Send as new branch' }}
        </button>
      </div>
    </form>
  </div>
</template>
