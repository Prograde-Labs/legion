<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router';
import type { LocationQuery } from 'vue-router';
import type {
  ProcessHandle,
  WorkspaceDefaultDescription,
  WorkspaceDefinition,
  WorkspaceInstance,
  WorkspaceProviderDescription,
} from '@legion-collective/types';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import FilesView from './FilesView.vue';
import ProcessesView from './ProcessesView.vue';
import WorkspaceDefinitionForm from './WorkspaceDefinitionForm.vue';

type Entry = {
  definition: WorkspaceDefinition;
  instances: WorkspaceInstance[];
  canManage: boolean;
};
type Listing = {
  workspaces: Entry[];
  providers: WorkspaceProviderDescription[];
  default: WorkspaceDefaultDescription | null;
  defaultError?: string;
};
type Selection =
  | { kind: 'default' | 'new' }
  | { kind: 'definition'; definitionId: string }
  | { kind: 'instance'; instanceId: string };

const route = useRoute();
const router = useRouter();
const { execute } = useLegionApi();
const toolAccess = useToolAccess();
const listing = ref<Listing>();
function selectionFor(query: LocationQuery): Selection {
  if (typeof query.workspace === 'string') return { kind: 'instance', instanceId: query.workspace };
  if (typeof query.definition === 'string')
    return { kind: 'definition', definitionId: query.definition };
  return { kind: query.newDefinition === '1' ? 'new' : 'default' };
}
const selection = computed(() => selectionFor(route.query));
const error = ref('');
const processLinkError = ref('');
const loading = ref(false);
const busy = ref(false);
const files = ref<InstanceType<typeof FilesView>>();
const button = 'rounded-md border border-line px-3 py-1.5 text-sm hover:bg-bg disabled:opacity-50';
const navItem = 'w-full rounded-md px-2.5 py-2 text-left text-sm hover:bg-bg';
const can = (tool: string) => toolAccess.can(tool) === 'auto';
const canList = computed(() => can('list_workspaces'));
const canReadFiles = computed(() => can('file_list') && can('file_read'));
const canUseProcesses = computed(() =>
  ['list_processes', 'get_process', 'start_process'].some(can),
);
const providers = computed(() => listing.value?.providers ?? []);
const selectedEntry = computed(() => {
  const current = selection.value;
  if (current.kind === 'definition')
    return listing.value?.workspaces.find(
      ({ definition }) => definition.id === current.definitionId,
    );
  if (current.kind === 'instance')
    return listing.value?.workspaces.find(({ instances }) =>
      instances.some(({ id }) => id === current.instanceId),
    );
  return undefined;
});
const selectedInstance = computed(() => {
  const current = selection.value;
  return current.kind === 'instance'
    ? selectedEntry.value?.instances.find((instance) => instance.id === current.instanceId)
    : undefined;
});
const editing = computed(
  () =>
    selection.value.kind === 'definition' &&
    route.query.edit === '1' &&
    !!selectedEntry.value &&
    selectedEntry.value.definition.id !== 'collective' &&
    can('modify_workspace_definition'),
);
const instanceProvider = computed(() =>
  providers.value.find(({ name }) => name === selectedInstance.value?.provider),
);
const defaultInstance = computed(() =>
  listing.value?.workspaces
    .flatMap(({ instances }) => instances)
    .find(({ id }) => id === listing.value?.default?.instanceId),
);
const defaultProvider = computed(() =>
  providers.value.find(({ name }) => name === defaultInstance.value?.provider),
);
const workspaceId = computed(() =>
  selection.value.kind === 'instance' ? selection.value.instanceId : undefined,
);
const canShowFiles = computed(
  () =>
    selection.value.kind === 'default' ||
    (selectedInstance.value?.state === 'running' && instanceProvider.value?.capabilities.fs),
);
const canShowProcesses = computed(() => {
  if (selection.value.kind === 'default') {
    return (
      !listing.value?.defaultError &&
      (!defaultInstance.value ||
        (defaultInstance.value.state === 'running' &&
          !!defaultProvider.value?.capabilities.processes))
    );
  }
  if (selection.value.kind !== 'instance') return false;
  if (!selectedInstance.value) return !canList.value && !!workspaceId.value;
  return (
    selectedInstance.value.state === 'running' && !!instanceProvider.value?.capabilities.processes
  );
});
function tabFor(query: LocationQuery): 'files' | 'processes' {
  if (query.tab === 'processes' || query.tab === 'files') return query.tab;
  return !canReadFiles.value && canUseProcesses.value ? 'processes' : 'files';
}
const tab = computed(() => tabFor(route.query));
const showFiles = computed(() => tab.value === 'files' && canShowFiles.value);
const processWorkspaceName = computed(() =>
  workspaceId.value
    ? (selectedEntry.value?.definition.name ?? workspaceId.value)
    : (defaultInstance.value?.label ??
      listing.value?.workspaces.find(
        ({ definition }) => definition.id === listing.value?.default?.definitionId,
      )?.definition.name),
);
const legacyProcess = computed(() =>
  route.query.legacyProcess === '1' && typeof route.query.process === 'string'
    ? route.query.process
    : undefined,
);

