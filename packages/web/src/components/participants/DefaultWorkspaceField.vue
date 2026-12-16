<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { WorkspaceDefinition, WorkspaceInstance } from '@legion-collective/types';
import { useLegionApi } from '../../composables/useLegionApi.js';
import { useToolAccess } from '../../composables/useToolAccess.js';

const props = defineProps<{ legacyRoot: string }>();
const selection = defineModel<string>({ required: true });
const { execute } = useLegionApi();
const toolAccess = useToolAccess();
const entries = ref<{ id: string; name: string }[]>([]);
const canList = computed(() => toolAccess.can('list_workspaces') === 'auto');

watch(
  canList,
  async (allowed, _, onCleanup) => {
    entries.value = [];
    if (!allowed) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    try {
      const result = await execute<{
        workspaces: { definition: WorkspaceDefinition; instances: WorkspaceInstance[] }[];
      }>('list_workspaces');
      if (cancelled) return;
      entries.value = result.workspaces.flatMap(({ definition, instances }) =>
        instances.map(({ id, label }) => ({ id, name: label ?? `${definition.name} (${id})` })),
      );
    } catch {
      // An existing configured ID stays visible even when discovery is unavailable.
    }
  },
  { immediate: true },
);
</script>

<template>
  <label v-if="canList || selection" class="flex flex-col gap-1">
    <span class="text-xs text-faint">Default workspace</span>
    <select v-model="selection" class="rounded border border-line bg-surface px-2 py-1">
      <option value="">
        {{
          props.legacyRoot ? `Legacy root (${props.legacyRoot})` : 'Inherit collective workspace'
        }}
      </option>
      <option v-if="selection && !entries.some(({ id }) => id === selection)" :value="selection">
        {{ selection }} (configured)
      </option>
      <option v-for="entry in entries" :key="entry.id" :value="entry.id">{{ entry.name }}</option>
    </select>
  </label>
</template>
