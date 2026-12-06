<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ args?: unknown }>();
const json = computed(() => JSON.stringify(props.args ?? {}, null, 2));
</script>

<template>
  <details class="rounded-lg border border-line bg-surface px-3 py-2">
    <summary class="cursor-pointer font-medium">Inputs</summary>
    <pre class="mt-2 overflow-x-auto font-mono text-xs">{{ json }}</pre>
  </details>
</template>
