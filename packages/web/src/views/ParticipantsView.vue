<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useParticipants } from '../composables/useParticipants.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useNarrowViewport } from '../composables/useNarrowViewport.js';
import { useParticipantSelection } from './useParticipantSelection.js';
import ParticipantsList from './ParticipantsList.vue';
import TopologyMap from './TopologyMap.vue';
import AgentEditor from './AgentEditor.vue';
import UserEditor from './UserEditor.vue';

const { byId, load, loading, participants } = useParticipants();
const { selectedId, select } = useParticipantSelection();
const { isNarrow } = useNarrowViewport();

const toolAccess = useToolAccess();
const accessLoaded = computed(() => toolAccess.loaded.value);
const noAccess = computed(
  () => accessLoaded.value && toolAccess.can('list_participants') === 'hidden',
);
/** Set only when this view initiates a load, so the empty message never flashes. */
const loadAttempted = ref(false);

const statusFilter = ref<'active' | 'retired' | 'all'>('active');
const groupFilterText = ref('');
const groupFilters = computed(() =>
  groupFilterText.value
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
);

function requestLoad(): void {
  loadAttempted.value = true;
  void load({ status: statusFilter.value, groups: groupFilters.value }).catch(() => {});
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

// Single-pane mobile layout: below the md breakpoint only one pane shows at a
// time — the list until something is selected, then the detail (with a back
// button). Wide viewports keep the master-detail split.
const mobileDetail = computed(() => isNarrow.value && selectedId.value !== null);

const selected = computed(() => (selectedId.value ? byId(selectedId.value) : undefined));

const detailKind = computed<'new' | 'new-user' | 'agent' | 'user' | 'other' | 'none'>(() => {
  if (selectedId.value === 'new') return 'new';
  if (selectedId.value === 'new-user') return 'new-user';
  const p = selected.value;
  if (!p) return selectedId.value ? 'other' : 'none';
  if (p.type === 'agent') return 'agent';
  if (p.type === 'user') return 'user';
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
  <div class="flex h-full min-h-0">
    <div
      v-if="!mobileDetail"
      data-test="participants-list-pane"
      class="flex w-72 shrink-0 flex-col border-r border-line"
    >
      <div class="flex border-b border-line text-xs" role="tablist">
        <button
          type="button"
          data-test="view-list"
          class="flex-1 py-1.5"
          :class="viewMode === 'list' ? 'bg-surface text-ink' : 'text-muted'"
          @click="viewMode = 'list'"
        >
          List
        </button>
        <button
          type="button"
          data-test="view-map"
          class="flex-1 py-1.5"
          :class="viewMode === 'map' ? 'bg-surface text-ink' : 'text-muted'"
          @click="viewMode = 'map'"
        >
          Map
        </button>
      </div>
      <template v-if="viewMode === 'map'">
        <TopologyMap class="min-h-0 flex-1" @select="select" />
      </template>
      <template v-else>
        <div v-if="noAccess" data-test="participants-no-access" class="p-4 text-sm text-faint">
          You do not have access to participants.
        </div>
        <div v-else class="flex min-h-0 flex-1 flex-col">
          <div class="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2 text-xs">
            <label class="flex items-center gap-1">
              Status
              <select
                v-model="statusFilter"
                data-test="participant-status-filter"
                class="rounded border border-line bg-surface px-1 py-0.5"
              >
                <option value="active">Active</option>
                <option value="retired">Retired</option>
                <option value="all">All</option>
              </select>
            </label>
            <input
              v-model="groupFilterText"
              data-test="participant-group-filter"
              placeholder="Groups (comma-separated)"
              class="rounded border border-line bg-surface px-2 py-0.5"
            />
          </div>
          <div
            v-if="!loading && loadAttempted && participants.length === 0"
            data-test="participants-empty"
            class="p-4 text-sm text-faint"
          >
            No participants yet.
          </div>
          <ParticipantsList v-else class="min-h-0 flex-1" @select="select" />
        </div>
      </template>
    </div>
    <div
      v-if="!isNarrow || mobileDetail"
      data-test="participant-detail-pane"
      class="min-h-0 min-w-0 flex-1 overflow-y-auto"
    >
      <button
        v-if="isNarrow"
        type="button"
        data-test="mobile-back"
        class="mb-2 rounded border border-line px-2 py-1 text-xs text-muted hover:bg-surface"
        @click="select(null)"
      >
        ← Back to list
      </button>
      <div
        v-if="detailKind === 'none'"
        data-test="participant-empty"
        class="p-6 text-sm text-faint"
      >
        Select a participant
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
      <dl
        v-else-if="detailKind === 'other' && selected"
        data-test="participant-detail"
        class="max-w-md p-6 text-sm"
      >
        <div class="flex justify-between border-b border-line py-1">
          <dt class="text-faint">Name</dt>
          <dd>{{ selected.name }}</dd>
        </div>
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
</template>
