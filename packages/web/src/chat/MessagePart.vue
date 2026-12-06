<script setup lang="ts">
import { computed } from 'vue';
import type { MessageData } from '@legion-collective/types';
import MarkdownContent from '../components/MarkdownContent.vue';
import ReasoningDisclosure from '../components/conversations/ReasoningDisclosure.vue';
import CompactionNotice from './CompactionNotice.vue';
import ToolCallList from './ToolCallList.vue';
import { pairToolCalls, type LiveToolCall } from './toolActivity.js';

const props = defineProps<{
  message: MessageData;
  author?: string;
  streaming?: boolean;
  liveCalls?: LiveToolCall[];
  hideTools?: boolean;
}>();

const emit = defineEmits<{ open: [tool: string, payload: Record<string, unknown>] }>();
const toolPairs = computed(() => pairToolCalls(props.message, props.liveCalls));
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
      <ToolCallList
        v-if="!hideTools"
        :pairs="toolPairs"
        :message-id="message.id"
        @open="(tool, payload) => emit('open', tool, payload)"
      />
    </template>
    <slot name="actions" :message="message" />
  </article>
</template>
