<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import ProcessList from '../components/processes/ProcessList.vue';
import ProcessStartForm from '../components/processes/ProcessStartForm.vue';
import ProcessDetail from '../components/processes/ProcessDetail.vue';
import { useProcesses } from '../composables/useProcesses.js';

const props = withDefaults(
  defineProps<{
    workspaceId?: string;
    workspaceName?: string;
    ttyAvailable?: boolean;
    canList?: boolean;
  }>(),
  { canList: true, ttyAvailable: true },
);
const route = useRoute();
const router = useRouter();
const { processes, loading, error, refresh } = useProcesses(
  props.workspaceId,
  () => props.canList !== false,
);

const activeId = computed(() =>
  typeof route.query.process === 'string' ? route.query.process : null,
);
const showStart = computed(() => !activeId.value && route.query.new === '1');
const showDetail = computed(() => Boolean(activeId.value || showStart.value));
const directory = ref<HTMLElement | null>(null);
const detail = ref<HTMLElement | null>(null);
let opener: HTMLElement | null = null;

watch(showDetail, async (opened) => {
  if (window.matchMedia('(min-width: 768px)').matches) return;
  const focused = document.activeElement;
  if (opened && focused instanceof HTMLElement && directory.value?.contains(focused)) {
    opener = focused;
  }
  await nextTick();
  if (opened) detail.value?.querySelector<HTMLElement>('[data-test="processes-back"]')?.focus();
  else if (opener?.isConnected) opener.focus();
  else directory.value?.querySelector<HTMLElement>('input[type="search"]')?.focus();
});

async function onStarted(id: string): Promise<void> {
  if (!showStart.value) return;
  await router.replace({ query: { ...listQuery(), process: id } });
  void refresh();
}

async function onDeleted(): Promise<void> {
  opener = null;
  await router.replace({ query: listQuery() });
  void refresh();
}

function listQuery() {
  return { tab: 'processes', workspace: props.workspaceId };
}
</script>

<template>
  <div class="flex h-full min-h-0">
    <aside
      ref="directory"
      class="min-h-0 w-full shrink-0 md:block md:w-72 md:border-r md:border-line lg:w-80"
      :class="showDetail ? 'hidden' : 'block'"
    >
      <ProcessList
        :processes="processes"
        :active-id="activeId"
        :loading="loading"
        :error="error"
        :workspace-id="workspaceId"
        :can-list="canList !== false"
        @refresh="refresh"
      />
    </aside>
    <section
      ref="detail"
      class="min-h-0 min-w-0 flex-1 flex-col md:flex"
      :class="showDetail ? 'flex' : 'hidden'"
    >
      <RouterLink
        v-if="showDetail"
        :to="{ query: listQuery() }"
        data-test="processes-back"
        class="shrink-0 border-b border-line px-4 py-2 text-sm text-accent md:hidden"
      >
        ← Process list
      </RouterLink>
      <div v-if="activeId" class="min-h-0 flex-1">
        <ProcessDetail
          :key="activeId"
          :process-id="activeId"
          :workspace-id="workspaceId"
          @deleted="onDeleted"
        />
      </div>
      <ProcessStartForm
        v-else-if="showStart"
        :workspace-id="workspaceId"
        :workspace-name="workspaceName"
        :tty-available="ttyAvailable"
        @started="onStarted"
      />
      <div v-else class="grid flex-1 place-content-center px-6 text-center text-sm text-muted">
        Select a process to see its output.
      </div>
    </section>
  </div>
</template>