watch(
  legacyProcess,
  async (id, _, onCleanup) => {
    processLinkError.value = '';
    if (!id) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    try {
      const handle = await execute<ProcessHandle>('get_process', { id });
      if (cancelled) return;
      const workspace =
        handle.workspaceArchived || handle.workspaceId?.startsWith('legacy:')
          ? undefined
          : handle.workspaceId;
      await router.replace({ query: { tab: 'processes', process: id, workspace } });
    } catch (err) {
      if (!cancelled)
        processLinkError.value = err instanceof Error ? err.message : 'Could not open the process.';
    }
  },
  { immediate: true },
);

onBeforeRouteUpdate((to, from) => {
  if (
    to.query.workspace !== from.query.workspace ||
    to.query.definition !== from.query.definition ||
    to.query.newDefinition !== from.query.newDefinition ||
    tabFor(to.query) !== tabFor(from.query)
  ) {
    if (files.value?.canLeave?.() === false) return false;
    error.value = '';
  }
  return true;
});

let loadVersion = 0;
async function load() {
  if (!canList.value) return;
  const version = ++loadVersion;
  loading.value = true;
  error.value = '';
  try {
    const data = await execute<Listing>('list_workspaces');
    if (version !== loadVersion) return;
    if (!busy.value && selectedInstance.value && files.value) {
      const current = selectedInstance.value;
      const next = data.workspaces
        .find(({ definition }) => definition.id === current.definitionId)
        ?.instances.find(({ id }) => id === current.id);
      const available =
        next?.state === 'running' &&
        data.providers.some(({ name, capabilities }) => name === next.provider && capabilities.fs);
      if (!available && !files.value.canLeave()) return;
    }
    listing.value = data;
  } catch (err) {
    if (version === loadVersion)
      error.value = err instanceof Error ? err.message : 'Could not load workspaces.';
  } finally {
    if (version === loadVersion) loading.value = false;
  }
}

watch(
  canList,
  (allowed) => {
    if (allowed) void load();
    else {
      ++loadVersion;
      listing.value = undefined;
      loading.value = false;
    }
  },
  { immediate: true },
);

function select(next: Selection) {
  if (busy.value) return;
  void router.push({ query: selectionQuery(next) });
}

function selectionQuery(next: Selection) {
  if (next.kind === 'definition') return { definition: next.definitionId };
  if (next.kind === 'new') return { newDefinition: '1' };
  if (next.kind === 'default') return { tab: tab.value };
  if (next.kind === 'instance') {
    const instance = listing.value?.workspaces
      .flatMap(({ instances }) => instances)
      .find(({ id }) => id === next.instanceId);
    const provider = providers.value.find(({ name }) => name === instance?.provider);
    const processes = canUseProcesses.value && provider?.capabilities.processes;
    return {
      workspace: next.instanceId,
      tab: processes && (tab.value === 'processes' || !canReadFiles.value) ? 'processes' : 'files',
    };
  }
  return {};
}

function focusRefresh() {
  if (!showFiles.value) void toolAccess.refresh().catch(() => {});
}
onMounted(() => window.addEventListener('focus', focusRefresh));
onUnmounted(() => {
  ++loadVersion;
  window.removeEventListener('focus', focusRefresh);
});

