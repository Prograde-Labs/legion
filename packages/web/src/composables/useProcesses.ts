import { onUnmounted, ref, watch } from 'vue';
import type { ProcessHandle } from '@legion-collective/types';
import { useLegionApi } from './useLegionApi.js';

const identityVersion = ref(0);

/** Invalidate pending requests and clear open lists when the user signs out. */
export function resetProcesses(): void {
  identityVersion.value++;
}

export function useProcesses(workspaceId?: string, enabled = () => true) {
  const { execute } = useLegionApi();
  const processes = ref<ProcessHandle[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  let latestRequest = 0;

  function clear() {
    latestRequest++;
    processes.value = [];
    loading.value = false;
    error.value = null;
  }

  async function refresh(): Promise<void> {
    if (!enabled()) return;
    const request = ++latestRequest;
    loading.value = true;
    try {
      const result = await execute<ProcessHandle[]>(
        'list_processes',
        { status: 'all', ...(workspaceId ? { workspace: workspaceId } : {}) },
        AbortSignal.timeout(15_000),
      );
      if (request !== latestRequest) return;
      processes.value = result;
      error.value = null;
    } catch (e) {
      if (request !== latestRequest) return;
      error.value = e instanceof Error ? e.message : String(e);
    } finally {
      if (request === latestRequest) loading.value = false;
    }
  }

  watch(identityVersion, clear, { flush: 'sync' });
  watch(
    enabled,
    (allowed) => {
      if (allowed) void refresh();
      else clear();
    },
    { immediate: true },
  );

  const poll = setInterval(() => {
    if (!loading.value && !document.hidden) void refresh();
  }, 5000);
  onUnmounted(() => {
    latestRequest++;
    clearInterval(poll);
  });

  return { processes, loading, error, refresh, reset: resetProcesses };
}
