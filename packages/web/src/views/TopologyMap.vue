<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  useTemplateRef,
  watch,
} from 'vue';
import type { BaseParticipant, ParticipantType, StreamChunk } from '@legion-collective/types';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useParticipants } from '../composables/useParticipants.js';
import { useToolStream } from '../composables/useToolStream.js';
import { useWebSocket } from '../composables/useWebSocket.js';
import TypeBadge from '../components/common/TypeBadge.vue';
import TopologyParticipantDetails from './TopologyParticipantDetails.vue';

const emit = defineEmits<{ select: [participantId: string] }>();

const { participants, byId, loading } = useParticipants();
const { execute } = useLegionApi();
const mcpSources = ref<{ name: string }[]>([]);

onMounted(async () => {
  try {
    mcpSources.value = await execute<{ name: string }[]>('list_mcp_sources', {});
  } catch {
    // Infrastructure details are optional; the directory has its own access policy.
  }
});

type View = 'groups' | 'types' | 'middleware';
interface Branch {
  id: string;
  name: string;
  members: BaseParticipant[];
  types: Map<ParticipantType, number>;
}

const view = ref<View>('groups');
const query = ref('');
const activeBranchId = ref<string | null>(null);
const inspectedId = ref<string | null>(null);
const page = ref(1);
const PAGE_SIZE = 24;

const typeLabels: Record<ParticipantType, string> = {
  agent: 'Agents',
  external: 'External agents',
  user: 'Users',
  service: 'Services',
  mock: 'Mocks',
};

const typeColours: Record<ParticipantType, string> = {
  agent: 'bg-accent',
  external: 'bg-accent-soft',
  user: 'bg-success',
  service: 'bg-warning',
  mock: 'bg-faint',
};

const viewLabels: Record<View, string> = {
  groups: 'Groups',
  types: 'Participant types',
  middleware: 'Enabled middleware',
};

function enabledMiddleware(participant: BaseParticipant): string[] {
  return (participant.middleware ?? [])
    .filter((item) => item.enabled !== false)
    .map((item) => item.type);
}

const matchingParticipants = computed(() => {
  const search = query.value.trim().toLowerCase();
  return participants.value
    .filter((p) =>
      [p.name, p.id, p.type, ...(p.groups ?? []), ...enabledMiddleware(p)].some((term) =>
        term.toLowerCase().includes(search),
      ),
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
});

const branches = computed(() => {
  const groups = new Map<string, Branch>();
  for (const participant of matchingParticipants.value) {
    let labels: string[] = [];
    let fallback = '';
    switch (view.value) {
      case 'groups':
        labels = participant.groups ?? [];
        fallback = 'Ungrouped';
        break;
      case 'types':
        labels = [typeLabels[participant.type]];
        break;
      case 'middleware':
        labels = enabledMiddleware(participant);
        fallback = 'No enabled middleware';
        break;
    }
    const memberships = labels.length
      ? [...new Set(labels)].map((name) => ({ id: `named:${name}`, name }))
      : [{ id: 'fallback', name: fallback }];
    for (const { id, name } of memberships) {
      let branch = groups.get(id);
      if (!branch) {
        branch = { id, name, members: [], types: new Map() };
        groups.set(id, branch);
      }
      branch.members.push(participant);
      branch.types.set(participant.type, (branch.types.get(participant.type) ?? 0) + 1);
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      Number(a.id === 'fallback') - Number(b.id === 'fallback') || a.name.localeCompare(b.name),
  );
});

const activeBranch = computed(() =>
  branches.value.find((branch) => branch.id === activeBranchId.value),
);
const totalPages = computed(() =>
  Math.max(
    1,
    Math.ceil(
      (activeBranchId.value ? (activeBranch.value?.members.length ?? 0) : branches.value.length) /
        PAGE_SIZE,
    ),
  ),
);
const pageOffset = computed(() => (page.value - 1) * PAGE_SIZE);
const visibleBranches = computed(() =>
  activeBranchId.value ? [] : branches.value.slice(pageOffset.value, pageOffset.value + PAGE_SIZE),
);
const visibleMembers = computed(
  () => activeBranch.value?.members.slice(pageOffset.value, pageOffset.value + PAGE_SIZE) ?? [],
);
const inspected = computed(() => (inspectedId.value ? byId(inspectedId.value) : undefined));
const branchHeading = useTemplateRef('branch-heading');
const detailsHeading = useTemplateRef('details-heading');
let inspectedFrom: HTMLElement | null = null;

function changeBranch(id: string | null): void {
  activeBranchId.value = id;
  inspectedId.value = null;
  page.value = 1;
  void nextTick(() => branchHeading.value?.focus());
}

function inspect(participant: BaseParticipant, event: MouseEvent): void {
  inspectedFrom = event.currentTarget as HTMLElement;
  inspectedId.value = participant.id;
  void nextTick(() => detailsHeading.value?.focus());
}

function closeInspection(): void {
  inspectedId.value = null;
  if (inspectedFrom?.isConnected) inspectedFrom.focus();
  else branchHeading.value?.focus();
  inspectedFrom = null;
}

watch(view, () => {
  activeBranchId.value = null;
  inspectedId.value = null;
  page.value = 1;
});
watch(query, () => {
  inspectedId.value = null;
  page.value = 1;
});
watch(totalPages, (total) => {
  page.value = Math.min(page.value, total);
});

// Tool calls identify the actor, not a link between participants.
const recentActivity = reactive(new Map<string, { tool: string; until: number }>());
const RECENT_MS = 10_000;
const { getConnectionId } = useWebSocket();
const activityStream = useToolStream<Extract<StreamChunk, { data: unknown }>>(
  'watch_activity',
  () => ({}),
  {
    retainChunks: false,
    cancelOnUnmount: false,
    onChunk: (chunk) => {
      if (chunk.type !== 'tool:call') return;
      const { participantId, tool } = chunk.data as { participantId?: string; tool?: string };
      if (participantId && tool && byId(participantId)) {
        recentActivity.set(participantId, { tool, until: Date.now() + RECENT_MS });
      }
    },
  },
);
const connectionId = computed(getConnectionId);
const liveAvailable = computed(
  () => connectionId.value && activityStream.active.value && !activityStream.error.value,
);
const matchingIds = computed(() => new Set(matchingParticipants.value.map(({ id }) => id)));
const recentCount = computed(
  () => [...recentActivity.keys()].filter((id) => matchingIds.value.has(id)).length,
);
let unmounted = false;
watch(
  connectionId,
  (id) => {
    recentActivity.clear();
    if (id) {
      void activityStream
        .start()
        .then(async () => {
          if (unmounted) await activityStream.cancel();
        })
        .catch(() => undefined);
    }
  },
  { immediate: true },
);
const pruneTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, activity] of recentActivity) {
    if (activity.until <= now) recentActivity.delete(id);
  }
}, 1000);
onBeforeUnmount(() => {
  unmounted = true;
  clearInterval(pruneTimer);
  void activityStream.cancel().catch(() => undefined);
});
</script>

