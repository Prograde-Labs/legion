<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { ProviderConfig, ProviderUsageSummary, RoutingConfig } from '@legion-collective/types';
import ProviderSlideOver from '../components/config/ProviderSlideOver.vue';
import RoutingEditor from '../components/config/RoutingEditor.vue';
import McpSourcesEditor from './McpSourcesEditor.vue';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { friendlyToolError } from '../composables/friendlyToolError.js';

const { execute } = useLegionApi();
const toolAccess = useToolAccess();
const canSaveProvider = computed(() => toolAccess.can('save_provider') === 'auto');
const canDeleteProvider = computed(() => toolAccess.can('delete_provider') === 'auto');

const sections = [
  { id: 'providers', label: 'Providers', description: 'Model connections and sign-in' },
  { id: 'routing', label: 'Model routing', description: 'Provider order for each model' },
  { id: 'mcp', label: 'MCP sources', description: 'External tools for this workspace' },
] as const;
const activeSection = ref<(typeof sections)[number]['id']>('providers');

const providers = ref<ProviderConfig[]>([]);
const providerSearch = ref('');
const visibleProviders = computed(() => {
  const query = providerSearch.value.trim().toLowerCase();
  return providers.value.filter(
    (provider) =>
      provider.name.toLowerCase().includes(query) || provider.type.toLowerCase().includes(query),
  );
});
const loadingProviders = ref(true);
const providerLoadError = ref<string | null>(null);
const systemRouting = ref<RoutingConfig>({});
const workspaceRouting = ref<RoutingConfig>({});
const providerSlide = ref(false);
const editingProvider = ref<ProviderConfig | null>(null);
const loadingRouting = ref(true);
const routingLoadError = ref<string | null>(null);
const deleteError = ref<string | null>(null);

interface CodexStatus {
  signedIn: boolean;
  email?: string;
  plan?: string;
}

const codexStatus = ref<Record<string, CodexStatus>>({});
const codexUsage = ref<Record<string, ProviderUsageSummary | null>>({});
const hasCodex = computed(() => providers.value.some((p) => p.type === 'codex'));
let loadGeneration = 0;

async function loadCodexInfo(list: ProviderConfig[], generation: number) {
  const status: Record<string, CodexStatus> = {};
  const usage: Record<string, ProviderUsageSummary | null> = {};

  await Promise.all(
    list
      .filter((p) => p.type === 'codex')
      .map(async (p) => {
        try {
          status[p.name] = await execute<CodexStatus>('openai_auth_status', {
            providerName: p.name,
          });
        } catch {
          status[p.name] = { signedIn: false };
        }
        if (status[p.name]?.signedIn) {
          try {
            usage[p.name] = await execute<ProviderUsageSummary>('openai_usage', {
              providerName: p.name,
            });
          } catch {
            usage[p.name] = null;
          }
        }
      }),
  );

  if (generation !== loadGeneration) return;
  codexStatus.value = status;
  codexUsage.value = usage;
}

async function loadRouting() {
  loadingRouting.value = true;
  routingLoadError.value = null;
  try {
    const routing = await execute<{ system: RoutingConfig; workspace: RoutingConfig }>(
      'get_routing',
      {},
    );
    systemRouting.value = routing.system ?? {};
    workspaceRouting.value = routing.workspace ?? {};
  } catch (err) {
    routingLoadError.value = friendlyToolError(err);
  } finally {
    loadingRouting.value = false;
  }
}

async function loadProviders() {
  const generation = ++loadGeneration;
  loadingProviders.value = true;
  providerLoadError.value = null;
  try {
    const list = await execute<ProviderConfig[]>('list_providers', {});
    if (generation !== loadGeneration) return;
    providers.value = list;
    void loadCodexInfo(list, generation);
  } catch (err) {
    if (generation === loadGeneration) providerLoadError.value = friendlyToolError(err);
  } finally {
    if (generation === loadGeneration) loadingProviders.value = false;
  }
}

onMounted(() => {
  void loadProviders();
  void loadRouting();
});

function shortLabel(label: string): string {
  if (label === '5-hour') return '5h';
  if (label === 'Weekly') return '7d';
  return label;
}

function usageSummary(name: string): string {
  if (!codexStatus.value[name]?.signedIn) return 'Sign in';
  const usage = codexUsage.value[name];
  if (!usage) return 'Unavailable';
  const parts = usage.windows.map(
    (w) => `${shortLabel(w.label)} ${w.remainingPercent === null ? '—' : `${w.remainingPercent}%`}`,
  );
  return parts.length > 0 ? parts.join(' · ') : '—';
}

function openProvider(p: ProviderConfig | null) {
  editingProvider.value = p;
  providerSlide.value = true;
}

