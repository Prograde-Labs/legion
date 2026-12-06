<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { friendlyToolError } from '../composables/friendlyToolError.js';

interface McpServer {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
}

const { execute } = useLegionApi();
const toolAccess = useToolAccess();
// save_mcp_sources is the write this editor exists for: without it the cards
// render read-only and every mutating affordance (add/remove/save) is hidden.
const canEdit = computed(() => toolAccess.can('save_mcp_sources') === 'auto');

const servers = ref<McpServer[]>([]);
const loading = ref(true);
const loadError = ref<string | null>(null);
const error = ref<string | null>(null);
const savedCount = ref<number | null>(null);
const busy = ref(false);

async function load(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    servers.value = await execute<McpServer[]>('list_mcp_sources', {});
  } catch (err) {
    loadError.value = friendlyToolError(err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => void load());

function addServer(): void {
  servers.value = [...servers.value, { name: '' }];
}

function transport(card: McpServer): 'stdio' | 'http' {
  return card.url !== undefined ? 'http' : 'stdio';
}

function setTransport(card: McpServer, mode: 'stdio' | 'http'): void {
  if (mode === 'http') {
    card.url = card.url ?? '';
    delete card.command;
    delete card.args;
  } else {
    card.command = card.command ?? '';
    delete card.url;
  }
}

function parseArgs(card: McpServer, raw: string): void {
  card.args = raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function argsText(card: McpServer): string {
  return (card.args ?? []).join('\n');
}

function validate(list: McpServer[]): string | null {
  const seen = new Set<string>();
  for (const [index, server] of list.entries()) {
    if (typeof server.name !== 'string' || server.name.trim().length === 0) {
      return `servers[${index}].name must be a non-empty string`;
    }
    if (seen.has(server.name)) return `duplicate MCP server name: ${server.name}`;
    seen.add(server.name);
    if (server.command !== undefined && server.url !== undefined) {
      return `servers[${index}] (${server.name}): command and url are mutually exclusive`;
    }
    if (server.command === undefined && server.url === undefined) {
      return `servers[${index}] (${server.name}): needs either command (stdio) or url (HTTP)`;
    }
  }
  return null;
}

async function save(): Promise<void> {
  busy.value = true;
  error.value = null;
  savedCount.value = null;
  const problem = validate(servers.value);
  if (problem) {
    error.value = problem;
    busy.value = false;
    return;
  }
  if (servers.value.some((server) => server.command !== undefined)) {
    if (!window.confirm('Save MCP servers that run shell commands?')) {
      busy.value = false;
      return;
    }
  }
  try {
    const result = await execute<{ saved: number }>('save_mcp_sources', {
      servers: servers.value,
    });
    savedCount.value = result.saved;
    await load();
  } catch (err) {
    error.value = friendlyToolError(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p class="max-w-xl text-sm text-muted">
        Connect external tools to this workspace over HTTP or by running a local command.
      </p>
      <button
        v-if="canEdit && !loadError && !loading"
        type="button"
        data-test="add-server"
        :disabled="busy"
        class="rounded border border-line bg-surface px-3 py-2 text-xs font-medium text-accent disabled:opacity-50"
        @click="addServer"
      >
        + Add server
      </button>
    </div>
    <p v-if="loading && !busy" role="status" class="text-sm text-muted">Loading MCP sources…</p>
    <p v-else-if="loadError" role="alert" class="text-sm text-danger">
      Could not load MCP sources: {{ loadError }}
      <button type="button" class="ml-2 font-semibold underline" @click="load">Retry</button>
    </p>
    <template v-else>
      <p v-if="!canEdit" class="text-sm text-muted">
        You can view MCP sources. You do not have permission to edit them.
      </p>
      <p
        v-if="!servers.length"
        class="rounded-lg border border-dashed border-line p-5 text-sm text-muted"
      >
        No MCP sources configured.
      </p>
      <fieldset
        v-for="(card, index) in servers"
        :key="index"
        :disabled="!canEdit || busy"
        data-test="mcp-card"
        class="min-w-0 space-y-3 rounded-lg border border-line bg-surface p-3 sm:p-4"
      >
        <legend class="max-w-full break-all px-1 text-sm font-semibold text-ink">
          {{ card.name || `New source ${index + 1}` }}
        </legend>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="rounded border border-line bg-surface-raised px-2 py-0.5 text-xs text-muted">
            {{ transport(card) === 'http' ? 'HTTP' : 'Local command' }}
          </span>
          <button
            v-if="canEdit"
            type="button"
            data-test="mcp-remove"
            :aria-label="`Remove ${card.name || `source ${index + 1}`}`"
            class="text-xs text-danger hover:underline disabled:opacity-50"
            @click="servers.splice(index, 1)"
          >
            Remove
          </button>
        </div>
        <div class="grid gap-3 sm:grid-cols-2">
          <label class="min-w-0 space-y-1 text-xs font-medium text-ink">
            <span>Source name</span>
            <input
              v-model="card.name"
              name="name"
              class="block w-full rounded border border-line bg-bg px-3 py-2 text-sm text-ink"
            />
          </label>
          <label class="min-w-0 space-y-1 text-xs font-medium text-ink">
            <span>Connection type</span>
            <select
              :value="transport(card)"
              name="transport"
              class="block w-full rounded border border-line bg-bg px-3 py-2 text-sm text-ink"
              @change="
                setTransport(
                  card,
                  ($event.target as HTMLSelectElement).value === 'http' ? 'http' : 'stdio',
                )
              "
            >
              <option value="stdio">Local command (stdio)</option>
              <option value="http">HTTP endpoint</option>
            </select>
          </label>
        </div>
        <div class="space-y-3 border-t border-line pt-3">
          <label
            v-if="transport(card) === 'http'"
            class="block space-y-1 text-xs font-medium text-ink"
          >
            <span>Endpoint URL</span>
            <input
              v-model="card.url"
              name="url"
              type="url"
              class="block w-full rounded border border-line bg-bg px-3 py-2 font-mono text-sm text-ink"
            />
          </label>
          <template v-else>
            <label class="block space-y-1 text-xs font-medium text-ink">
              <span>Command</span>
              <input
                v-model="card.command"
                name="command"
                class="block w-full rounded border border-line bg-bg px-3 py-2 font-mono text-sm text-ink"
              />
            </label>
            <label class="block space-y-1 text-xs font-medium text-ink">
              <span>Arguments (one per line)</span>
              <textarea
                :value="argsText(card)"
                name="args"
                rows="2"
                class="block w-full rounded border border-line bg-bg px-3 py-2 font-mono text-sm text-ink"
                @change="parseArgs(card, ($event.target as HTMLTextAreaElement).value)"
              />
            </label>
          </template>
        </div>
      </fieldset>
    </template>
    <p
      v-if="!loading && !loadError"
      data-test="config-local-shadow-warning"
      class="text-xs text-muted"
    >
      An <code>mcpServers</code> override in <code>config.local.json</code> shadows these settings
      when Legion starts.
    </p>
    <div
      v-if="canEdit && (!loading || busy)"
      data-test="mcp-actions"
      class="sticky bottom-0 flex flex-wrap items-center justify-between gap-2 border-t border-line bg-bg py-3"
    >
      <div class="min-w-0 break-words text-xs">
        <p v-if="error" data-test="mcp-error" role="alert" class="text-danger">{{ error }}</p>
        <p v-else-if="savedCount !== null" data-test="mcp-saved" role="status" class="text-success">
          Saved {{ savedCount }} {{ savedCount === 1 ? 'source' : 'sources' }}. Restart Legion to
          apply these changes.
        </p>
        <p v-else-if="!loadError" class="text-muted">Changes take effect after Legion restarts.</p>
      </div>
      <button
        v-if="!loadError"
        type="button"
        data-test="mcp-save"
        :disabled="busy"
        class="ml-auto rounded bg-accent px-3 py-2 text-xs font-semibold text-on-accent disabled:opacity-50"
        @click="save"
      >
        {{ busy ? 'Saving…' : 'Save MCP sources' }}
      </button>
    </div>
  </div>
</template>
