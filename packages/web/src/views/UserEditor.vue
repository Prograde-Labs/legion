<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useAuth } from '../composables/useAuth.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useParticipants } from '../composables/useParticipants.js';
import { friendlyToolError } from '../composables/friendlyToolError.js';
import ToolPolicyEditor, {
  type ToolOverride,
} from '../components/participants/ToolPolicyEditor.vue';
import ApprovalAuthorityEditor from '../components/common/ApprovalAuthorityEditor.vue';
import ParticipantDirectoryFields from '../components/participants/ParticipantDirectoryFields.vue';
import {
  normalizeToolPolicy,
  type BaseParticipant,
  type JSONSchema,
  type ToolPolicy,
} from '@legion-collective/types';

const props = defineProps<{ participantId: string | 'new' }>();

const emit = defineEmits<{ saved: [id: string]; retired: [] }>();

const { execute } = useLegionApi();
const auth = useAuth();
const { participants } = useParticipants();
const toolAccess = useToolAccess();
// Save covers create (new) or modify (existing); credential and authority writes
// are separate tools invoked inside save() and by their own affordances.
const canSave = computed(() =>
  props.participantId === 'new'
    ? toolAccess.can('create_user') === 'auto'
    : toolAccess.can('modify_user') === 'auto',
);
const canSetCredential = computed(() => toolAccess.can('set_credential') === 'auto');
const canSetAuthority = computed(() => toolAccess.can('set_approval_authority') === 'auto');
const canRetire = computed(() => toolAccess.can('retire_agent') === 'auto');
// Only an operator may change the operator flag; hide the control otherwise and
// omit the field from the write so a non-operator cannot demote an operator.
// `operator` comes from list_participants (user entries only). Use an
// unfiltered roster fetched here rather than the shared store: ParticipantsView
// loads that store with active/group filters, which can exclude the caller.
const roster = ref<BaseParticipant[]>([]);
const self = computed(() => roster.value.find((p) => p.id === auth.participantId.value));
const callerIsOperator = computed(() => self.value?.operator === true);

const name = ref('');
const workspaceRoot = ref('');
const operator = ref(false);
const groups = ref<string[]>([]);
const contacts = ref<string[]>([]);
const contactGroups = ref<string[]>([]);
const restricted = ref(false);
const overrides = ref<ToolOverride[]>([]);
const availableTools = ref<string[]>([]);
const toolParameters = ref<Record<string, JSONSchema>>({});
const authority = ref<{
  tools?: Record<string, boolean> | '*';
  participants?: string[] | '*';
} | null>(null);
const newPassword = ref('');
const confirmPassword = ref('');
const loaded = ref<Record<string, unknown> | null>(null);
const error = ref<string | null>(null);
const busy = ref(false);
const confirmingRetire = ref(false);

function overridesToToolsMap(list: ToolOverride[]): Record<string, ToolPolicy> {
  return Object.fromEntries(
    list
      .filter((o) => o.enabled)
      .map((o) => {
        const policy = o.requireApproval ? 'requires_approval' : 'auto';
        return [
          o.tool,
          o.scope && Object.keys(o.scope).length > 0 ? { policy, scope: o.scope } : policy,
        ];
      }),
  );
}

async function loadRoster(): Promise<void> {
  try {
    const result = await execute<BaseParticipant[]>('list_participants', { status: 'all' });
    // Older/partial stubs may return a non-array; fall back to the shared store.
    roster.value = Array.isArray(result) ? result : participants.value;
  } catch {
    roster.value = participants.value;
  }
}

