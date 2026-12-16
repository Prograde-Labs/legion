<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import type {
  DockerMount,
  DockerNetworkConfig,
  DockerNetworkMode,
  DockerWorkspaceConfig,
  WorkspaceAcl,
  WorkspaceDefinition,
  WorkspaceProviderDescription,
  WorkspaceProviderOverride,
} from '@legion-collective/types';

type DockerMountRow = {
  type: 'volume' | 'bind';
  name: string;
  source: string;
  target: string;
  readOnly: boolean;
};

const props = defineProps<{
  providers: WorkspaceProviderDescription[];
  busy: boolean;
  initial?: WorkspaceDefinition;
}>();
const emit = defineEmits<{ save: [WorkspaceDefinition]; cancel: [] }>();
const name = ref(props.initial?.name ?? '');
const id = ref(props.initial?.id ?? '');
const description = ref(props.initial?.description ?? '');
const providerName = ref(props.initial?.defaultProvider ?? props.providers[0]?.name ?? '');
const provider = computed(() => props.providers.find((item) => item.name === providerName.value));
const path = ref(props.initial?.spec.path ?? '');
const lifecycle = ref<WorkspaceDefinition['lifecycle']>(props.initial?.lifecycle ?? 'ephemeral');
const sharing = reactive({
  access: sharingFields(props.initial?.access),
  manage: sharingFields(props.initial?.manage),
});
const advanced = ref(false);
const json = ref('');
const error = ref('');
const field = 'mt-1 w-full rounded-md border border-line bg-bg px-3 py-2 text-sm';
const button = 'rounded-md border border-line px-3 py-2 text-sm hover:bg-bg disabled:opacity-50';

const initialProviderName = props.initial?.defaultProvider ?? props.providers[0]?.name ?? '';
const initialOverride = props.initial?.providers?.[initialProviderName];
const initialConfig = (initialOverride?.config ?? {}) as DockerWorkspaceConfig;
const initialNetwork = initialConfig.network;
function networkChoice(
  mode: DockerNetworkMode | undefined,
): 'none' | 'bridge' | 'host' | 'custom' | 'container' {
  if (mode === 'custom') return 'custom';
  if (mode?.startsWith('container:')) return 'container';
  if (mode === 'bridge' || mode === 'host') return mode;
  return 'none';
}
const dockerImage = ref(initialOverride?.spec?.image ?? props.initial?.spec.image ?? '');
const dockerWorkspacePath = ref(initialConfig.workspacePath ?? '/workspace');
const dockerPullPolicy = ref<'never' | 'missing' | 'always'>(initialConfig.pullPolicy ?? 'missing');
const dockerNetworkMode = ref(networkChoice(initialNetwork?.mode));
const dockerNetworkName = ref(
  initialNetwork?.mode === 'custom' ? (initialNetwork.networks?.[0]?.name ?? '') : '',
);
const dockerContainerTarget = ref(
  initialNetwork?.mode?.startsWith('container:')
    ? initialNetwork.mode.slice('container:'.length)
    : '',
);
const dockerMounts = ref<DockerMountRow[]>(
  initialConfig.mounts
    ? initialConfig.mounts.map((mount) => ({
        type: mount.type,
        name: mount.type === 'volume' ? (mount.name ?? '') : '',
        source: mount.type === 'bind' ? mount.source : '',
        target: mount.target,
        readOnly: mount.readOnly ?? false,
      }))
    : [
        {
          type: 'volume',
          name: '',
          source: '',
          target: initialConfig.workspacePath ?? '/workspace',
          readOnly: false,
        },
      ],
);

