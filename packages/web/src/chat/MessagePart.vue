<script setup lang="ts">
import { computed } from 'vue';
import type { MessageData } from '@legion-collective/types';
import MarkdownContent from '../components/MarkdownContent.vue';
import ReasoningDisclosure from '../components/conversations/ReasoningDisclosure.vue';
import CompactionNotice from './CompactionNotice.vue';
import ToolCallChip from './ToolCallChip.vue';
import { lookupRenderer } from '../renderers/registry.js';

const props = defineProps<{
  message: MessageData;
  author?: string;
  streaming?: boolean;
  liveCalls?: Array<{ id: string; name: string; preview: string }>;
}>();

type ToolCallData = NonNullable<MessageData['toolCalls']>[number];
type ToolCallResult = NonNullable<MessageData['toolResults']>[number];

const emit = defineEmits<{ open: [tool: string, payload: Record<string, unknown>] }>();

const toolPairs = computed(() => {
  if (props.liveCalls?.length) {
    return props.liveCalls.map((call) => ({
      call: { id: call.id, name: call.name, arguments: {} },
      result: undefined,
      preview: call.preview,
    }));
  }
  const calls: ToolCallData[] = props.message.toolCalls ?? [];
  const results = new Map<string, ToolCallResult>(
    (props.message.toolResults ?? []).map((r) => [r.id, r]),
  );
  return calls.map((c) => ({
    call: c,
    result: results.get(c.id),
    preview: undefined,
  }));
});

function summarizeArgs(args: string): string {
  const text = args.trim();
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function chipStatus(result?: ToolCallResult): 'running' | 'done' | 'error' {
  if (!result) return 'running';
  return result.result.status === 'error' ? 'error' : 'done';
}
</script>

<template>
  <article
    data-test="msg"
    class="flex min-w-0 flex-col gap-2"
    :class="message.role === 'user' ? 'items-end' : 'items-start'"
  >
    <CompactionNotice v-if="message.type === 'summary'" :message="message" />
    <template v-else>
      <p v-if="author" class="max-w-full truncate text-xs font-semibold text-muted">{{ author }}</p>
      <ReasoningDisclosure
        v-if="message.reasoning"
        :content="message.reasoning"
        :streaming="streaming ?? false"
      />
      <div
        v-if="message.content"
        data-test="bubble"
        class="min-w-0 text-[0.9375rem] leading-relaxed [overflow-wrap:anywhere]"
        :class="
          message.role === 'user'
            ? 'max-w-[90%] rounded-2xl rounded-tr-md bg-bubble-user px-4 py-2.5'
            : 'w-full'
        "
      >
        <MarkdownContent :content="message.content" class="max-w-full overflow-x-auto" />
      </div>
      <div v-if="toolPairs.length" class="flex max-w-full min-w-0 flex-col items-start gap-1.5">
        <div
          v-for="pair in toolPairs"
          :key="pair.call.id"
          data-test="tool-call"
          class="flex max-w-full flex-col items-start gap-1"
        >
          <ToolCallChip
            :tool="pair.call.name"
            :status="chipStatus(pair.result)"
            :disabled="pair.preview !== undefined"
            :payload="{
              tool: pair.call.name,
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
    <slot name="actions" :message="message" />
  </article>
</template>
