<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import type {
  WorkspaceAcl,
  WorkspaceDefinition,
  WorkspaceProviderDescription,
} from '@legion-collective/types';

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

function definition(): WorkspaceDefinition {
  const access = acl(sharing.access);
  const manage = acl(sharing.manage);
  if (props.initial) {
    return {
      ...props.initial,
      name: name.value.trim(),
      description: description.value.trim(),
      access,
      manage,
    };
  }
  return {
    id: id.value.trim(),
    name: name.value.trim(),
    ...(description.value.trim() ? { description: description.value.trim() } : {}),
    lifecycle: provider.value?.capabilities.create ? lifecycle.value : 'persistent',
    spec: provider.value?.kind === 'local' ? { path: path.value.trim() } : {},
    providers: { [providerName.value]: {} },
    defaultProvider: providerName.value,
    ...(access ? { access } : {}),
    ...(manage ? { manage } : {}),
  };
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
  } else if (
    !value.name ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(value.id) ||
    !provider.value ||
    (!props.initial && provider.value.kind === 'local' && !value.spec.path)
  ) {
    error.value = 'Enter a name, a valid ID, and the required provider fields.';
    return;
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
