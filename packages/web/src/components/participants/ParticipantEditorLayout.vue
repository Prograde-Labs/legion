<script setup lang="ts">
import { useTemplateRef, watch } from 'vue';

defineProps<{
  title: string;
  participantId?: string;
  sections: string[];
  error: string | null;
}>();

const section = defineModel<string>({ required: true });
const content = useTemplateRef('content');
watch(section, () => {
  if (content.value) content.value.scrollTop = 0;
});
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col text-sm">
    <header class="shrink-0 border-b border-line">
      <div class="mx-auto max-w-3xl px-4 pt-4 sm:px-6">
        <h2 class="break-words text-lg font-semibold text-ink">{{ title }}</h2>
        <p v-if="participantId" class="mt-0.5 break-all font-mono text-xs text-muted">
          {{ participantId }}
        </p>
        <div aria-label="Participant settings" role="group" class="mt-3 flex flex-wrap gap-1">
          <button
            v-for="name in sections"
            :key="name"
            type="button"
            :aria-pressed="section === name"
            class="rounded-t border-b-2 px-2 py-2 text-xs font-medium hover:text-ink sm:px-3"
            :class="
              section === name ? 'border-accent text-accent' : 'border-transparent text-muted'
            "
            @click="section = name"
          >
            {{ name }}
          </button>
        </div>
      </div>
    </header>
    <div
      v-if="error"
      data-test="editor-error"
      role="alert"
      class="border-b border-line px-4 py-2 text-xs text-danger"
    >
      <div class="mx-auto max-w-3xl">{{ error }}</div>
    </div>
    <div ref="content" class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto max-w-3xl px-4 py-5 sm:px-6">
        <slot />
      </div>
    </div>
    <footer class="shrink-0 border-t border-line">
      <div class="mx-auto flex max-w-3xl flex-wrap items-center gap-2 px-4 py-2 sm:px-6">
        <slot name="actions" />
      </div>
    </footer>
  </div>
</template>
