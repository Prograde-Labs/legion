<script setup lang="ts">
import { computed } from 'vue';
import type { ToolResult } from '@legion-collective/types';
import ToolResultDetails from './ToolResultDetails.vue';

defineOptions({ name: 'ToolDetailPanel' }); // SFCs get __name, not name, from plugin-vue

const props = defineProps<{ payload: Record<string, unknown> }>();

const tool = computed(() => String(props.payload['tool'] ?? 'tool'));
const args = computed(() => props.payload['args']);
const result = computed(() => props.payload['result'] as ToolResult | undefined);
const argsJson = computed(() => JSON.stringify(args.value ?? {}, null, 2));
const status = computed(() => (result.value ? (result.value.status ?? 'done') : 'pending'));
</script>

<template>
  <div class="flex h-full min-w-0 flex-col gap-3 overflow-y-auto p-4 text-sm">
    <div class="flex flex-wrap items-center gap-2">
      <h3 data-test="panel-tool" class="min-w-0 font-mono text-sm [overflow-wrap:anywhere]">
        {{ tool }}
      </h3>
      <span
        data-test="panel-status"
        class="ml-auto shrink-0 rounded-full px-2 py-0.5 text-xs"
        :class="
          status === 'error' || status === 'rejected'
            ? 'bg-danger/10 text-danger'
            : 'bg-accent-soft text-accent'
        "
        >{{ status }}</span
      >
    </div>
    <details class="rounded-lg border border-line bg-surface px-3 py-2">
      <summary class="cursor-pointer font-medium">Inputs</summary>
      <pre class="mt-2 overflow-x-auto font-mono text-xs">{{ argsJson }}</pre>
    </details>
    <ToolResultDetails v-if="result" :tool="tool" :args="args" :result="result" expanded />
  </div>
</template>
