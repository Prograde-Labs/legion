<script setup lang="ts">
import { computed } from 'vue';
import type { ToolResult } from '@legion-collective/types';
import Thread from '../chat/Thread.vue';
import ToolInputs from './ToolInputs.vue';
import ToolResultDetails from './ToolResultDetails.vue';

const props = defineProps<{ payload: Record<string, unknown> }>();

const emit = defineEmits<{ jump: [messageId: string] }>();

// Chip payload contract (MessagePart): { tool, args, result }. The NEW
// sub-conversation id arrives in result.data.conversationId — args carries a
// conversationId only when the side-conversation already existed. Resolve from
// either so the embedded Thread gets a real id instead of mounting empty.
const result = computed(
  () =>
    props.payload['result'] as (ToolResult & { data?: { conversationId?: string } }) | undefined,
);
const args = computed(() => props.payload['args'] as { conversationId?: string } | undefined);
const conversationId = computed(() =>
  String(args.value?.conversationId ?? result.value?.data?.conversationId ?? ''),
);
const failed = computed(
  () =>
    result.value?.status === 'error' ||
    result.value?.status === 'rejected' ||
    !!(result.value?.error ?? result.value?.message),
);
const highlight = computed(() => ({
  outboundMessageId: props.payload['outboundMessageId'] as string | undefined,
  replyMessageId: props.payload['replyMessageId'] as string | undefined,
}));
</script>

<template>
  <div class="flex h-full min-w-0 flex-col">
    <div class="flex items-center gap-2 border-b border-line px-3 py-1.5 text-xs text-muted">
      <span>Sub-chat {{ conversationId }}</span>
      <button
        v-if="highlight.replyMessageId"
        type="button"
        data-test="jump-to-message"
        class="ml-auto rounded bg-surface px-2 py-0.5 hover:bg-surface-raised"
        @click="emit('jump', highlight.replyMessageId!)"
      >
        Jump to message in main thread
      </button>
    </div>
    <div class="flex max-h-[45%] shrink-0 flex-col gap-2 overflow-y-auto px-3 py-2 text-sm">
      <ToolInputs :args="args" />
      <ToolResultDetails
        v-if="result"
        tool="communicate"
        :args="args"
        :result="result"
        :expanded="failed"
      />
    </div>
    <div class="flex min-h-0 flex-1 flex-col">
      <Thread v-if="conversationId" :conversation-id="conversationId" :highlight="highlight" />
      <div v-else-if="!failed" data-test="subchat-empty" class="p-6 text-sm text-faint">
        No sub-conversation yet — this message did not spawn one.
      </div>
    </div>
  </div>
</template>
