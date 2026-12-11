<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useLegionApi } from '../composables/useLegionApi.js';

type Instance = { id: string; state: string; provider?: string };
type Definition = { id: string; name: string; lifecycle: string };
type Entry = { definition: Definition; instances: Instance[] };
type Listing = { workspaces: Entry[]; default: unknown; defaultError?: string };

const { execute } = useLegionApi();
const entries = ref<Entry[]>([]);
const defaultWorkspace = ref<unknown>(null);
const defaultError = ref('');
const error = ref('');
const busy = ref(false);
const definitionJson = ref('');

async function load(): Promise<void> {
  error.value = '';
  try {
    const data = await execute<Listing>('list_workspaces');
    entries.value = data.workspaces ?? [];
    defaultWorkspace.value = data.default ?? null;
    defaultError.value = data.defaultError ?? '';
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not load workspaces.';
  }
}

async function run(tool: string, args: Record<string, unknown>): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await execute(tool, args);
    await load();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

function createInstance(definitionId: string): Promise<void> {
  return run('create_workspace_instance', { definitionId });
}

function createDefinition(): Promise<void> {
  let definition: unknown;
  try {
    definition = JSON.parse(definitionJson.value);
  } catch {
    error.value = 'Definition JSON is invalid.';
    return Promise.resolve();
  }
  return run('create_workspace_definition', { definition });
}

onMounted(load);
</script>

<template>
  <section class="p-4">
    <h1 class="text-lg font-semibold">Workspaces</h1>
    <p v-if="error" class="text-sm text-red-600" data-test="error">{{ error }}</p>
    <p v-if="defaultError" class="text-sm text-amber-600" data-test="default-error">
      Default workspace: {{ defaultError }}
    </p>

    <div v-for="entry in entries" :key="entry.definition.id" class="mt-4 border-t border-line pt-3">
      <h2 class="font-medium" data-test="definition-name">{{ entry.definition.name }}</h2>
      <p class="text-xs text-muted">{{ entry.definition.id }} · {{ entry.definition.lifecycle }}</p>
      <ul class="mt-2 space-y-1">
        <li v-for="instance in entry.instances" :key="instance.id" class="flex items-center gap-2">
          <span data-test="instance-id">{{ instance.id }}</span>
          <span class="text-xs text-muted">{{ instance.state }}</span>
          <button
            class="rounded border border-line px-2 py-0.5 text-xs"
            :disabled="busy"
            @click="run('start_workspace_instance', { id: instance.id })"
          >
            Start
          </button>
          <button
            class="rounded border border-line px-2 py-0.5 text-xs"
            :disabled="busy"
            @click="run('stop_workspace_instance', { id: instance.id })"
          >
            Stop
          </button>
          <button
            class="rounded border border-line px-2 py-0.5 text-xs"
            :disabled="busy"
            @click="run('destroy_workspace_instance', { id: instance.id })"
          >
            Destroy
          </button>
        </li>
      </ul>
      <button
        class="mt-2 rounded border border-line px-2 py-0.5 text-xs"
        :data-test="`create-instance-${entry.definition.id}`"
        :disabled="busy"
        @click="createInstance(entry.definition.id)"
      >
        New instance
      </button>
    </div>

    <div class="mt-6 border-t border-line pt-3">
      <h2 class="font-medium">Create definition</h2>
      <textarea
        v-model="definitionJson"
        data-test="definition-json"
        class="mt-2 h-40 w-full rounded border border-line bg-surface p-2 font-mono text-xs"
        placeholder='{"id":"team","name":"Team","lifecycle":"persistent","spec":{"path":"team"},"providers":{"local":{}},"defaultProvider":"local"}'
      />
      <button
        class="mt-2 rounded border border-line px-2 py-0.5 text-xs"
        :disabled="busy"
        @click="createDefinition"
      >
        Save definition
      </button>
    </div>
  </section>
</template>
