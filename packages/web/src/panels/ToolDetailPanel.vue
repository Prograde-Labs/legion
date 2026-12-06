<script setup lang="ts">
import { computed } from 'vue';
import { lookupRenderer } from '../renderers/registry.js';

defineOptions({ name: 'ToolDetailPanel' }); // SFCs get __name, not name, from plugin-vue

const props = defineProps<{ payload: Record<string, unknown> }>();

const tool = computed(() => String(props.payload['tool'] ?? 'tool'));
const args = computed(() => props.payload['args']);
const result = computed(
  () => props.payload['result'] as { status?: string; data?: unknown; error?: string } | undefined,
);
const argsJson = computed(() => JSON.stringify(args.value ?? {}, null, 2));
const status = computed(() => (result.value ? (result.value.status ?? 'done') : 'pending'));
</script>

<template>
  <div class="flex h-full flex-col gap-3 overflow-y-auto p-4 text-sm">
    <div class="flex flex-wrap items-center gap-2">
      <h3 data-test="panel-tool" class="min-w-0 font-mono text-sm [overflow-wrap:anywhere]">
        {{ tool }}
      </h3>
      <span
        data-test="panel-status"
        class="ml-auto shrink-0 rounded-full px-2 py-0.5 text-xs"
        :class="status === 'error' ? 'bg-danger/10 text-danger' : 'bg-accent-soft text-accent'"
        >{{ status }}</span
      >
    </div>
    <p v-if="result?.error" class="text-sm text-danger [overflow-wrap:anywhere]">
      {{ result.error }}
    </p>
    <details class="rounded-lg border border-line bg-surface px-3 py-2">
      <summary class="cursor-pointer font-medium">Inputs</summary>
      <pre class="mt-2 overflow-x-auto font-mono text-xs">{{ argsJson }}</pre>
    </details>
    <details v-if="result" open class="rounded-lg border border-line bg-surface px-3 py-2">
      <summary class="cursor-pointer font-medium">Result</summary>
      <div class="mt-2 overflow-x-auto">
        <component
          :is="lookupRenderer(tool)"
          :tool="tool"
          :args="args"
          :result="result.data ?? result"
        />
      </div>
    </details>
  </div>
</template>