const typeBadge: Record<string, string> = {
  'openai-compatible': 'bg-success/10 text-success border-success/20',
  'openai-responses': 'bg-success/10 text-success border-success/20',
  anthropic: 'bg-warning/10 text-warning border-warning/20',
  copilot: 'bg-accent-soft text-accent border-accent/20',
  codex: 'bg-accent-soft text-accent-strong border-accent/20',
};

async function deleteProvider(name: string) {
  deleteError.value = null;
  if (!window.confirm(`Delete provider “${name}”?`)) return;
  try {
    await execute('delete_provider', { name });
    await loadProviders();
  } catch (err) {
    deleteError.value = friendlyToolError(err);
  }
}
</script>

<template>
  <div class="flex h-full min-w-0 flex-col bg-bg md:flex-row">
    <div
      class="shrink-0 border-b border-line md:w-72 md:overflow-y-auto md:border-r md:border-b-0 lg:w-80"
    >
      <h1 class="px-4 pt-4 pb-2 text-base font-semibold text-ink">Configuration</h1>
      <nav
        aria-label="Configuration sections"
        class="grid grid-cols-3 md:grid-cols-1 md:divide-y md:divide-line md:border-t md:border-line"
      >
        <button
          v-for="section in sections"
          :key="section.id"
          type="button"
          :aria-controls="`config-${section.id}`"
          :aria-current="activeSection === section.id ? 'true' : undefined"
          class="border-b-2 px-2 py-2 text-center text-sm font-medium text-ink hover:bg-surface-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent md:border-b-0 md:border-l-2 md:px-4 md:py-3 md:text-left"
          :class="
            activeSection === section.id ? 'border-accent bg-surface-raised' : 'border-transparent'
          "
          @click="activeSection = section.id"
        >
          {{ section.label }}
          <span class="hidden text-xs font-normal text-muted md:block">
            {{ section.description }}
          </span>
        </button>
      </nav>
    </div>

    <div class="min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div class="mx-auto max-w-6xl space-y-4 p-4 md:p-6">
        <!-- Providers section -->
        <section
          :hidden="activeSection !== 'providers'"
          id="config-providers"
          aria-labelledby="config-providers-title"
        >
          <h2 id="config-providers-title" class="mb-1 text-lg font-semibold text-ink">Providers</h2>
          <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
            <p class="text-xs text-muted max-w-lg leading-relaxed">
              System-level LLM providers. Stored in
              <code class="font-mono text-ink">~/.config/legion/providers/</code> and shared across
              all workspaces.
            </p>
            <div class="flex flex-wrap items-center gap-3">
              <a
                v-if="hasCodex"
                href="https://chatgpt.com/settings/usage"
                target="_blank"
                rel="noreferrer"
                class="text-[10px] text-accent"
                >Manage usage</a
              >
              <button
                v-if="canSaveProvider"
                data-test="add-provider"
                @click="openProvider(null)"
                class="rounded bg-accent px-3 py-2 text-xs font-semibold text-on-accent"
              >
                + Add provider
              </button>
            </div>
          </div>
          <p
            v-if="providerLoadError"
            role="alert"
            class="mb-3 rounded border border-danger/20 bg-danger/10 p-3 text-xs text-danger"
          >
            Could not load providers: {{ providerLoadError }}
            <button type="button" class="ml-2 font-semibold underline" @click="loadProviders">
              Retry
            </button>
          </p>
          <div
            v-if="deleteError"
            data-test="delete-error"
            role="alert"
            class="mb-3 text-xs text-danger bg-danger/10 border border-danger/20 rounded p-3"
          >
            {{ deleteError }}
          </div>
          <div v-if="providers.length" class="mb-3 flex flex-wrap items-center gap-2">
            <input
              v-model="providerSearch"
              type="search"
              aria-label="Search providers"
              placeholder="Search by name or type…"
              class="w-full max-w-sm rounded-md border border-line bg-surface px-3 py-2 text-sm text-ink focus-visible:outline-accent"
            />
            <span class="text-xs text-muted" role="status">
              {{ visibleProviders.length }} of {{ providers.length }} providers
            </span>
          </div>
          <div
            v-if="visibleProviders.length"
            class="divide-y divide-line rounded-lg border border-line bg-surface"
          >
            <article
              v-for="p in visibleProviders"
              :key="p.name"
              data-test="provider-row"
              class="space-y-2 px-3 py-3 sm:px-4"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <h3 class="break-all text-sm font-semibold text-ink">{{ p.name }}</h3>
                  <span
                    :class="[
                      'rounded border px-1.5 py-0.5 text-xs',
                      typeBadge[p.type] ?? 'bg-surface-raised text-muted border-line',
                    ]"
                  >
                    {{ p.type }}
                  </span>
                </div>
                <div v-if="canSaveProvider || canDeleteProvider" class="flex gap-3 text-xs">
                  <button
                    v-if="canSaveProvider"
                    @click="openProvider(p)"
                    class="py-1 text-accent hover:underline"
                  >
                    Edit
                  </button>
                  <button
                    v-if="canDeleteProvider"
                    data-test="provider-delete"
                    @click="deleteProvider(p.name)"
                    class="py-1 text-danger hover:underline"
                  >
                    Delete
                  </button>
                </div>
              </div>
              <p
                v-if="p.type === 'codex' && codexStatus[p.name]?.email"
                class="break-all text-xs text-muted"
              >
                {{ codexStatus[p.name]?.email }} · {{ codexStatus[p.name]?.plan ?? 'ChatGPT' }}
              </p>
              <dl class="flex flex-wrap gap-x-5 gap-y-2 text-xs text-muted">
                <div>
                  <dt class="inline font-medium text-ink">Priority:</dt>
                  <dd class="inline">{{ p.priority }}</dd>
                </div>
                <div>
                  <dt class="inline font-medium text-ink">Base URL:</dt>
                  <dd class="inline break-all">{{ p.baseUrl ?? '—' }}</dd>
                </div>
                <div>
                  <dt class="inline font-medium text-ink">API key:</dt>
                  <dd class="inline font-mono">
                    {{ p.apiKey ? '••••' + p.apiKey.slice(-4) : '—' }}
                  </dd>
                </div>
                <div>
                  <dt class="inline font-medium text-ink">Usage:</dt>
                  <dd class="inline" data-test="provider-usage">
                    {{ p.type === 'codex' ? usageSummary(p.name) : '—' }}
                  </dd>
                </div>
              </dl>
            </article>
          </div>
          <div
            v-else-if="loadingProviders || providers.length || !providerLoadError"
            class="rounded-lg border border-dashed border-line p-6 text-center text-sm text-muted"
            role="status"
          >
            <p v-if="loadingProviders">Loading providers…</p>
            <template v-else-if="providers.length">
              <p>No providers match your search.</p>
              <button
                type="button"
                data-test="clear-provider-search"
                class="mt-2 text-accent underline"
                @click="providerSearch = ''"
              >
                Clear search
              </button>
            </template>
            <p v-else-if="!providerLoadError">
              No providers configured. <span v-if="canSaveProvider">Add one to get started.</span>
            </p>
          </div>
        </section>

        <!-- Model routing section -->
        <section
          :hidden="activeSection !== 'routing'"
          id="config-routing"
          aria-labelledby="config-routing-title"
        >
          <h2 id="config-routing-title" class="mb-3 text-lg font-semibold text-ink">
            Model routing
          </h2>
          <p class="mb-4 text-sm text-muted">Set which providers Legion tries first for a model.</p>
          <p v-if="providerLoadError" class="mb-3 text-sm text-danger" role="alert">
            Could not load providers: {{ providerLoadError }}
            <button type="button" class="ml-2 font-semibold underline" @click="loadProviders">
              Retry
            </button>
          </p>
          <p v-if="loadingRouting" class="mb-3 text-sm text-muted" role="status">
            Loading model routing…
          </p>
          <p v-else-if="routingLoadError" class="mb-3 text-sm text-danger" role="alert">
            Could not load model routing: {{ routingLoadError }}
            <button type="button" class="ml-2 font-semibold underline" @click="loadRouting">
              Retry
            </button>
          </p>
          <div :hidden="loadingRouting || Boolean(routingLoadError)" class="space-y-4">
            <section
              class="min-w-0 rounded-lg border border-line bg-surface p-3 sm:p-4"
              aria-label="System routing"
            >
              <h3 class="text-sm font-semibold text-ink">System routing</h3>
              <p class="mb-3 text-xs text-muted">
                Applies to all workspaces. Stored in
                <code class="font-mono text-ink">~/.config/legion/config.json</code>.
              </p>
              <RoutingEditor
                scope="system"
                :routing="systemRouting"
                :provider-names="providers.map((p) => p.name)"
              />
            </section>
            <section
              class="min-w-0 rounded-lg border border-line bg-surface p-3 sm:p-4"
              aria-label="Workspace routing"
            >
              <h3 class="text-sm font-semibold text-ink">Workspace routing</h3>
              <p class="mb-3 text-xs text-muted">
                Applies only to this workspace. Stored in
                <code class="font-mono text-ink">.legion/config.local.json</code>.
              </p>
              <RoutingEditor
                scope="workspace"
                :routing="workspaceRouting"
                :provider-names="providers.map((p) => p.name)"
              />
            </section>
          </div>
        </section>

        <!-- MCP sources editor (spec §6.3 part 2; Task 19) -->
        <section
          :hidden="activeSection !== 'mcp'"
          id="config-mcp"
          aria-labelledby="config-mcp-title"
        >
          <h2 id="config-mcp-title" class="mb-3 text-lg font-semibold text-ink">MCP sources</h2>
          <McpSourcesEditor />
        </section>
      </div>
    </div>
  </div>

  <ProviderSlideOver
    :open="providerSlide"
    :provider="editingProvider"
    @close="providerSlide = false"
    @saved="loadProviders"
  />
</template>