async function load(): Promise<void> {
  error.value = null;
  newPassword.value = '';
  confirmPassword.value = '';
  // Drop the previous participant's argument schemas so a switch cannot show stale ones.
  toolParameters.value = {};
  await loadRoster();
  if (props.participantId === 'new') {
    loaded.value = null;
    name.value = '';
    workspaceRoot.value = '';
    operator.value = false;
    groups.value = [];
    contacts.value = [];
    contactGroups.value = [];
    restricted.value = false;
    overrides.value = [];
    authority.value = null;
    return;
  }
  try {
    const p = await execute<Record<string, unknown>>('get_participant', {
      id: props.participantId,
    });
    loaded.value = p;
    name.value = String(p['name'] ?? '');
    workspaceRoot.value = String(p['workspaceRoot'] ?? '');
    operator.value = Boolean(p['operator']);
    groups.value = Array.isArray(p['groups']) ? (p['groups'] as string[]) : [];
    contacts.value = Array.isArray(p['contacts']) ? (p['contacts'] as string[]) : [];
    contactGroups.value = Array.isArray(p['contactGroups']) ? (p['contactGroups'] as string[]) : [];
    restricted.value = p['contacts'] !== undefined || p['contactGroups'] !== undefined;
    const toolsMap = (p['tools'] ?? {}) as Record<string, ToolPolicy>;
    overrides.value = Object.entries(toolsMap).flatMap(([tool, value]) => {
      const normalized = normalizeToolPolicy(value);
      if (!normalized) return [];
      return [
        {
          tool,
          source: 'built-in',
          enabled: true,
          requireApproval: normalized.policy === 'requires_approval',
          ...(normalized.scope ? { scope: normalized.scope } : {}),
        },
      ];
    });
    // Keep the whole authority object (including `participants`) so saving it
    // round-trips instead of erasing the participant-approval axis.
    const a = p['approvalAuthority'] as {
      tools?: Record<string, boolean> | '*';
      participants?: string[] | '*';
    } | null;
    authority.value = a ?? null;
  } catch (err) {
    error.value = friendlyToolError(err);
  }
  void execute<{
    tools: string[];
    callerPolicy: Record<string, unknown>;
    parameters?: Record<string, JSONSchema>;
  }>('list_tools', {})
    .then((data) => {
      const tools = Array.isArray(data?.tools) ? data.tools : [];
      availableTools.value = tools;
      toolParameters.value = data?.parameters ?? {};
      overrides.value = [
        ...overrides.value,
        ...tools
          .filter((t) => !overrides.value.some((o) => o.tool === t))
          .map((t) => ({ tool: t, source: 'built-in', enabled: false, requireApproval: false })),
      ];
    })
    .catch(() => {});
}

watch(
  () => props.participantId,
  () => void load(),
  { immediate: true },
);

const identities = computed(() => {
  const list = (loaded.value?.['identities'] ?? []) as Array<{
    connector: string;
    externalId: string;
  }>;
  return list.map((i) => `${i.connector}: ${i.externalId}`);
});

const isSelf = computed(() => props.participantId === auth.participantId.value);
// Mirrors set_credential's backend rule: self, or an operator acting on anyone.
// A new participant is never self, so creating one with a password requires an
// operator caller.
const canSetCredentialForTarget = computed(
  () => canSetCredential.value && (isSelf.value || callerIsOperator.value),
);
const isProtected = computed(() => Boolean(loaded.value?.['protected']));
// Use the persisted participant's flag, not the edited form value: toggling the
// checkbox off must not make the current last operator look retireable.
const loadedOperator = computed(() => Boolean(loaded.value?.['operator']));
const isLastActiveOperator = computed(() => {
  if (!loadedOperator.value) return false;
  const activeOperators = roster.value.filter(
    (p) => p.type === 'user' && (p as { operator?: boolean }).operator && p.status === 'active',
  );
  return activeOperators.length <= 1;
});
const retireDisabled = computed(() => isSelf.value || isLastActiveOperator.value);
const retireTitle = computed(() =>
  isSelf.value
    ? 'cannot retire yourself'
    : isLastActiveOperator.value
      ? 'last active operator'
      : '',
);

