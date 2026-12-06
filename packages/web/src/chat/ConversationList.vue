<script setup lang="ts">
import { computed, ref } from 'vue';
import { useConversations } from '../composables/useConversations.js';
import { useApprovals } from '../composables/useApprovals.js';
import { useReadState } from '../composables/useReadState.js';
import { useAuth } from '../composables/useAuth.js';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useToolAccess } from '../composables/useToolAccess.js';

const store = useConversations();
const approvals = useApprovals();
const { isUnread } = useReadState();
const { participantId } = useAuth();
const { execute } = useLegionApi();
const toolAccess = useToolAccess();
const canDelete = computed(() => toolAccess.can('delete_conversation') === 'auto');
const deletingId = ref<string | null>(null);
// Destructive-action failures must be visible: the row stays (honest state),
// but the user who confirmed the delete gets feedback (mirrors MessageActions'
// actions-error convention).
const deleteError = ref<string | null>(null);

async function removeConversation(id: string): Promise<void> {
  if (!window.confirm('Delete conversation?')) return;
  deletingId.value = id;
  deleteError.value = null;
  try {
    await execute('delete_conversation', { conversationId: id });
    // Drop the row immediately; the watch_conversations stream reconciles the
    // full list on the next lifecycle event.
    store.remove(id);
  } catch (err) {
    deleteError.value = err instanceof Error ? err.message : String(err);
  } finally {
    deletingId.value = null;
  }
}

const emit = defineEmits<{ select: [id: string | null] }>();

const sorted = computed(() =>
  [...store.conversations.value].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  ),
);

function timeAgo(iso: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function initials(participants: string[]): Array<{ id: string; text: string }> {
  return participants
    .filter((p) => p !== participantId.value)
    .slice(0, 3)
    .map((p) => ({ id: p, text: p.slice(0, 2) }));
}

function onSearch(event: Event): void {
  store.filter.value = {
    ...store.filter.value,
    search: (event.target as HTMLInputElement).value,
  };
}
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <div class="flex shrink-0 items-center justify-between gap-2 px-4 pb-2 pt-4">
      <h2 id="chat-conversations-heading" tabindex="-1" class="text-base font-semibold text-ink">
        Conversations
      </h2>
      <slot name="header-actions" />
      <button
        type="button"
        data-test="new-conv"
        aria-label="New conversation"
        class="shrink-0 rounded bg-accent-soft px-3 py-1.5 text-xs font-medium text-accent hover:brightness-110"
        @click="emit('select', null)"
      >
        New conversation
      </button>
    </div>
    <div class="shrink-0 border-b border-line px-4 pb-3">
      <input
        type="search"
        data-test="conv-search"
        :value="store.filter.value.search"
        aria-label="Search conversations"
        placeholder="Search conversations"
        class="w-full rounded border border-line bg-bg px-2 py-1.5 text-base text-ink outline-none focus:border-accent/50 md:text-sm"
        @input="onSearch"
      />
    </div>
    <div class="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
      <div
        v-if="deleteError"
        data-test="conv-delete-error"
        role="alert"
        class="border-b border-line px-3 py-2 text-xs text-danger"
      >
        {{ deleteError }}
      </div>
      <div
        v-for="c in sorted"
        :key="c.id"
        data-test="conv-row"
        :data-id="c.id"
        :data-pending="approvals.pendingByConversation.value.has(c.id) ? 'true' : 'false'"
        class="flex min-w-0 items-center border-l-2 hover:bg-surface-raised"
        :class="
          store.activeId.value === c.id
            ? 'border-l-accent bg-surface-raised'
            : 'border-l-transparent'
        "
      >
        <button
          type="button"
          class="min-w-0 flex-1 px-4 py-3 text-left focus-visible:outline-accent"
          :aria-current="store.activeId.value === c.id ? 'page' : undefined"
          @click="emit('select', c.id)"
        >
          <span class="flex items-center gap-2">
            <span class="truncate text-sm font-medium text-ink">{{ store.label(c) }}</span>
            <time
              class="ml-auto shrink-0 text-xs text-muted"
              :datetime="c.updatedAt"
              :title="new Date(c.updatedAt).toLocaleString()"
              >{{ timeAgo(c.updatedAt) }}</time
            >
            <span
              v-if="(approvals.pendingByConversation.value.get(c.id) ?? 0) > 0"
              data-test="conv-pending"
              class="shrink-0 text-xs text-danger"
              >⚠ {{ approvals.pendingByConversation.value.get(c.id) }}</span
            >
            <span
              v-if="isUnread(c.id, c.updatedAt)"
              data-test="conv-unread"
              class="size-2 shrink-0 rounded-full bg-accent"
              aria-hidden="true"
            />
          </span>
          <span class="mt-0.5 flex items-center gap-1 text-xs text-muted">
            <span
              v-for="initial in initials(c.participants)"
              :key="initial.id"
              class="rounded-full bg-bg px-1.5 py-0.5 text-accent"
              >{{ initial.text }}</span
            >
            <span class="truncate">
              {{
                (c.resolvedTitle || c.title || c.sharedTitle) && store.counterparts(c).length
                  ? `${store.counterparts(c).join(', ')} · `
                  : ''
              }}{{ c.messageCount }}
              {{ c.messageCount === 1 ? 'message' : 'messages' }}
            </span>
          </span>
        </button>
        <button
          v-if="canDelete"
          type="button"
          data-test="conv-delete"
          :disabled="deletingId === c.id"
          class="mr-1 shrink-0 rounded-lg px-2 py-2 text-xs text-muted hover:text-danger disabled:opacity-50"
          :aria-label="`Delete conversation ${store.label(c)}`"
          title="Delete conversation"
          @click="removeConversation(c.id)"
        >
          🗑
        </button>
      </div>
      <p v-if="!sorted.length" class="px-4 py-5 text-sm text-muted">
        {{ store.filter.value.search ? 'No matching conversations.' : 'No conversations yet.' }}
      </p>
    </div>
  </div>
</template>
