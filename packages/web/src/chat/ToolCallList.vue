<script setup lang="ts">
import ToolCallChip from './ToolCallChip.vue';
import { lookupRenderer } from '../renderers/registry.js';
import type { ToolCallPair } from './toolActivity.js';

defineProps<{ pairs: ToolCallPair[]; messageId: string }>();
const emit = defineEmits<{ open: [tool: string, payload: Record<string, unknown>] }>();

function summarizeArgs(args: string): string {
  const text = args.trim();
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}
</script>

<template>
  <div v-if="pairs.length" class="flex max-w-full min-w-0 flex-col items-start gap-1.5">
    <div
      v-for="pair in pairs"
      :key="pair.call.id"
      data-test="tool-call"
      class="flex max-w-full flex-col items-start gap-1"
    >
      <ToolCallChip
        :tool="pair.call.name"
        :status="pair.status"
        :disabled="pair.preview !== undefined"
        :payload="{
          tool: pair.call.name,
          messageId,
          callId: pair.call.id,
          args: pair.call.arguments,
          result: pair.result?.result,
        }"
        @open="(tool, payload) => emit('open', tool, payload)"
      />
      <span
        v-if="pair.preview?.trim()"
        data-test="tool-args"
        class="max-w-full truncate px-1 font-mono text-xs text-faint"
      >
        {{ summarizeArgs(pair.preview) }}
      </span>
      <details
        v-if="pair.result"
        class="max-w-full overflow-auto rounded-lg border border-line bg-surface px-2 py-1.5"
      >
        <summary class="cursor-pointer text-xs text-faint">Result</summary>
        <component
          :is="lookupRenderer(pair.call.name)"
          :tool="pair.call.name"
          :args="pair.call.arguments"
          :result="pair.result.result"
        />
      </details>
    </div>
  </div>
</template>