async function save(): Promise<void> {
  busy.value = true;
  error.value = null;
  if (newPassword.value.length > 0 && !canSetCredentialForTarget.value) {
    error.value = 'You do not have permission to set credentials.';
    busy.value = false;
    return;
  }
  try {
    // Directory: restricted users carry explicit contact lists; an unrestricted
    // existing user sends nulls to clear the restriction, and a new unrestricted
    // user omits them so the defaults apply.
    const directory = restricted.value
      ? { contacts: contacts.value, contactGroups: contactGroups.value }
      : props.participantId === 'new'
        ? {}
        : { contacts: null, contactGroups: null };
    if (props.participantId === 'new') {
      const id =
        name.value
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'user';
      await execute('create_user', {
        id,
        name: name.value,
        workspaceRoot: workspaceRoot.value,
        tools: overridesToToolsMap(overrides.value),
        groups: groups.value,
        ...directory,
        ...(callerIsOperator.value ? { operator: operator.value } : {}),
      });
      if (
        canSetCredentialForTarget.value &&
        newPassword.value.length >= 8 &&
        newPassword.value === confirmPassword.value
      ) {
        await execute('set_credential', { participantId: id, secret: newPassword.value });
      }
      if (canSetAuthority.value) {
        await execute('set_approval_authority', {
          participantId: id,
          authority: authority.value ?? { tools: {} },
        });
      }
      emit('saved', id);
    } else {
      await execute('modify_user', {
        id: props.participantId,
        name: name.value,
        workspaceRoot: workspaceRoot.value,
        tools: overridesToToolsMap(overrides.value),
        groups: groups.value,
        ...directory,
        ...(callerIsOperator.value ? { operator: operator.value } : {}),
      });
      if (
        canSetCredentialForTarget.value &&
        newPassword.value.length >= 8 &&
        newPassword.value === confirmPassword.value
      ) {
        await execute('set_credential', {
          participantId: props.participantId,
          secret: newPassword.value,
        });
      }
      // modify_user has no authority parameter — approval authority goes through
      // set_approval_authority (final-review B2 fix; mirrors AgentEditor's
      // saveAuthority payload shape). Skip it when the caller cannot invoke it.
      if (canSetAuthority.value) {
        await execute('set_approval_authority', {
          participantId: props.participantId,
          authority: authority.value ?? { tools: {} },
        });
      }
      emit('saved', props.participantId);
    }
    newPassword.value = '';
    confirmPassword.value = '';
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

const passwordValid = computed(
  () =>
    newPassword.value.length === 0 ||
    (newPassword.value.length >= 8 && newPassword.value === confirmPassword.value),
);

async function retire(): Promise<void> {
  if (!confirmingRetire.value) {
    confirmingRetire.value = true;
    return;
  }
  busy.value = true;
  try {
    await execute('retire_agent', { id: props.participantId });
    emit('retired');
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
    confirmingRetire.value = false;
  }
}
</script>

<template>
  <form class="mx-auto flex max-w-2xl flex-col gap-3 p-4 text-sm" @submit.prevent="save">
    <div
      v-if="error"
      data-test="editor-error"
      class="rounded border border-line px-2 py-1 text-xs text-danger"
    >
      {{ error }}
    </div>
    <label class="flex flex-col gap-1">
      <span class="text-xs text-faint">Name</span>
      <input
        v-model="name"
        name="name"
        data-test="user-name"
        class="rounded border border-line bg-surface px-2 py-1"
      />
    </label>
    <label v-if="callerIsOperator" class="flex items-center gap-2 text-xs">
      <input v-model="operator" type="checkbox" name="operator" data-test="operator" />
      Operator
    </label>
    <p v-else class="text-xs text-muted">Operator: {{ operator ? 'yes (read-only)' : 'no' }}</p>
    <label class="flex flex-col gap-1">
      <span class="text-xs text-faint">Workspace root</span>
      <input
        v-model="workspaceRoot"
        data-test="user-workspace-root"
        placeholder="Inherit collective workspace root"
        class="rounded border border-line bg-surface px-2 py-1"
      />
      <span class="text-xs text-muted">
        Base directory for file and process tools. Absolute or relative to the collective root.
        Empty inherits the collective root.
      </span>
    </label>
    <ParticipantDirectoryFields
      :groups="groups"
      :contacts="contacts"
      :contact-groups="contactGroups"
      :restricted="restricted"
      :roster="roster"
      @update:groups="groups = $event"
      @update:contacts="contacts = $event"
      @update:contact-groups="contactGroups = $event"
      @update:restricted="restricted = $event"
    />
    <div v-if="identities.length" data-test="identities" class="flex flex-col gap-1 text-xs">
      <span class="text-faint">Identities (read-only)</span>
      <code v-for="i in identities" :key="i" class="font-mono text-muted">{{ i }}</code>
    </div>
    <div v-if="availableTools.length" class="flex flex-col gap-1">
      <span class="text-xs text-faint">Tool policies</span>
      <ToolPolicyEditor
        :available-tools="availableTools"
        :parameters="toolParameters"
        :overrides="overrides"
        @update:overrides="overrides = $event"
      />
    </div>
    <div class="flex flex-col gap-1 rounded-md border border-line p-2">
      <span class="text-xs text-faint">Approval authority</span>
      <ApprovalAuthorityEditor v-model="authority" :available-tools="availableTools" />
      <p v-if="!canSetAuthority" data-test="authority-readonly" class="text-xs text-muted">
        You do not have permission to change approval authority; the existing configuration is
        preserved.
      </p>
    </div>
    <div v-if="canSetCredentialForTarget" class="flex flex-col gap-1">
      <span class="text-xs text-faint">Password (leave empty to keep unchanged)</span>
      <input
        v-model="newPassword"
        type="password"
        name="new-password"
        autocomplete="new-password"
        class="rounded border border-line bg-surface px-2 py-1"
      />
      <input
        v-model="confirmPassword"
        type="password"
        name="confirm-password"
        autocomplete="new-password"
        class="rounded border border-line bg-surface px-2 py-1"
      />
      <span v-if="!passwordValid" class="text-xs text-danger">min 8 chars and must match</span>
    </div>
    <div class="flex items-center gap-2">
      <button
        v-if="canSave"
        type="submit"
        data-test="save"
        :disabled="busy || !passwordValid"
        class="rounded bg-accent-soft px-3 py-1 font-medium text-accent"
      >
        Save
      </button>
      <button
        v-if="canRetire && participantId !== 'new' && !isProtected"
        type="button"
        data-test="retire"
        :disabled="busy || retireDisabled"
        :title="retireTitle"
        class="rounded border border-line px-3 py-1 text-danger disabled:opacity-50"
        @click="retire"
      >
        {{ confirmingRetire ? 'Confirm retire' : 'Retire' }}
      </button>
    </div>
  </form>
</template>
