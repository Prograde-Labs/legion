<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { formatToolResultForModel } from '@legion-collective/types';
import type { ToolResult } from '@legion-collective/types';
import { lookupRenderer } from '../renderers/registry.js';

defineOptions({ name: 'ToolDetailPanel' }); // SFCs get __name, not name, from plugin-vue

const props = defineProps<{ payload: Record<string, unknown> }>();

const tool = computed(() => String(props.payload['tool'] ?? 'tool'));
const args = computed(() => props.payload['args']);
const result = computed(() => props.payload['result'] as ToolResult | undefined);
const argsJson = computed(() => JSON.stringify(args.value ?? {}, null, 2));
const status = computed(() => (result.value ? (result.value.status ?? 'done') : 'pending'));
const error = computed(() => result.value?.error ?? result.value?.message);
const modelOutput = computed(() =>
  result.value ? formatToolResultForModel(result.value) : undefined,
);
const copyMessage = ref('');

watch(result, () => {
  copyMessage.value = '';
});

async function copyModelOutput(): Promise<void> {
  const currentResult = result.value;
  const text = modelOutput.value;
  if (text === undefined) return;

  let message = 'Copied.';
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    message = 'Could not copy.';
  }
  if (result.value === currentResult) copyMessage.value = message;
}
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
    <p v-if="error" class="text-sm text-danger [overflow-wrap:anywhere]">
      {{ error }}
    </p>
    <details v-if="result" open class="rounded-lg border border-line bg-surface px-3 py-2">
      <summary class="cursor-pointer font-medium">Result</summary>
      <div data-test="readable-result" class="mt-2 overflow-x-auto">
        <template v-if="result.content != null">
          <pre
            v-if="result.content !== ''"
            class="font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
            >{{ result.content }}</pre>
          <p v-else class="text-muted">Empty output.</p>
        </template>
        <component
          v-else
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
    <details
      v-if="modelOutput !== undefined"
      data-test="model-output"
      class="rounded-lg border border-line bg-surface px-3 py-2"
    >
      <summary class="cursor-pointer font-medium">Model output</summary>
      <div class="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="rounded border border-line px-2 py-1 text-xs hover:bg-surface-raised"
          @click="copyModelOutput"
        >
          Copy model output
        </button>
        <span role="status" class="text-xs text-muted">{{ copyMessage }}</span>
      </div>
      <pre
        v-if="modelOutput !== ''"
        class="mt-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
        >{{ modelOutput }}</pre>
      <p v-else class="mt-2 text-muted">Empty output.</p>
    </details>
    <details class="rounded-lg border border-line bg-surface px-3 py-2">
      <summary class="cursor-pointer font-medium">Inputs</summary>
      <pre class="mt-2 overflow-x-auto font-mono text-xs">{{ argsJson }}</pre>
    </details>
  </div>
</template>
