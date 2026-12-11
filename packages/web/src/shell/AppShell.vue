<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useAuth } from '../composables/useAuth.js';
import { useApprovals } from '../composables/useApprovals.js';
import { useToolStream } from '../composables/useToolStream.js';
import { useWebSocket } from '../composables/useWebSocket.js';
import { useEnvironment } from '../composables/useEnvironment.js';
import type { StreamChunk } from '@legion-collective/types';
import NavBadge from './NavBadge.vue';
import AccountSlideOver from './AccountSlideOver.vue';

const router = useRouter();
const { logout } = useLegionApi();
const { isAuthenticated, participantId, getToken } = useAuth();
const toolAccess = useToolAccess();
const filesVisible = computed(
  () => toolAccess.can('file_list') === 'auto' && toolAccess.can('file_read') === 'auto',
);
const workspacesVisible = computed(() => toolAccess.can('list_workspaces') === 'auto');
const refreshFilesNav = (force = false) => {
  // FilesView verifies access on focus; avoid a duplicate list_tools call there.
  if (!force && router.currentRoute.value.path === '/files') return;
  if (getToken()) void toolAccess.refresh().catch(() => {});
};
const refreshOnFocus = () => refreshFilesNav();
watch(
  getToken,
  () => {
    toolAccess.reset();
    refreshFilesNav(true);
  },
  { immediate: true },
);
onMounted(() => window.addEventListener('focus', refreshOnFocus));
onUnmounted(() => window.removeEventListener('focus', refreshOnFocus));
const { environment, load: loadEnvironment } = useEnvironment();
const approvals = useApprovals();
const { pendingCount, oldest } = approvals;
const accountOpen = ref(false);
const menuOpen = ref(false);
const menuRoot = ref<HTMLElement | null>(null);

/** Dismiss the avatar menu when the click lands outside its container. */
function closeMenuOnOutsideClick(event: MouseEvent): void {
  if (!menuOpen.value) return;
  const target = event.target as Node | null;
  if (target && menuRoot.value?.contains(target)) return;
  menuOpen.value = false;
}

function closeMenuOnEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape') menuOpen.value = false;
}

onMounted(() => {
  document.addEventListener('click', closeMenuOnOutsideClick);
  document.addEventListener('keydown', closeMenuOnEscape);
});

onUnmounted(() => {
  document.removeEventListener('click', closeMenuOnOutsideClick);
  document.removeEventListener('keydown', closeMenuOnEscape);
});

const ws = useWebSocket();
type ActivityChunk = Extract<StreamChunk, { data: unknown }>;
// App-level activity subscription: WebConnector does not forward eventBus
// events, so approvals must arrive through watch_activity. The shell outlives
// route changes, so this stream is not cancelled on unmount.
const activity = useToolStream<ActivityChunk>('watch_activity', () => ({}), {
  cancelOnUnmount: false,
  onChunk: (chunk) => {
    if (chunk.type === 'approval:requested' || chunk.type === 'approval:resolved') {
      approvals.ingest(chunk.type, (chunk.data ?? {}) as Record<string, unknown>);
    }
  },
});

// Approvers who lack watch_activity get a 403 from the stream POST and therefore
// no live approval events. Fall back to a low-frequency authoritative refresh so
// the badge still appears without a page reload.
const APPROVALS_FALLBACK_MS = 30_000;
let approvalsFallbackTimer: ReturnType<typeof setInterval> | null = null;

function startApprovalsFallback(): void {
  if (approvalsFallbackTimer !== null) return;
  void approvals.refresh().catch(() => {});
  approvalsFallbackTimer = setInterval(() => {
    void approvals.refresh().catch(() => {});
  }, APPROVALS_FALLBACK_MS);
}

function stopApprovalsFallback(): void {
  if (approvalsFallbackTimer === null) return;
  clearInterval(approvalsFallbackTimer);
  approvalsFallbackTimer = null;
}

watch(activity.error, (err) => {
  // The live stream recovered (error reset to null on restart): stop the
  // low-frequency polling so approvals are not fetched twice.
  if (err && isAuthenticated.value) startApprovalsFallback();
  else stopApprovalsFallback();
});

onUnmounted(stopApprovalsFallback);

// Refresh when a session appears (the shell is mounted before login too).
watch(
  isAuthenticated,
  (authed) => {
    if (authed) {
      void approvals.refresh().catch(() => {});
      void loadEnvironment();
    } else {
      stopApprovalsFallback();
      environment.value = null;
    }
  },
  { immediate: true },
);