async function run<T>(tool: string, args: Record<string, unknown>, after?: (result: T) => unknown) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const result = await execute<T>(tool, args);
    await load();
    if (canList.value) await after?.(result);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

function canCreateInstance(entry: Entry) {
  const capabilities = providers.value.find(
    ({ name }) => name === entry.definition.defaultProvider,
  )?.capabilities;
  return (
    entry.canManage &&
    can('create_workspace_instance') &&
    (capabilities?.create || capabilities?.static) &&
    (entry.definition.lifecycle === 'ephemeral' || entry.instances.length === 0)
  );
}

function createInstance(entry: Entry) {
  const definitionId = entry.definition.id;
  return run<WorkspaceInstance>('create_workspace_instance', { definitionId }, ({ id }) => {
    return router.push({ query: selectionQuery({ kind: 'instance', instanceId: id }) });
  });
}

function lifecycle(action: 'start' | 'stop' | 'destroy', instance: WorkspaceInstance) {
  if (action !== 'start' && files.value?.canLeave?.() === false) return;
  if (
    action === 'destroy' &&
    !window.confirm(`Destroy instance "${instance.label ?? instance.id}"? Its files may be lost.`)
  )
    return;
  return run(`${action}_workspace_instance`, { id: instance.id }, () => {
    if (action === 'destroy')
      return router.replace({
        query: selectionQuery({ kind: 'definition', definitionId: instance.definitionId }),
      });
    return undefined;
  });
}

function saveDefinition(definition: WorkspaceDefinition) {
  if (editing.value && selectedEntry.value) {
    const id = selectedEntry.value.definition.id;
    const patch = {
      ...definition,
      access: definition.access ?? null,
      manage: definition.manage ?? null,
    };
    return run('modify_workspace_definition', { id, patch }, () =>
      router.replace({ query: { definition: id } }),
    );
  }
  return run('create_workspace_definition', { definition }, () => {
    const next = listing.value?.workspaces.some((entry) => entry.definition.id === definition.id)
      ? { definition: definition.id }
      : {};
    return router.replace({ query: next });
  });
}

function deleteDefinition(definition: WorkspaceDefinition) {
  if (!window.confirm(`Delete definition "${definition.name}" and remove its instances?`)) return;
  return run('delete_workspace_definition', { id: definition.id }, () =>
    router.replace({ query: {} }),
  );
}
</script>

