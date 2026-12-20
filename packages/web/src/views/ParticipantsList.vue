<script setup lang="ts">
import { computed, ref } from 'vue';
import type { BaseParticipant } from '@legion-collective/types';
import { useParticipants } from '../composables/useParticipants.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import TypeBadge from '../components/common/TypeBadge.vue';
import StatusDot from '../components/common/StatusDot.vue';

defineProps<{
  selectedId?: string | null;
  loading?: boolean;
  loaded?: boolean;
  loadError?: string | null;
}>();
const emit = defineEmits<{ select: [id: string | null] }>();

const { participants } = useParticipants();
const toolAccess = useToolAccess();
const canCreateAgent = computed(() => toolAccess.can('create_agent') === 'auto');
const canCreateUser = computed(() => toolAccess.can('create_user') === 'auto');
const canCreateExternal = computed(() => toolAccess.can('create_external_agent') === 'auto');
const search = ref('');

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return participants.value;
  return participants.value.filter(
    (p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q),
  );
});

function modelLabel(p: {
  type: string;
  model?: { model?: string };
  harness?: { model?: string };
}): string {
  if (p.type === 'agent') return p.model?.model ?? '';
  if (p.type === 'external') return p.harness?.model ?? '';
  return '';
}

function groupsOf(p: BaseParticipant): string[] {
  return (p as BaseParticipant & { groups?: string[] }).groups ?? [];
}

function isRestricted(p: BaseParticipant): boolean {
  return (p as BaseParticipant & { restricted?: boolean }).restricted === true;
}
</script>

<template>
  <div class="flex min-h-0 flex-col">
    <div class="space-y-2 border-b border-line p-3 sm:px-4">
      <div v-if="canCreateAgent || canCreateUser || canCreateExternal" class="flex flex-wrap gap-2">
        <button
          v-if="canCreateAgent"
          type="button"
          data-test="new-agent"
          class="rounded border border-line px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-surface"
          @click="emit('select', 'new')"
        >
          + New agent
        </button>
        <button
          v-if="canCreateExternal"
          type="button"
          data-test="new-external"
          class="rounded border border-line px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-surface"
          @click="emit('select', 'new-external')"
        >
          + New external agent
        </button>
        <button
          v-if="canCreateUser"
          type="button"
          data-test="new-user"
          class="rounded border border-line px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-surface"
          @click="emit('select', 'new-user')"
        >
          + New user
        </button>
      </div>
      <input
        v-model="search"
        type="search"
        data-test="participant-search"
        aria-label="Search participants by name or ID"
        placeholder="Search by name or ID"
        class="w-full rounded border border-line bg-surface px-2.5 py-1.5 text-sm placeholder:text-faint"
      />
      <slot name="filters" />
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto px-2 py-2" :aria-busy="loading">
      <p v-if="loading && !participants.length" role="status" class="p-2 text-sm text-muted">
        Loading participants…
      </p>
      <p
        v-else-if="!loading && !loadError && !filtered.length && (loaded || participants.length)"
        data-test="participants-empty"
        role="status"
        class="p-2 text-sm text-muted"
      >
        No participants match your search or filters.
      </p>
      <button
        v-for="p in filtered"
        :key="p.id"
        type="button"
        data-test="participant-row"
        :aria-current="selectedId === p.id ? 'true' : undefined"
        class="mb-1 flex w-full items-start gap-2 rounded border px-2 py-2 text-left hover:bg-surface"
        :class="selectedId === p.id ? 'border-accent/40 bg-accent-soft' : 'border-transparent'"
        @click="emit('select', p.id)"
      >
        <span class="mt-1.5 flex shrink-0" :title="p.status">
          <StatusDot :status="p.status as 'active' | 'retired' | 'live' | 'complete'" />
          <span v-if="p.status" class="sr-only">{{ p.status }}</span>
        </span>
        <span class="min-w-0 flex-1">
          <span class="block truncate text-sm font-medium text-ink" :title="p.name">{{
            p.name
          }}</span>
          <span
            v-if="modelLabel(p)"
            class="block truncate font-mono text-xs text-muted"
            :title="modelLabel(p)"
          >
            {{ modelLabel(p) }}
          </span>
          <span v-if="isRestricted(p) || groupsOf(p).length" class="mt-1 flex flex-wrap gap-1">
            <span
              v-if="isRestricted(p)"
              data-test="restricted-badge"
              class="rounded bg-warning/10 px-1.5 py-0.5 text-[10px] text-warning"
            >
              restricted
            </span>
            <span
              v-for="group in groupsOf(p)"
              :key="group"
              data-test="group-badge"
              class="max-w-full truncate rounded bg-surface px-1.5 py-0.5 text-[10px] text-muted"
              :title="group"
            >
              {{ group }}
            </span>
          </span>
        </span>
        <span data-test="type-badge" class="shrink-0"><TypeBadge :type="p.type" /></span>
      </button>
    </div>
  </div>
</template>
