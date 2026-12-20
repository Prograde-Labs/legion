<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useParticipants } from '../composables/useParticipants.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useNarrowViewport } from '../composables/useNarrowViewport.js';
import { friendlyToolError } from '../composables/friendlyToolError.js';
import { useParticipantSelection } from './useParticipantSelection.js';
import ParticipantsList from './ParticipantsList.vue';
import TopologyMap from './TopologyMap.vue';
import AgentEditor from './AgentEditor.vue';
import ExternalEditor from './ExternalEditor.vue';
import UserEditor from './UserEditor.vue';

const { byId, load, loading } = useParticipants();
const { selectedId, select } = useParticipantSelection();
const { isNarrow } = useNarrowViewport();

const toolAccess = useToolAccess();
const accessLoaded = computed(() => toolAccess.loaded.value);
const noAccess = computed(
  () => accessLoaded.value && toolAccess.can('list_participants') === 'hidden',
);
/** Set only when this view initiates a load, so the empty message never flashes. */
const loadAttempted = ref(false);
const loadError = ref<string | null>(null);
let loadSequence = 0;

const statusFilter = ref<'active' | 'retired' | 'all'>('active');
const groupFilterText = ref('');
const groupFilters = computed(() =>
  groupFilterText.value
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
);

function requestLoad(): void {
  if (!accessLoaded.value || noAccess.value) return;
  const request = ++loadSequence;
  loadAttempted.value = true;
  loadError.value = null;
  void load({ status: statusFilter.value, groups: groupFilters.value }).catch((error) => {
    if (request === loadSequence) loadError.value = friendlyToolError(error);
  });
}

// Initial population of the shared participants store: the list, recipient
// picker, and participant editors all read from it, but nothing else fetches.
// Gate the mount call (Task 11): without list_participants access, don't send
// the request at all — it would be denied and silently swallowed below.
//
// Deep-link/hard-reload gap (Task 12): App.vue's refreshToolAccess resolves
// AFTER this view mounts, so can() fails closed ('hidden') at mount even for
// authorized callers — they saw an empty list. Watching the access map
// re-triggers load() once the policy lands; on normal in-app navigation the
// map is already populated, so the watcher stays quiet (no double-load).
onMounted(() => {
  if (!accessLoaded.value) return;
  if (toolAccess.can('list_participants') === 'hidden') return;
  requestLoad();
});
watch(toolAccess.access, () => {
  if (!accessLoaded.value) return;
  if (toolAccess.can('list_participants') === 'hidden') return;
  if (loadAttempted.value) return; // first load already ran
  requestLoad();
});
watch([statusFilter, groupFilters], () => {
  if (loadAttempted.value) requestLoad();
});

const viewMode = ref<'list' | 'map'>('list');
const hasFilters = computed(() => statusFilter.value !== 'active' || groupFilters.value.length > 0);

function resetFilters(): void {
  statusFilter.value = 'active';
  groupFilterText.value = '';
}

function openFromMap(id: string): void {
  select(id);
  viewMode.value = 'list';
}

// Single-pane mobile layout: below the md breakpoint only one pane shows at a
// time — the list until something is selected, then the detail (with a back
// button). Wide viewports keep the master-detail split.
const mobileDetail = computed(() => isNarrow.value && selectedId.value !== null);

// Filtering the directory must not close an editor with changes in progress.
const selected = computed<ReturnType<typeof byId>>((previous) => {
  const id = selectedId.value;
  if (!id) return undefined;
  return byId(id) ?? (previous?.id === id ? previous : undefined);
});

const detailKind = computed<
  'new' | 'new-user' | 'new-external' | 'agent' | 'external' | 'user' | 'other' | 'none'
>(() => {
  if (selectedId.value === 'new') return 'new';
  if (selectedId.value === 'new-user') return 'new-user';
  if (selectedId.value === 'new-external') return 'new-external';
  const p = selected.value;
  if (!p) return selectedId.value ? 'other' : 'none';
  if (p.type === 'agent') return 'agent';
  if (p.type === 'user') return 'user';
  if (p.type === 'external') return 'external';
  return 'other';
});

// byId returns the broad BaseParticipant type; model/module are agent/service fields.
// Casts live here (script) because vue-tsc's template parser rejects inline `as` expressions.
const modelValue = computed(() => {
  if (detailKind.value !== 'other') return undefined;
  const s = selected.value;
  if (!s) return undefined;
  return (s as { model?: { model?: string } }).model?.model;
});

const moduleValue = computed(() => {
  if (detailKind.value !== 'other') return undefined;
  const s = selected.value;
  if (!s) return undefined;
  return (s as { module?: string }).module;
});

function onSaved(id: string): void {
  select(id);
  requestLoad();
}