<template>
  <section class="flex h-full min-h-0 flex-col">
    <header
      class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3"
    >
      <h1 class="text-lg font-semibold">Workspaces</h1>
      <div v-if="canList" class="flex flex-wrap items-center gap-2">
        <button :class="button" :disabled="busy || loading" @click="load">
          Refresh workspaces
        </button>
        <button
          v-if="can('create_workspace_definition') && providers.length"
          :class="button"
          :disabled="busy || selection.kind === 'new'"
          data-test="new-definition"
          @click="select({ kind: 'new' })"
        >
          New definition
        </button>
      </div>
    </header>
    <div v-if="error || listing?.defaultError" class="space-y-1 border-b border-line px-4 py-2">
      <p v-if="error" role="alert" class="text-sm text-red-600" data-test="error">{{ error }}</p>
      <p v-if="listing?.defaultError" class="text-sm text-amber-600" data-test="default-error">
        Default workspace: {{ listing.defaultError }}
      </p>
    </div>
    <div class="flex min-h-0 flex-1 flex-col lg:flex-row">
      <aside
        v-if="canList"
        aria-label="Workspace definitions and instances"
        class="max-h-[32vh] shrink-0 overflow-auto border-b border-line bg-surface p-3 lg:max-h-none lg:w-56 lg:border-r lg:border-b-0"
      >
        <button
          v-if="canReadFiles || canUseProcesses"
          :class="[navItem, selection.kind === 'default' && 'bg-bg font-semibold']"
          :aria-current="selection.kind === 'default' ? 'true' : undefined"
          :disabled="busy || selection.kind === 'default'"
          @click="select({ kind: 'default' })"
        >
          Default workspace
        </button>
        <p v-if="loading && !listing" role="status" class="px-2.5 py-2 text-sm text-muted">
          Loading workspaces…
        </p>
        <p v-else-if="listing && !listing.workspaces.length" class="px-2.5 py-2 text-sm text-muted">
          No workspace definitions.
        </p>
        <ul class="space-y-2">
          <li v-for="entry in listing?.workspaces" :key="entry.definition.id">
            <button
              :class="[
                navItem,
                selection.kind === 'definition' && selectedEntry === entry && 'bg-bg font-semibold',
              ]"
              :aria-current="
                selection.kind === 'definition' && selectedEntry === entry ? 'true' : undefined
              "
              :disabled="busy || (selection.kind === 'definition' && selectedEntry === entry)"
              :data-test="`open-definition-${entry.definition.id}`"
              @click="select({ kind: 'definition', definitionId: entry.definition.id })"
            >
              <span class="block break-words" data-test="definition-name">{{
                entry.definition.name
              }}</span>
              <span class="text-xs text-muted"
                >{{ entry.definition.defaultProvider }} · {{ entry.definition.lifecycle }}</span
              >
            </button>
            <ul class="ml-3 border-l border-line pl-1">
              <li v-for="instance in entry.instances" :key="instance.id">
                <button
                  :class="[navItem, selectedInstance === instance && 'bg-bg font-semibold']"
                  :aria-current="selectedInstance === instance ? 'true' : undefined"
                  :disabled="busy || selectedInstance === instance"
                  :data-test="`open-instance-${instance.id}`"
                  @click="
                    select({
                      kind: 'instance',
                      instanceId: instance.id,
                    })
                  "
                >
                  <span class="block truncate" :title="instance.id">{{
                    instance.label ?? instance.id
                  }}</span>
                  <span class="text-xs text-muted">
                    {{ instance.state
                    }}{{ listing?.default?.instanceId === instance.id ? ' · Default' : '' }}
                  </span>
                </button>
              </li>
            </ul>
          </li>
        </ul>
      </aside>

      <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
        <div v-if="selection.kind === 'new' || editing" class="p-4 sm:p-6">
          <WorkspaceDefinitionForm
            :key="editing ? selectedEntry?.definition.id : ':new'"
            :initial="editing ? selectedEntry?.definition : undefined"
            :providers="providers"
            :busy="busy"
            @save="saveDefinition"
            @cancel="select(editing ? selection : { kind: 'default' })"
          />
        </div>
        <div
          v-else-if="selectedInstance && selectedEntry"
          class="flex flex-wrap items-start justify-between gap-3 border-b border-line p-4"
        >
          <div class="min-w-0">
            <h2 class="break-words font-semibold">
              {{ selectedInstance.label ?? selectedEntry.definition.name }}
            </h2>
            <p class="break-all text-xs text-muted">
              {{ selectedInstance.id }} · {{ selectedInstance.provider }} ·
              {{ selectedInstance.state }}
            </p>
            <p v-if="selectedInstance.error" class="mt-1 text-sm text-red-600">
              {{ selectedInstance.error }}
            </p>
          </div>
          <div v-if="selectedEntry.canManage" class="flex flex-wrap gap-2">
            <button
              v-if="
                instanceProvider?.capabilities.start &&
                selectedInstance.state === 'stopped' &&
                can('start_workspace_instance')
              "
              :class="button"
              :disabled="busy"
              @click="lifecycle('start', selectedInstance)"
            >
              Start
            </button>
            <button
              v-if="
                instanceProvider?.capabilities.stop &&
                selectedInstance.state === 'running' &&
                can('stop_workspace_instance')
              "
              :class="button"
              :disabled="busy"
              @click="lifecycle('stop', selectedInstance)"
            >
              Stop
            </button>
            <button
              v-if="
                instanceProvider?.capabilities.destroy &&
                ['running', 'stopped', 'error'].includes(selectedInstance.state) &&
                can('destroy_workspace_instance')
              "
              :class="button"
              :disabled="busy"
              @click="lifecycle('destroy', selectedInstance)"
            >
              Destroy
            </button>
          </div>
        </div>
        <div
          v-else-if="selection.kind === 'definition' && selectedEntry"
          class="max-w-2xl space-y-4 p-4 sm:p-6"
        >
          <div>
            <h2 class="text-xl font-semibold">{{ selectedEntry.definition.name }}</h2>
            <p class="mt-1 text-sm text-muted">
              {{ selectedEntry.definition.id }} · {{ selectedEntry.definition.defaultProvider }} ·
              {{ selectedEntry.definition.lifecycle }}
            </p>
            <p v-if="selectedEntry.definition.description" class="mt-2 text-sm">
              {{ selectedEntry.definition.description }}
            </p>
          </div>
          <p v-if="selectedEntry.definition.spec.path" class="break-all text-sm">
            Directory: <code>{{ selectedEntry.definition.spec.path }}</code>
          </p>
          <p class="text-sm text-muted">
            {{
              selectedEntry.instances.length
                ? 'Select an instance to view its files and controls.'
                : 'No instances yet.'
            }}
          </p>
          <button
            v-if="
              selectedEntry.definition.id !== 'collective' && can('modify_workspace_definition')
            "
            :class="button"
            :disabled="busy"
            data-test="edit-definition"
            @click="router.push({ query: { definition: selectedEntry.definition.id, edit: '1' } })"
          >
            Edit definition
          </button>
          <button
            v-if="
              selectedEntry.definition.id !== 'collective' && can('delete_workspace_definition')
            "
            :class="button"
            :disabled="busy"
            @click="deleteDefinition(selectedEntry.definition)"
          >
            Delete definition
          </button>
          <button
            v-if="canCreateInstance(selectedEntry)"
            :class="button"
            :disabled="busy"
            :data-test="`create-instance-${selectedEntry.definition.id}`"
            @click="createInstance(selectedEntry)"
          >
            New instance
          </button>
        </div>

        <nav
          v-if="(canShowFiles && canReadFiles) || (canShowProcesses && canUseProcesses)"
          aria-label="Workspace views"
          class="flex shrink-0 items-center gap-2 border-b border-line px-4 py-1.5"
          :inert="busy"
        >
          <RouterLink
            v-if="canShowFiles && canReadFiles"
            :to="{ query: { workspace: workspaceId, tab: 'files' } }"
            :class="[button, tab === 'files' && 'border-accent text-accent']"
            :aria-current="tab === 'files' ? 'page' : undefined"
            >Files</RouterLink
          >
          <RouterLink
            v-if="canShowProcesses && canUseProcesses"
            :to="{ query: { workspace: workspaceId, tab: 'processes' } }"
            :class="[button, tab === 'processes' && 'border-accent text-accent']"
            :aria-current="tab === 'processes' ? 'page' : undefined"
            >Processes</RouterLink
          >
        </nav>
        <div v-if="showFiles" class="min-h-0 flex-1" :inert="busy">
          <FilesView
            ref="files"
            managed
            :key="selectedInstance?.id ?? ':default'"
            :workspace-id="selectedInstance?.id"
          />
        </div>
        <template
          v-else-if="
            tab === 'processes' && (selection.kind === 'instance' || selection.kind === 'default')
          "
        >
          <p
            v-if="legacyProcess"
            class="p-4 text-sm text-muted"
            :role="processLinkError ? 'alert' : 'status'"
          >
            {{ processLinkError || 'Opening process…' }}
          </p>
          <div v-else-if="canShowProcesses && canUseProcesses" class="min-h-0 flex-1" :inert="busy">
            <ProcessesView
              :key="workspaceId ?? ':default'"
              :workspace-id="workspaceId"
              :workspace-name="processWorkspaceName"
              :can-list="can('list_processes')"
              :tty-available="(workspaceId ? instanceProvider : defaultProvider)?.capabilities.tty"
            />
          </div>
          <p
            v-else-if="loading || !toolAccess.loaded.value"
            role="status"
            class="p-4 text-sm text-muted"
          >
            Checking process access…
          </p>
          <p v-else class="p-4 text-sm text-muted">
            {{
              canUseProcesses
                ? 'Processes are unavailable for this workspace.'
                : 'You do not have permission to manage processes.'
            }}
          </p>
        </template>
        <p v-else-if="selectedInstance" class="p-4 text-sm text-muted">
          {{
            selectedInstance.state === 'running'
              ? 'Files are unavailable for this provider.'
              : 'Files are available while the instance is running.'
          }}
        </p>
        <p v-else-if="selection.kind !== 'new' && !selectedEntry" class="p-4 text-sm text-muted">
          This workspace is no longer available.
        </p>
      </div>
    </div>
  </section>
</template>