function addDockerMount() {
  dockerMounts.value.push({ type: 'volume', name: '', source: '', target: '', readOnly: false });
}
function removeDockerMount(index: number) {
  dockerMounts.value.splice(index, 1);
}
function toDockerMount(row: DockerMountRow): DockerMount {
  if (row.type === 'bind') {
    return {
      type: 'bind',
      source: row.source.trim(),
      target: row.target.trim(),
      ...(row.readOnly ? { readOnly: true } : {}),
    };
  }
  return {
    type: 'volume',
    ...(row.name.trim() ? { name: row.name.trim() } : {}),
    target: row.target.trim(),
    ...(row.readOnly ? { readOnly: true } : {}),
  };
}

function sharingFields(acl?: WorkspaceAcl) {
  return {
    limited: acl !== undefined,
    participants: acl?.participants?.join(', ') ?? '',
    groups: acl?.groups?.join(', ') ?? '',
  };
}

function acl(rule: (typeof sharing)['access']): WorkspaceAcl | undefined {
  const ids = (value: string) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
  return rule.limited
    ? { participants: ids(rule.participants), groups: ids(rule.groups) }
    : undefined;
}

function buildDockerNetwork(existing: DockerNetworkConfig | undefined): DockerNetworkConfig {
  const source = existing ?? {};
  const mode = dockerNetworkMode.value;
  if (mode === 'bridge') {
    return {
      mode,
      ...(source.hostname ? { hostname: source.hostname } : {}),
      ...(source.domainname ? { domainname: source.domainname } : {}),
      ...(source.dns ? { dns: source.dns } : {}),
      ...(source.dnsSearch ? { dnsSearch: source.dnsSearch } : {}),
      ...(source.dnsOptions ? { dnsOptions: source.dnsOptions } : {}),
      ...(source.extraHosts ? { extraHosts: source.extraHosts } : {}),
      ...(source.macAddress ? { macAddress: source.macAddress } : {}),
      ...(source.ports ? { ports: source.ports } : {}),
      ...(source.publishAllPorts !== undefined ? { publishAllPorts: source.publishAllPorts } : {}),
    };
  }
  if (mode === 'custom') {
    return {
      mode,
      ...(source.hostname ? { hostname: source.hostname } : {}),
      ...(source.domainname ? { domainname: source.domainname } : {}),
      ...(source.dns ? { dns: source.dns } : {}),
      ...(source.dnsSearch ? { dnsSearch: source.dnsSearch } : {}),
      ...(source.dnsOptions ? { dnsOptions: source.dnsOptions } : {}),
      ...(source.extraHosts ? { extraHosts: source.extraHosts } : {}),
      ...(source.ports ? { ports: source.ports } : {}),
      ...(source.publishAllPorts !== undefined ? { publishAllPorts: source.publishAllPorts } : {}),
      networks: source.networks?.length
        ? source.networks.map((attachment, index) =>
            index === 0 ? { ...attachment, name: dockerNetworkName.value.trim() } : attachment,
          )
        : [{ name: dockerNetworkName.value.trim() }],
    };
  }
  if (mode === 'host') {
    return {
      mode,
      ...(source.hostname ? { hostname: source.hostname } : {}),
      ...(source.domainname ? { domainname: source.domainname } : {}),
    };
  }
  if (mode === 'container') {
    return { mode: `container:${dockerContainerTarget.value.trim()}` };
  }
  return { mode };
}

function buildDockerConfig(existing: DockerWorkspaceConfig): DockerWorkspaceConfig {
  return {
    ...existing,
    workspacePath: dockerWorkspacePath.value.trim(),
    pullPolicy: dockerPullPolicy.value,
    mounts: dockerMounts.value.map(toDockerMount),
    network: buildDockerNetwork(existing.network),
  };
}

