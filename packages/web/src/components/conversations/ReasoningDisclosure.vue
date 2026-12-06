<script setup lang="ts">
import MarkdownContent from '../MarkdownContent.vue';

defineOptions({ name: 'ReasoningDisclosure' });
defineProps<{ content: string; streaming: boolean }>();
</script>

<template>
  <details
    data-reasoning
    :data-streaming-reasoning="streaming ? '' : undefined"
    class="max-w-[85%] rounded border border-line bg-surface/60 px-2.5 py-2 text-muted"
  >
    <summary class="cursor-pointer select-none text-xs font-medium text-accent">
      Reasoning
      <span
        v-if="streaming"
        class="ml-1 inline-block size-1.5 rounded-full bg-accent motion-safe:animate-pulse"
        aria-hidden="true"
      />
    </summary>
    <MarkdownContent :content="content" class="mt-2 text-xs leading-relaxed" />
  </details>
</template>
