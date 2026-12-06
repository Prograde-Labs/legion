<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { formatToolResultForModel } from '@legion-collective/types';
import type { ToolResult } from '@legion-collective/types';
import { lookupRenderer } from '../renderers/registry.js';

const props = defineProps<{
  tool: string;
  args?: unknown;
  result: ToolResult;
  expanded?: boolean;
}>();
const rawResult = computed(() => formatToolResultForModel(props.result));
const error = computed(() => props.result.error ?? props.result.message);
const copyMessage = ref('');

watch(rawResult, () => {
  copyMessage.value = '';
});

async function copyResult(): Promise<void> {
  const text = rawResult.value;
  let message = 'Copied.';
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    message = 'Could not copy.';
  }
  if (rawResult.value === text) copyMessage.value = message;
}
</script>

<template>
  <details
    data-test="tool-result-details"
    class="rounded-lg border border-line bg-surface px-3 py-2"
    :open="expanded"
  >
    <summary class="cursor-pointer font-medium">Tool Result</summary>
    <p v-if="error" class="mt-2 text-danger [overflow-wrap:anywhere]">{{ error }}</p>
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        class="rounded border border-line px-2 py-1 text-xs hover:bg-surface-raised"
        @click="copyResult"
      >
        Copy raw result
      </button>
      <span role="status" class="text-xs text-muted">{{ copyMessage }}</span>
    </div>
    <div data-test="readable-result" class="mt-2 overflow-x-auto">
      <template v-if="result.content != null">
        <pre
          v-if="result.content !== ''"
          class="font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
          >{{ result.content }}</pre>
        <p v-else class="text-muted">Empty output.</p>
      </template>
      <component
        v-else-if="!error || result.data != null"
        :is="lookupRenderer(tool)"
        :tool="tool"
        :args="args"
        :result="result.data ?? result"
      />
    </div>
    <details v-if="result.content != null && result.data != null" class="mt-2">
      <summary class="cursor-pointer text-muted">Tool data</summary>
      <div data-test="tool-data" class="mt-2 overflow-x-auto">
        <component :is="lookupRenderer(tool)" :tool="tool" :args="args" :result="result.data" />
      </div>
    </details>
  </details>
</template>