function dockerFormError(): string | undefined {
  if (!dockerImage.value.trim()) return 'Enter a Docker image.';
  const workspace = dockerWorkspacePath.value.trim();
  if (!workspace.startsWith('/') || workspace === '/' || workspace.split('/').includes('..')) {
    return 'Workspace path must be an absolute container path other than /.';
  }
  if (dockerNetworkMode.value === 'custom' && !dockerNetworkName.value.trim()) {
    return 'Enter a Docker network name for custom mode.';
  }
  if (dockerNetworkMode.value === 'container' && !dockerContainerTarget.value.trim()) {
    return 'Enter the target container name or id for container network mode.';
  }
  const targets = new Set<string>();
  for (const row of dockerMounts.value) {
    const target = row.target.trim();
    if (!target.startsWith('/') || target === '/' || target.split('/').includes('..')) {
      return 'Each mount target must be an absolute container path other than /.';
    }
    if (targets.has(target)) return 'Mount targets must be unique.';
    targets.add(target);
    if (row.type === 'bind' && !row.source.trim().startsWith('/')) {
      return 'Bind mount sources must be absolute host paths.';
    }
    const volumeName = row.name.trim();
    if (
      row.type === 'volume' &&
      volumeName &&
      (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(volumeName) || volumeName.startsWith('legion-ws-'))
    ) {
      return 'Volume names must be valid and must not start with legion-ws-.';
    }
  }
  return undefined;
}

function definition(): WorkspaceDefinition {
  const access = acl(sharing.access);
  const manage = acl(sharing.manage);
  const base: WorkspaceDefinition = props.initial
    ? {
        ...props.initial,
        name: name.value.trim(),
        description: description.value.trim(),
        access,
        manage,
      }
    : {
        id: id.value.trim(),
        name: name.value.trim(),
        ...(description.value.trim() ? { description: description.value.trim() } : {}),
        lifecycle: provider.value?.capabilities.create ? lifecycle.value : 'persistent',
        spec: {},
        providers: { [providerName.value]: {} },
        defaultProvider: providerName.value,
        ...(access ? { access } : {}),
        ...(manage ? { manage } : {}),
      };
  if (provider.value?.kind === 'local' && !props.initial) {
    base.spec = { ...base.spec, path: path.value.trim() };
  }
  if (provider.value?.kind === 'docker') {
    const existingOverride: WorkspaceProviderOverride =
      props.initial?.providers?.[providerName.value] ?? {};
    const image = dockerImage.value.trim();
    base.spec = { ...base.spec, image };
    base.providers = {
      ...base.providers,
      [providerName.value]: {
        ...existingOverride,
        config: { ...buildDockerConfig((existingOverride.config ?? {}) as DockerWorkspaceConfig) },
        ...(existingOverride.spec?.image !== undefined
          ? { spec: { ...existingOverride.spec, image } }
          : {}),
      },
    };
  }
  return base;
}

function switchMode() {
  if (!advanced.value) json.value = JSON.stringify(definition(), null, 2);
  error.value = '';
  advanced.value = !advanced.value;
}

function save() {
  error.value = '';
  let value = definition();
  if (advanced.value) {
    try {
      value = JSON.parse(json.value);
    } catch {
      error.value = 'Definition JSON is invalid.';
      return;
    }
    if (
      !value ||
      !props.providers.some((item) => item.name === value.defaultProvider) ||
      Object.keys(value.providers ?? {}).some(
        (key) => !props.providers.some((item) => item.name === key),
      )
    ) {
      error.value = 'Choose a registered workspace provider.';
      return;
    }
  } else {
    if (
      !value.name ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(value.id) ||
      !provider.value ||
      (!props.initial && provider.value.kind === 'local' && !value.spec.path)
    ) {
      error.value = 'Enter a name, a valid ID, and the required provider fields.';
      return;
    }
    const dockerError = provider.value?.kind === 'docker' ? dockerFormError() : undefined;
    if (dockerError) {
      error.value = dockerError;
      return;
    }
  }
  emit('save', value);
}
</script>

