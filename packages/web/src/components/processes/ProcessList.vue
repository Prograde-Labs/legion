<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { computed, ref } from 'vue';
import type { ProcessHandle, ProcessStatus } from '@legion-collective/types';
import ProcessStatusDot from './ProcessStatusDot.vue';
import { useToolAccess } from '../../composables/useToolAccess.js';

const props = defineProps<{
  processes: ProcessHandle[];
  activeId: string | null;
  loading: boolean;
  error: string | null;
  workspaceId?: string;
  canList: boolean;
}>();
const emit = defineEmits<{ refresh: [] }>();

const toolAccess = useToolAccess();
const canStart = computed(() => toolAccess.can('start_process') === 'auto');
const search = ref('');
const status = ref<ProcessStatus | 'all'>('all');

const filtered = computed(() => {
  const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return props.processes.filter((process) => {
    if (status.value !== 'all' && process.status !== status.value) return false;
    const searchable = [
      process.name,
      process.command,
      ...process.args,
      process.cwd,
      process.id,
      process.pid,
    ]
      .join(' ')
      .toLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
});
</script>

<template>
  <section aria-labelledby="processes-title" class="flex h-full min-h-0 flex-col">
    <div class="flex shrink-0 items-center justify-between gap-2 px-4 pb-2 pt-4">
      <h1 id="processes-title" class="text-base font-semibold text-ink">Processes</h1>
      <RouterLink
        v-if="canStart"
        :to="{ query: { tab: 'processes', workspace: workspaceId, new: '1' } }"
        class="rounded bg-accent-soft px-3 py-1.5 text-xs font-medium text-accent hover:brightness-110"
      >
        New process
      </RouterLink>
    </div>

    <div
      v-if="canList"
      class="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 pb-3"
    >
      <input
        v-model="search"
        type="search"
        aria-label="Search processes"
        placeholder="Search processes"
        class="min-w-24 flex-1 rounded border border-line bg-bg px-2 py-1.5 text-sm text-ink outline-none focus:border-accent/50"
      />
      <select
        v-model="status"
        aria-label="Process status"
        class="rounded border border-line bg-bg px-2 py-1.5 text-xs text-ink"
      >
        <option value="all">All statuses</option>
        <option value="running">Running</option>
        <option value="starting">Starting</option>
        <option value="exited">Exited</option>
        <option value="killed">Stopped</option>
        <option value="abandoned">Abandoned</option>
      </select>
    </div>
    <div v-if="error" class="flex items-center gap-2 border-b border-line px-4 py-2 text-xs">
      <p data-test="processes-error" role="alert" class="min-w-0 flex-1 text-danger">{{ error }}</p>
      <button
        type="button"
        class="rounded border border-line px-2 py-1 text-ink disabled:opacity-50"
        :disabled="loading"
        @click="emit('refresh')"
      >
        Retry
      </button>
    </div>
    <div v-if="canList" class="min-h-0 flex-1 overflow-y-auto">
      <p
        v-if="loading && !processes.length && !error"
        data-test="processes-loading"
        role="status"
        class="px-4 py-5 text-sm text-muted"
      >
        Loading processes…
      </p>
      <p v-else-if="!filtered.length && !error" class="px-4 py-5 text-sm text-muted">
        {{ processes.length ? 'No processes match these filters.' : 'No processes yet.' }}
      </p>
      <ul v-else class="divide-y divide-line">
        <li v-for="p in filtered" :key="p.id">
          <RouterLink
            :to="{ query: { tab: 'processes', workspace: workspaceId, process: p.id } }"
            class="block border-l-2 px-4 py-3 hover:bg-surface-raised focus-visible:outline-accent"
            :class="
              p.id === activeId ? 'border-l-accent bg-surface-raised' : 'border-l-transparent'
            "
          >
            <p class="truncate text-sm font-medium text-ink">{{ p.name || p.command }}</p>
            <p v-if="p.name || p.args.length" class="truncate font-mono text-xs text-muted">
              {{ [p.command, ...p.args].join(' ') }}
            </p>
            <div class="mt-1.5 flex flex-wrap items-center gap-x-2 text-xs text-muted">
              <ProcessStatusDot :status="p.status" />
              <span v-if="p.exitCode !== null">· Exit {{ p.exitCode }}</span>
              <span v-if="p.tty">· TTY</span>
            </div>
          </RouterLink>
        </li>
      </ul>
      <p v-if="processes.length === 100" class="border-t border-line px-4 py-2 text-xs text-muted">
        Showing the latest 100 processes.
      </p>
    </div>
    <p v-else class="px-4 py-5 text-sm text-muted">You do not have permission to list processes.</p>
  </section>
</template>