watch(
  () => ws.getConnectionId(),
  (id, previous) => {
    if (!id) return;
    void activity.start().catch(() => undefined);
    // Skip the initial mount (previous === undefined): the auth watch above
    // already refreshes. Every later transition (including null → id) resyncs.
    if (previous !== undefined) void approvals.refresh().catch(() => {});
  },
  { immediate: true },
);

function badgeClick() {
  if (oldest.value) void router.push(`/chat/${oldest.value.conversationId}`);
}

function onLogout(): void {
  logout();
  void router.push('/login');
}
</script>
<template>
  <div class="flex h-screen flex-col bg-bg text-ink supports-[height:100dvh]:h-dvh">
    <!-- Login screen renders bare (review fix): no nav chrome, no account slideover trigger. -->
    <nav v-if="isAuthenticated" class="flex items-center gap-1 border-b border-line px-3 py-2">
      <RouterLink to="/chat" class="px-3 py-1.5 rounded-md text-sm hover:bg-surface">
        <span aria-hidden="true">💬</span><span class="ml-1.5 max-md:hidden">Chat</span>
      </RouterLink>
      <RouterLink to="/participants" class="px-3 py-1.5 rounded-md text-sm hover:bg-surface">
        <span aria-hidden="true">👥</span><span class="ml-1.5 max-md:hidden">Participants</span>
      </RouterLink>
      <RouterLink to="/processes" class="px-3 py-1.5 rounded-md text-sm hover:bg-surface">
        <span aria-hidden="true">🗂</span><span class="ml-1.5 max-md:hidden">Processes</span>
      </RouterLink>
      <RouterLink
        v-if="filesVisible"
        to="/files"
        class="px-3 py-1.5 rounded-md text-sm hover:bg-surface"
      >
        <span aria-hidden="true" class="max-sm:hidden">📁</span
        ><span class="sm:ml-1.5">Workspace</span>
      </RouterLink>
      <RouterLink
        v-if="workspacesVisible"
        to="/workspaces"
        class="px-3 py-1.5 rounded-md text-sm hover:bg-surface"
      >
        <span aria-hidden="true" class="max-sm:hidden">🧰</span
        ><span class="sm:ml-1.5">Workspaces</span>
      </RouterLink>
      <RouterLink to="/config" class="px-3 py-1.5 rounded-md text-sm hover:bg-surface">
        <span aria-hidden="true">⚙️</span><span class="ml-1.5 max-md:hidden">Config</span>
      </RouterLink>
      <NavBadge
        :count="pendingCount"
        :target-conversation-id="oldest?.conversationId ?? null"
        @activate="badgeClick"
      />
      <span
        v-if="environment"
        data-test="env-badge"
        class="ml-2 rounded-md border border-line px-2 py-1 text-xs text-ink"
      >
        env: {{ environment }}
      </span>
      <div ref="menuRoot" class="ml-auto relative">
        <button
          type="button"
          data-test="avatar"
          class="rounded-full size-8 bg-accent-soft text-accent"
          @click="menuOpen = !menuOpen"
        >
          {{ (participantId ?? '?').slice(0, 1).toUpperCase() }}
        </button>
        <div
          v-if="menuOpen"
          class="absolute right-0 mt-1 rounded-md border border-line bg-surface-raised py-1 text-sm"
        >
          <button
            type="button"
            class="block w-full px-3 py-1.5 text-left hover:bg-surface"
            @click="
              accountOpen = true;
              menuOpen = false;
            "
          >
            Account…
          </button>
          <button
            type="button"
            class="block w-full px-3 py-1.5 text-left hover:bg-surface"
            @click="onLogout"
          >
            Logout
          </button>
        </div>
      </div>
    </nav>
    <main class="min-h-0 flex-1">
      <RouterView v-slot="{ Component }">
        <KeepAlive :key="participantId ?? ''" :include="isAuthenticated ? 'ChatView' : []">
          <component :is="Component" />
        </KeepAlive>
      </RouterView>
    </main>
    <AccountSlideOver v-if="isAuthenticated" v-model:open="accountOpen" />
  </div>
</template>
<style scoped>
/* Active nav tab state (spec §3.1). Tokens only — no raw hex. */
.router-link-active {
  background-color: var(--color-surface);
  color: var(--color-accent);
}
</style>
