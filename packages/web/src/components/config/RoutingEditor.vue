<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import type { RoutingConfig } from '@legion-collective/types';
import { useLegionApi } from '../../composables/useLegionApi.js';
import { friendlyToolError } from '../../composables/friendlyToolError.js';

const props = defineProps<{
  scope: 'system' | 'workspace';
  routing: RoutingConfig;
  providerNames: string[];
}>();
const emit = defineEmits<{ saved: [] }>();
const { execute } = useLegionApi();

interface RoutingRow {
  model: string;
  providers: string[];
}

const rows = ref<RoutingRow[]>([]);
const error = ref<string | null>(null);
const search = ref('');
const visibleRows = computed(() => {
  const query = search.value.trim().toLowerCase();
  return rows.value.filter((row) => row.model.toLowerCase().includes(query));
});

watch(
  () => props.routing,
  (routing) => {
    error.value = null;
    rows.value = Object.entries(routing.models ?? {}).map(([model, providers]) => ({
      model,
      providers: [...providers],
    }));
  },
  { deep: true, immediate: true },
);

const newModelId = ref('');
const saving = ref(false);

function addRow() {
  const id = newModelId.value.trim();
  if (!id || rows.value.some((r) => r.model === id)) return;
  rows.value.push({ model: id, providers: [] });
  newModelId.value = '';
  search.value = '';
}

function removeRow(row: RoutingRow) {
  rows.value.splice(rows.value.indexOf(row), 1);
}

function moveProviderUp(providers: string[], provIndex: number) {
  if (provIndex === 0) return;
  [providers[provIndex - 1], providers[provIndex]] = [
    providers[provIndex],
    providers[provIndex - 1],
  ];
}

function moveProviderDown(providers: string[], provIndex: number) {
  if (provIndex === providers.length - 1) return;
  [providers[provIndex], providers[provIndex + 1]] = [
    providers[provIndex + 1],
    providers[provIndex],
  ];
}

function addProvider(providers: string[], providerName: string) {
  if (providerName && !providers.includes(providerName)) {
    providers.push(providerName);
  }
}

const availableProviders = computed(
  () =>
    new Map(
      rows.value.map((row) => [
        row.model,
        props.providerNames.filter((provider) => !row.providers.includes(provider)),
      ]),
    ),
);

async function save() {
  saving.value = true;
  error.value = null;
  try {
    const models = new Map<string, string[]>();
    const omitted = new Set<RoutingRow>();
    for (const row of rows.value) {
      if (row.model && row.providers.length > 0) {
        models.set(row.model, [...row.providers]);
      } else {
        omitted.add(row);
      }
    }
    await execute('save_routing', {
      scope: props.scope,
      routing: { models: Object.fromEntries(models) },
    });
    // Keep rules added or filled while this save was in flight.
    rows.value = rows.value.filter((row) => !omitted.has(row) || row.providers.length > 0);
    emit('saved');
  } catch (err) {
    error.value = friendlyToolError(err);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="space-y-3">
    <div class="flex flex-wrap gap-2">
      <input
        v-model="newModelId"
        :aria-label="`Model ID for ${scope} routing`"
        placeholder="Enter a model ID"
        @keyup.enter="addRow"
        class="min-w-0 flex-1 rounded border border-line bg-bg px-3 py-2 text-sm text-ink"
      />
      <button
        @click="addRow"
        :disabled="!newModelId.trim() || rows.some((row) => row.model === newModelId.trim())"
        class="rounded border border-line px-3 py-2 text-xs text-accent disabled:opacity-50"
      >
        + Add model
      </button>
    </div>
    <input
      v-if="rows.length"
      v-model="search"
      type="search"
      :aria-label="`Search ${scope} model rules`"
      placeholder="Search by model ID…"
      class="w-full rounded border border-line bg-bg px-3 py-2 text-sm text-ink"
    />
    <p v-if="!rows.length" class="rounded border border-dashed border-line p-3 text-sm text-muted">
      No model rules configured.
    </p>
    <div
      v-else-if="!visibleRows.length"
      class="rounded border border-dashed border-line p-3 text-sm text-muted"
    >
      No rules match your search.
      <button
        type="button"
        data-test="clear-routing-search"
        class="ml-1 text-accent underline"
        @click="search = ''"
      >
        Clear search
      </button>
    </div>
    <div
      v-for="row in visibleRows"
      :key="row.model"
      data-test="routing-row"
      class="border border-line rounded p-3 space-y-2"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="min-w-0 break-all font-mono text-xs font-semibold text-ink">{{
          row.model
        }}</span>
        <button
          @click="removeRow(row)"
          :aria-label="`Remove rule for ${row.model}`"
          class="text-xs text-danger hover:underline"
        >
          Remove
        </button>
      </div>
      <div class="space-y-1">
        <div v-for="(prov, provIndex) in row.providers" :key="prov" class="flex items-center gap-1">
          <span class="text-[10px] text-muted w-4">{{ provIndex + 1 }}.</span>
          <span
            class="min-w-0 flex-1 break-all rounded border border-accent/20 bg-accent-soft px-2 py-1 font-mono text-xs text-accent"
          >
            {{ prov }}
          </span>
          <button
            @click="moveProviderUp(row.providers, provIndex)"
            :aria-label="`Move ${prov} up`"
            :disabled="provIndex === 0"
            class="px-2 py-1 text-sm text-muted hover:text-ink disabled:opacity-30"
          >
            ↑
          </button>
          <button
            @click="moveProviderDown(row.providers, provIndex)"
            :aria-label="`Move ${prov} down`"
            :disabled="provIndex === row.providers.length - 1"
            class="px-2 py-1 text-sm text-muted hover:text-ink disabled:opacity-30"
          >
            ↓
          </button>
          <button
            @click="row.providers.splice(provIndex, 1)"
            :aria-label="`Remove ${prov} from ${row.model}`"
            class="px-2 py-1 text-sm text-danger hover:brightness-110"
          >
            ×
          </button>
        </div>
        <p v-if="row.providers.length === 0" class="text-[10px] text-faint italic">
          {{
            availableProviders.get(row.model)?.length
              ? 'Choose a provider below.'
              : 'No providers selected.'
          }}
        </p>
      </div>
      <select
        v-if="availableProviders.get(row.model)?.length"
        :aria-label="`Add provider for ${row.model}`"
        @change="
          (e) => {
            addProvider(row.providers, (e.target as HTMLSelectElement).value);
            (e.target as HTMLSelectElement).value = '';
          }
        "
        class="w-full rounded border border-line bg-bg px-2 py-1.5 text-sm text-ink"
      >
        <option value="">+ Add provider…</option>
        <option v-for="p in availableProviders.get(row.model)" :key="p" :value="p">{{ p }}</option>
      </select>
    </div>

    <div
      class="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface py-2"
    >
      <p
        v-if="error"
        data-test="routing-error"
        role="alert"
        class="mr-auto min-w-0 break-words text-xs text-danger"
      >
        {{ error }}
      </p>
      <button
        data-test="routing-save"
        @click="save"
        :disabled="saving"
        class="text-xs px-3 py-1.5 bg-accent text-on-accent font-bold rounded disabled:opacity-50"
      >
        {{ saving ? 'Saving…' : `Save ${scope} routing` }}
      </button>
    </div>
  </div>
</template>