<template>
  <form class="max-w-2xl space-y-5" @submit.prevent="save">
    <header>
      <h2 class="text-xl font-semibold">
        {{ initial ? 'Edit workspace definition' : 'New workspace definition' }}
      </h2>
      <p class="mt-1 text-sm text-muted">Choose where instances run and who can use them.</p>
    </header>
    <fieldset :disabled="busy" class="min-w-0 space-y-4">
      <template v-if="!advanced">
        <div class="grid gap-4 sm:grid-cols-2">
          <label class="text-sm font-medium">
            Name
            <input v-model="name" :class="field" data-test="definition-name-input" required />
          </label>
          <label class="text-sm font-medium">
            Definition ID
            <input
              v-model="id"
              :class="field"
              data-test="definition-id"
              placeholder="team-notes"
              pattern="[A-Za-z0-9][A-Za-z0-9_\-]*"
              :readonly="!!initial"
              required
            />
            <span class="mt-1 block text-xs font-normal text-muted">
              Used in tools. Letters, numbers, hyphens, and underscores.
            </span>
          </label>
        </div>
        <label class="block text-sm font-medium">
          Description <span class="font-normal text-muted">(optional)</span>
          <textarea v-model="description" :class="field" rows="2" />
        </label>
        <label v-if="!initial" class="block text-sm font-medium">
          Provider
          <select v-model="providerName" :class="field">
            <option v-for="item in providers" :key="item.name" :value="item.name">
              {{ item.name }} —
              {{
                item.kind === 'local'
                  ? 'Host directory'
                  : item.kind === 'memory'
                    ? 'In-memory demo'
                    : item.kind === 'docker'
                      ? 'Docker container'
                      : item.kind
              }}
            </option>
          </select>
        </label>
        <label v-if="!initial && provider?.kind === 'local'" class="block text-sm font-medium">
          Existing host directory
          <input
            v-model="path"
            :class="field"
            data-test="definition-path"
            placeholder="./team"
            required
          />
          <span class="mt-1 block text-xs font-normal text-muted">
            Relative to the collective root, or an absolute path on the Legion server. Saving
            attaches a persistent instance to this directory.
          </span>
        </label>
        <p v-if="provider?.kind === 'memory'" class="text-sm text-muted">
          Demo provider. Files live in server memory and are lost on restart. Commands are
          simulated.
        </p>
        <template v-if="provider?.kind === 'docker'">
          <div class="grid gap-4 sm:grid-cols-2">
            <label class="text-sm font-medium">
              Image
              <input
                v-model="dockerImage"
                :class="field"
                data-test="definition-image"
                placeholder="node:22-slim"
                required
              />
            </label>
            <label class="text-sm font-medium">
              Workspace path
              <input
                v-model="dockerWorkspacePath"
                :class="field"
                data-test="docker-workspace-path"
                placeholder="/workspace"
              />
            </label>
            <label class="text-sm font-medium">
              Pull policy
              <select v-model="dockerPullPolicy" :class="field" data-test="docker-pull-policy">
                <option value="never">never</option>
                <option value="missing">missing</option>
                <option value="always">always</option>
              </select>
            </label>
            <label class="text-sm font-medium">
              Network mode
              <select v-model="dockerNetworkMode" :class="field" data-test="docker-network-mode">
                <option value="none">none</option>
                <option value="bridge">bridge</option>
                <option value="host">host</option>
                <option value="custom">custom</option>
                <option value="container">container:&lt;name-or-id&gt;</option>
              </select>
            </label>
            <label v-if="dockerNetworkMode === 'custom'" class="text-sm font-medium">
              Docker network
              <input
                v-model="dockerNetworkName"
                :class="field"
                data-test="docker-network-name"
                placeholder="backend"
              />
            </label>
            <label v-if="dockerNetworkMode === 'container'" class="text-sm font-medium">
              Target container
              <input
                v-model="dockerContainerTarget"
                :class="field"
                data-test="docker-container-target"
                placeholder="other-container"
              />
            </label>
          </div>
          <fieldset class="space-y-2 rounded-md border border-line p-3">
            <legend class="px-1 text-sm font-medium">Mounts</legend>
            <div
              v-for="(mount, index) in dockerMounts"
              :key="index"
              class="grid gap-2 sm:grid-cols-2"
              data-test="docker-mount-row"
            >
              <select v-model="mount.type" :class="field" :data-test="`docker-mount-type-${index}`">
                <option value="volume">Managed/shared volume</option>
                <option value="bind">Host bind</option>
              </select>
              <input
                v-if="mount.type === 'volume'"
                v-model="mount.name"
                :class="field"
                :data-test="`docker-mount-name-${index}`"
                placeholder="Volume name (blank = managed)"
              />
              <input
                v-else
                v-model="mount.source"
                :class="field"
                :data-test="`docker-mount-source-${index}`"
                placeholder="/srv/legion-workspaces/data"
              />
              <input
                v-model="mount.target"
                :class="field"
                :data-test="`docker-mount-target-${index}`"
                placeholder="/workspace"
              />
              <div class="flex items-center gap-3">
                <label class="flex items-center gap-2 text-sm">
                  <input
                    v-model="mount.readOnly"
                    type="checkbox"
                    :data-test="`docker-mount-readonly-${index}`"
                  />
                  Read only
                </label>
                <button
                  :class="button"
                  type="button"
                  :data-test="`docker-remove-mount-${index}`"
                  @click="removeDockerMount(index)"
                >
                  Remove
                </button>
              </div>
            </div>
            <button
              :class="button"
              type="button"
              data-test="docker-add-mount"
              @click="addDockerMount"
            >
              Add mount
            </button>
            <p class="text-xs text-muted">
              Empty mounts means no mounts (container root filesystem only). Default is one managed
              volume at the workspace path.
            </p>
          </fieldset>
        </template>
        <label v-if="!initial && provider?.capabilities.create" class="block text-sm font-medium">
          Lifecycle
          <select v-model="lifecycle" :class="field">
            <option value="ephemeral">Ephemeral — create instances on demand</option>
            <option value="persistent">Persistent — create one shared instance</option>
          </select>
        </label>
        <details class="rounded-md border border-line p-3">
          <summary class="cursor-pointer text-sm font-medium">Sharing</summary>
          <div v-for="right in ['access', 'manage'] as const" :key="right" class="mt-3 space-y-2">
            <label class="flex items-center gap-2 text-sm">
              <input v-model="sharing[right].limited" type="checkbox" />
              {{
                right === 'access'
                  ? 'Restrict who can see and use this workspace'
                  : 'Restrict who can manage instances'
              }}
            </label>
            <div v-if="sharing[right].limited" class="grid gap-3 pl-5 sm:grid-cols-2">
              <label class="text-xs"
                >Participant IDs<input
                  v-model="sharing[right].participants"
                  :class="field"
                  placeholder="alice, agent-1"
              /></label>
              <label class="text-xs"
                >Group IDs<input
                  v-model="sharing[right].groups"
                  :class="field"
                  placeholder="engineering"
              /></label>
              <p class="text-xs text-muted sm:col-span-2">
                Use comma-separated IDs. Leave both blank to allow nobody.
              </p>
            </div>
          </div>
        </details>
      </template>
      <label v-else class="block text-sm font-medium">
        Definition JSON
        <textarea
          v-model="json"
          :class="`${field} font-mono`"
          rows="16"
          data-test="definition-json"
        />
      </label>
      <p v-if="error" role="alert" data-test="definition-error" class="text-sm text-red-600">
        {{ error }}
      </p>
      <div class="flex flex-wrap items-center gap-2">
        <button :class="button" type="submit">Save definition</button>
        <button :class="button" type="button" @click="emit('cancel')">Cancel</button>
        <button :class="button" type="button" @click="switchMode">
          {{ advanced ? 'Back to form' : 'Advanced JSON' }}
        </button>
      </div>
    </fieldset>
  </form>
</template>
