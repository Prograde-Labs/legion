<script setup lang="ts">
import { computed, ref } from 'vue';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useToolAccess } from '../composables/useToolAccess.js';

type Version = { id: string; timestamp: string };

const props = defineProps<{
  conversationId: string;
  message: Version & { alternates?: Array<Version & { content: string }> };
}>();

const emit = defineEmits<{ switched: []; switching: [active: boolean] }>();

const { execute } = useLegionApi();
const toolAccess = useToolAccess();
const canSwitch = computed(() => toolAccess.can('switch_branch') === 'auto');

// History puts the active version in `message`. Keep the same order across switches.
const siblings = computed(() =>
  [props.message, ...(props.message.alternates ?? [])].sort(
    (a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id),
  ),
);
const index = computed(() =>
  siblings.value.findIndex((version) => version.id === props.message.id),
);

async function go(delta: number): Promise<void> {
  if (!canSwitch.value) return;
  const next = (index.value + delta + siblings.value.length) % siblings.value.length;
  if (next === index.value) return;
  await select(next);
}

async function jump(alternateId: string): Promise<void> {
  if (!canSwitch.value) return;
  const target = siblings.value.findIndex((s) => s.id === alternateId);
  if (target < 0) return;
  await select(target);
}

const switching = ref(false);

async function select(next: number): Promise<void> {
  if (switching.value) return;
  switching.value = true;
  emit('switching', true);
  try {
    await execute('switch_branch', {
      conversationId: props.conversationId,
      messageId: siblings.value[next]!.id,
    });
  } catch (error) {
    emit('switching', false);
    throw error;
  } finally {
    switching.value = false;
  }
  emit('switched');
}
</script>

<template>
  <div v-if="(message.alternates?.length ?? 0) > 0" class="flex flex-wrap items-center gap-1.5">
    <div v-if="canSwitch" data-test="fork-pager" class="flex items-center text-xs text-muted">
      <button
        type="button"
        data-test="fork-prev"
        aria-label="Previous version"
        class="px-0.5 hover:text-accent"
        @click="go(-1)"
      >
        ‹{{ ' ' }}
      </button>
      <span>{{ index + 1 }}/{{ siblings.length }}</span>
      <button
        type="button"
        data-test="fork-next"
        aria-label="Next version"
        class="px-0.5 hover:text-accent"
        @click="go(1)"
      >
        {{ ' ' }}›
      </button>
    </div>
    <span v-if="!canSwitch" data-test="fork-pager" class="text-xs text-muted"
      >{{ index + 1 }}/{{ siblings.length }}</span
    >
    <button
      v-for="alt in message.alternates"
      :key="alt.id"
      type="button"
      data-test="branch-chip"
      class="max-w-40 truncate rounded-full border border-line bg-surface px-2 py-0.5 text-xs text-faint hover:bg-surface-raised"
      :class="{ 'pointer-events-none opacity-60': !canSwitch }"
      :title="alt.content"
      :aria-disabled="!canSwitch"
      :tabindex="canSwitch ? 0 : -1"
      @click="jump(alt.id)"
    >
      ⎇ {{ alt.content.slice(0, 24) }}
    </button>
  </div>
</template>
