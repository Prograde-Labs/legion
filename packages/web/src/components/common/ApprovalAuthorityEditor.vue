<script setup lang="ts">
import { computed } from 'vue';
import TagPicker from './TagPicker.vue';

const props = defineProps<{ availableTools: string[]; readonly?: boolean }>();
const authority = defineModel<{
  tools?: Record<string, boolean> | '*';
  participants?: string[] | '*';
} | null>({ required: true });

const isWildcard = computed(() => authority.value?.tools === '*');
const toolState = computed(() => {
  const tools = authority.value?.tools;
  return tools && tools !== '*' ? tools : {};
});

const selectedTools = computed({
  get: () =>
    Object.keys(toolState.value)
      .filter((tool) => toolState.value[tool])
      .sort(),
  set: (tools: string[]) => {
    const selected = new Set(tools);
    const entries = new Set([...Object.keys(toolState.value), ...tools]);
    authority.value = {
      ...authority.value,
      tools: Object.fromEntries([...entries].map((tool) => [tool, selected.has(tool)])),
    };
  },
});

const toolOptions = computed(() =>
  [...props.availableTools].sort().map((tool) => ({ value: tool, label: tool })),
);

function setWildcard(event: Event) {
  authority.value = {
    ...authority.value,
    tools: (event.target as HTMLInputElement).checked ? '*' : {},
  };
}
</script>

<template>
  <div class="space-y-3 rounded-md border border-line p-3">
    <p v-if="readonly" data-test="authority-readonly" class="text-xs text-muted">
      You do not have permission to change approval authority. The existing configuration is
      preserved.
    </p>
    <label class="flex items-center gap-2 text-xs">
      <input
        type="checkbox"
        data-test="wildcard"
        :checked="isWildcard"
        :disabled="readonly"
        @change="setWildcard"
      />
      May approve any tool (wildcard)
    </label>
    <TagPicker
      v-if="!isWildcard"
      v-model="selectedTools"
      :options="toolOptions"
      :readonly="readonly"
      label="Approvable tools"
      placeholder="Browse or search for tools to add…"
      empty-text="No tools selected."
    />
  </div>
</template>