function onRetired(): void {
  select(null);
  requestLoad();
}
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <header
      class="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3"
    >
      <h1 class="text-base font-semibold text-ink">Participants</h1>
      <div
        class="flex gap-1 rounded border border-line p-0.5 text-xs"
        role="group"
        aria-label="Participants view"
      >
        <button
          type="button"
          data-test="view-list"
          :aria-pressed="viewMode === 'list'"
          class="rounded px-3 py-1.5 font-medium hover:text-ink"
          :class="viewMode === 'list' ? 'bg-surface text-ink' : 'text-muted'"
          @click="viewMode = 'list'"
        >
          Directory
        </button>
        <button
          type="button"
          data-test="view-map"
          :aria-pressed="viewMode === 'map'"
          class="rounded px-3 py-1.5 font-medium hover:text-ink"
          :class="viewMode === 'map' ? 'bg-surface text-ink' : 'text-muted'"
          @click="viewMode = 'map'"
        >
          Live map
        </button>
      </div>
    </header>
    <TopologyMap v-if="viewMode === 'map'" class="flex-1" @select="openFromMap" />
    <div v-show="viewMode === 'list'" class="flex min-h-0 flex-1">
      <aside
        v-show="!mobileDetail"
        aria-label="Participant directory"
        data-test="participants-list-pane"
        class="flex w-full min-w-0 flex-col md:w-72 md:shrink-0 md:border-r md:border-line lg:w-80"
      >
        <div v-if="noAccess" data-test="participants-no-access" class="p-4 text-sm text-muted">
          You do not have access to participants.
        </div>
        <ParticipantsList
          v-else
          class="min-h-0 flex-1"
          :selected-id="selectedId"
          :loading="loading"
          :loaded="loadAttempted"
          :load-error="loadError"
          @select="select"
        >
          <template #filters>
            <details class="text-xs">
              <summary class="cursor-pointer rounded py-1 text-muted hover:text-ink">
                Filters <span v-if="hasFilters" class="ml-1 text-accent">· On</span>
              </summary>
              <div class="mt-2 space-y-2">
                <div class="flex flex-col gap-1">
                  <label for="participant-status">Status</label>
                  <select
                    id="participant-status"
                    v-model="statusFilter"
                    data-test="participant-status-filter"
                    class="rounded border border-line bg-surface px-2 py-1.5"
                  >
                    <option value="active">Active</option>
                    <option value="retired">Retired</option>
                    <option value="all">Any status</option>
                  </select>
                </div>
                <label class="flex flex-col gap-1">
                  Groups (comma-separated)
                  <input
                    v-model="groupFilterText"
                    data-test="participant-group-filter"
                    class="rounded border border-line bg-surface px-2 py-1.5"
                  />
                </label>
                <button
                  v-if="hasFilters"
                  type="button"
                  class="text-accent hover:underline"
                  @click="resetFilters"
                >
                  Reset filters
                </button>
              </div>
            </details>
            <div v-if="loadError" class="space-y-1 text-xs">
              <p role="alert" class="text-danger">{{ loadError }}</p>
              <button type="button" class="text-accent hover:underline" @click="requestLoad">
                Retry loading participants
              </button>
            </div>
          </template>
        </ParticipantsList>
      </aside>
      <section
        v-if="!isNarrow || mobileDetail"
        aria-label="Participant details"
        data-test="participant-detail-pane"
        class="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <button
          v-if="isNarrow"
          type="button"
          data-test="mobile-back"
          class="shrink-0 self-start px-4 py-2 text-xs text-muted hover:text-ink"
          @click="select(null)"
        >
          ← Back to directory
        </button>
        <div
          v-if="detailKind === 'none'"
          data-test="participant-empty"
          class="m-auto space-y-1 px-6 py-8 text-center text-sm text-muted"
        >
          <h2 class="text-base font-medium text-ink">Select a participant</h2>
          <p>Choose someone from the directory to view their details or edit their settings.</p>
        </div>
        <AgentEditor
          v-else-if="detailKind === 'new'"
          participant-id="new"
          @saved="onSaved"
          @retired="onRetired"
        />
        <AgentEditor
          v-else-if="detailKind === 'agent'"
          :key="selectedId ?? undefined"
          :participant-id="selectedId!"
          @saved="onSaved"
          @retired="onRetired"
        />
        <UserEditor
          v-else-if="detailKind === 'user'"
          :key="selectedId ?? undefined"
          :participant-id="selectedId!"
          @saved="onSaved"
          @retired="onRetired"
        />
        <UserEditor
          v-else-if="detailKind === 'new-user'"
          participant-id="new"
          @saved="onSaved"
          @retired="onRetired"
        />
        <ExternalEditor
          v-else-if="detailKind === 'new-external'"
          participant-id="new"
          @saved="onSaved"
          @retired="onRetired"
        />
        <ExternalEditor
          v-else-if="detailKind === 'external'"
          :key="selectedId ?? undefined"
          :participant-id="selectedId!"
          @saved="onSaved"
          @retired="onRetired"
        />
        <div
          v-else-if="detailKind === 'other' && selected"
          data-test="participant-detail"
          class="overflow-y-auto p-4 sm:px-6"
        >
          <div class="mx-auto max-w-3xl">
            <h2 class="break-words text-lg font-semibold text-ink">{{ selected.name }}</h2>
            <p class="mt-0.5 break-all font-mono text-xs text-muted">{{ selected.id }}</p>
            <dl class="mt-4 max-w-md text-sm [&_dd]:break-all">
              <div class="flex justify-between border-b border-line py-1">
                <dt class="text-faint">Type</dt>
                <dd>{{ selected.type }}</dd>
              </div>
              <div class="flex justify-between border-b border-line py-1">
                <dt class="text-faint">Status</dt>
                <dd>{{ selected.status }}</dd>
              </div>
              <div v-if="modelValue" class="flex justify-between border-b border-line py-1">
                <dt class="text-faint">Model</dt>
                <dd class="font-mono">{{ modelValue }}</dd>
              </div>
              <div v-if="moduleValue" class="flex justify-between border-b border-line py-1">
                <dt class="text-faint">Module</dt>
                <dd class="font-mono">{{ moduleValue }}</dd>
              </div>
            </dl>
          </div>
        </div>
        <p v-else class="p-6 text-sm text-muted">
          Participant details are unavailable in this directory.
        </p>
      </section>
    </div>
  </div>
</template>