<template>
  <div class="min-h-0 overflow-y-auto">
    <div class="mx-auto max-w-7xl space-y-5 px-4 py-5 sm:px-6">
      <header class="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 class="text-lg font-semibold text-ink">Collective structure</h2>
          <p class="text-sm text-muted">
            Explore the participants visible to you. Status and group filters carry over from the
            directory.
          </p>
        </div>
        <div class="flex w-full flex-wrap gap-2 sm:w-auto">
          <input
            v-model="query"
            type="search"
            aria-label="Search the map"
            placeholder="Search the map"
            class="min-w-36 flex-1 rounded border border-line bg-surface px-3 py-2 text-sm"
          />
          <div class="flex items-center gap-2">
            <label for="topology-view" class="text-xs text-muted">View by</label>
            <select
              id="topology-view"
              v-model="view"
              class="rounded border border-line bg-surface px-2 py-2 text-sm"
            >
              <option v-for="(label, key) in viewLabels" :key="key" :value="key">
                {{ label }}
              </option>
            </select>
          </div>
        </div>
      </header>

      <div
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface p-3 text-sm"
      >
        <span class="font-medium text-ink">
          {{ matchingParticipants.length }}
          {{ matchingParticipants.length === 1 ? 'participant' : 'participants' }}
          <span v-if="query.trim()" class="font-normal text-muted"
            >of {{ participants.length }} in view</span
          >
        </span>
        <span v-if="liveAvailable" class="text-xs text-muted">
          <span class="mr-1 inline-block size-2 rounded-full bg-success" />
          Live activity · {{ recentCount }} recently used tools
        </span>
        <span v-else data-test="topology-live-error" class="text-xs text-muted">
          Live activity unavailable
        </span>
      </div>

      <section aria-label="Collective diagram">
        <div class="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            v-if="activeBranchId"
            type="button"
            class="text-sm text-accent hover:underline"
            @click="changeBranch(null)"
          >
            ← {{ viewLabels[view] }}
          </button>
          <h3 ref="branch-heading" tabindex="-1" class="font-semibold text-ink">
            {{ activeBranch?.name ?? viewLabels[view] }}
          </h3>
          <span v-if="activeBranch" class="text-xs text-muted"
            >{{ activeBranch.members.length }} in this branch</span
          >
        </div>
        <p v-if="!activeBranchId && view !== 'types'" class="mb-3 text-xs text-muted">
          Participants appear in every
          {{ view === 'groups' ? 'group they belong to' : 'enabled middleware branch they use' }}.
        </p>

        <div v-if="inspected" class="mb-4 rounded-lg border border-accent/40 bg-surface p-4">
          <div class="mb-3 flex flex-wrap items-start justify-between gap-2">
            <div>
              <h4 ref="details-heading" tabindex="-1" class="break-words font-semibold">
                {{ inspected.name }}
              </h4>
              <p class="break-all font-mono text-xs text-muted">{{ inspected.id }}</p>
            </div>
            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                class="rounded bg-accent-soft px-3 py-1.5 text-xs text-accent"
                @click="emit('select', inspected.id)"
              >
                Open participant
              </button>
              <button
                type="button"
                class="rounded border border-line px-3 py-1.5 text-xs text-muted"
                @click="closeInspection"
              >
                Close preview
              </button>
            </div>
          </div>
          <TopologyParticipantDetails :participant="inspected" />
        </div>

        <p v-if="loading && !participants.length" role="status" class="text-sm text-muted">
          Loading participants…
        </p>
        <p
          v-else-if="activeBranchId && !visibleMembers.length"
          role="status"
          class="text-sm text-muted"
        >
          No participants in this branch match the current view.
        </p>
        <p
          v-else-if="!activeBranchId && !visibleBranches.length"
          role="status"
          class="text-sm text-muted"
        >
          No participants match the current view.
        </p>
        <div
          v-else
          class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,15rem),1fr))] gap-3 border-l border-accent/30 pl-3"
        >
          <button
            v-for="branch in visibleBranches"
            :key="branch.id"
            type="button"
            data-test="topology-branch"
            class="min-w-0 rounded-lg border border-line border-t-accent/60 bg-surface p-3 text-left hover:border-accent"
            @click="changeBranch(branch.id)"
          >
            <span class="flex items-start justify-between gap-2">
              <span class="break-all text-sm font-semibold text-ink">{{ branch.name }}</span>
              <span class="shrink-0 text-xs text-muted">{{ branch.members.length }} →</span>
            </span>
            <span aria-hidden="true" class="mt-2 flex h-1 gap-px overflow-hidden rounded-full">
              <span
                v-for="[type, count] in branch.types"
                :key="type"
                class="basis-0"
                :class="typeColours[type]"
                :style="{ flexGrow: count }"
              />
            </span>
            <span class="mt-2 flex flex-wrap gap-x-2 gap-y-1">
              <span
                v-for="[type, count] in branch.types"
                :key="type"
                class="inline-flex items-center gap-1 text-xs text-muted"
              >
                <TypeBadge :type="type" /> {{ count }}
              </span>
            </span>
            <span class="mt-2 block truncate text-xs text-muted">
              {{
                branch.members
                  .slice(0, 3)
                  .map((participant) => participant.name)
                  .join(', ')
              }}
            </span>
          </button>
          <button
            v-for="participant in visibleMembers"
            :key="participant.id"
            type="button"
            data-test="topo-node"
            :aria-pressed="inspectedId === participant.id"
            class="min-w-0 rounded-lg border border-line bg-surface p-3 text-left hover:border-accent"
            :class="{ 'border-accent': inspectedId === participant.id }"
            @click="inspect(participant, $event)"
          >
            <span class="flex items-start justify-between gap-2">
              <span class="break-all text-sm font-medium text-ink">{{ participant.name }}</span>
              <TypeBadge :type="participant.type" />
            </span>
            <span class="mt-1 block truncate font-mono text-xs text-muted">{{
              participant.id
            }}</span>
            <span v-if="participant.status === 'retired'" class="mt-1 block text-xs text-muted"
              >Retired</span
            >
            <span
              v-if="recentActivity.has(participant.id)"
              data-test="topology-recent"
              class="mt-2 block break-all text-xs text-success"
            >
              Recent tool call: {{ recentActivity.get(participant.id)?.tool }}
            </span>
          </button>
        </div>
        <nav
          v-if="totalPages > 1"
          aria-label="Map pages"
          class="mt-4 flex flex-wrap items-center gap-3 text-xs text-muted"
        >
          <button
            type="button"
            :disabled="page === 1"
            class="rounded border border-line px-3 py-1.5 disabled:opacity-50"
            @click="page -= 1"
          >
            Previous
          </button>
          <span>Page {{ page }} of {{ totalPages }}</span>
          <button
            type="button"
            :disabled="page === totalPages"
            class="rounded border border-line px-3 py-1.5 disabled:opacity-50"
            @click="page += 1"
          >
            Next
          </button>
        </nav>
      </section>

      <details v-if="mcpSources.length" class="rounded-lg border border-line p-3">
        <summary class="cursor-pointer text-sm font-medium">
          Configured MCP sources · {{ mcpSources.length }}
        </summary>
        <ul class="mt-2 flex flex-wrap gap-2">
          <li
            v-for="source in mcpSources"
            :key="source.name"
            data-test="topology-mcp"
            class="break-all rounded bg-surface px-2 py-1 font-mono text-xs text-muted"
          >
            {{ source.name }}
          </li>
        </ul>
      </details>
    </div>
  </div>
</template>
