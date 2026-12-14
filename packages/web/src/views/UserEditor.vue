<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useAuth } from '../composables/useAuth.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useParticipants } from '../composables/useParticipants.js';
import { friendlyToolError } from '../composables/friendlyToolError.js';
import ToolPolicyEditor from '../components/participants/ToolPolicyEditor.vue';
import {
  toToolOverrides,
  toToolPolicies,
  type ToolOverride,
} from '../components/participants/tool-overrides.js';
import ApprovalAuthorityEditor from '../components/common/ApprovalAuthorityEditor.vue';
import ParticipantDirectoryFields from '../components/participants/ParticipantDirectoryFields.vue';
import ParticipantEditorLayout from '../components/participants/ParticipantEditorLayout.vue';
import DefaultWorkspaceField from '../components/participants/DefaultWorkspaceField.vue';
import type { BaseParticipant, JSONSchema, ToolPolicy } from '@legion-collective/types';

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
const defaultWorkspace = ref('');
const loadedWorkspace = ref('');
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
const section = ref('Profile');
const sections = ['Profile', 'Groups & contacts', 'Tool policies', 'Approval authority'];

async function loadRoster(): Promise<void> {
  try {
    const result = await execute<BaseParticipant[]>('list_participants', { status: 'all' });
    // Older/partial stubs may return a non-array; fall back to the shared store.
    roster.value = Array.isArray(result) ? result : participants.value;
  } catch {
    roster.value = participants.value;
  }
}

async function loadToolCatalog(): Promise<void> {
  try {
    const data = await execute<{ tools: string[]; parameters?: Record<string, JSONSchema> }>(
      'list_tools',
      {},
    );
    availableTools.value = Array.isArray(data?.tools) ? data.tools : [];
    toolParameters.value = data?.parameters ?? {};
  } catch {
    // The profile can still be edited if the tool catalog is unavailable.
  }
}

async function load(): Promise<void> {
  error.value = null;
  newPassword.value = '';
  confirmPassword.value = '';
  // Drop the previous participant's argument schemas so a switch cannot show stale ones.
  toolParameters.value = {};
  if (props.participantId === 'new') {
    loaded.value = null;
    name.value = '';
    workspaceRoot.value = '';
    defaultWorkspace.value = loadedWorkspace.value = '';
    operator.value = false;
    groups.value = [];
    contacts.value = [];
    contactGroups.value = [];
    restricted.value = false;
    overrides.value = [];
    authority.value = null;
    void loadToolCatalog();
    await loadRoster();
    return;
  }
  await loadRoster();
  try {
    const p = await execute<Record<string, unknown>>('get_participant', {
      id: props.participantId,
    });
    loaded.value = p;
    name.value = String(p['name'] ?? '');
    workspaceRoot.value = String(p['workspaceRoot'] ?? '');
    defaultWorkspace.value = loadedWorkspace.value = String(p['defaultWorkspace'] ?? '');
    operator.value = Boolean(p['operator']);
    groups.value = Array.isArray(p['groups']) ? (p['groups'] as string[]) : [];
    contacts.value = Array.isArray(p['contacts']) ? (p['contacts'] as string[]) : [];
    contactGroups.value = Array.isArray(p['contactGroups']) ? (p['contactGroups'] as string[]) : [];
    restricted.value = p['contacts'] !== undefined || p['contactGroups'] !== undefined;
    overrides.value = toToolOverrides((p['tools'] ?? {}) as Record<string, ToolPolicy>);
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
  void loadToolCatalog();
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
        ...(defaultWorkspace.value ? { defaultWorkspace: defaultWorkspace.value } : {}),
        tools: toToolPolicies(overrides.value),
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
        ...(defaultWorkspace.value !== loadedWorkspace.value
          ? { defaultWorkspace: defaultWorkspace.value || null }
          : {}),
        tools: toToolPolicies(overrides.value),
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
  <form class="flex min-h-0 flex-1 flex-col" @submit.prevent="save">
    <ParticipantEditorLayout
      v-model="section"
      :title="participantId === 'new' ? 'New user' : name || 'User'"
      :participant-id="participantId === 'new' ? undefined : participantId"
      :sections="sections"
      :error="error"
    >
      <section v-show="section === 'Profile'" aria-label="Profile" class="flex flex-col gap-4">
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
        <DefaultWorkspaceField v-model="defaultWorkspace" :legacy-root="workspaceRoot" />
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
        <div v-if="identities.length" data-test="identities" class="flex flex-col gap-1 text-xs">
          <span class="text-faint">Identities (read-only)</span>
          <code v-for="i in identities" :key="i" class="break-all font-mono text-muted">{{
            i
          }}</code>
        </div>
        <fieldset v-if="canSetCredentialForTarget" class="space-y-2 rounded border border-line p-3">
          <legend class="px-1 text-xs font-medium text-ink">Password</legend>
          <p class="text-xs text-muted">Leave both fields empty to keep the password unchanged.</p>
          <label class="flex flex-col gap-1">
            <span class="text-xs text-faint">New password</span>
            <input
              v-model="newPassword"
              type="password"
              name="new-password"
              autocomplete="new-password"
              class="rounded border border-line bg-surface px-2 py-1"
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-xs text-faint">Confirm password</span>
            <input
              v-model="confirmPassword"
              type="password"
              name="confirm-password"
              autocomplete="new-password"
              class="rounded border border-line bg-surface px-2 py-1"
            />
          </label>
          <p v-if="!passwordValid" class="text-xs text-danger">
            Passwords must match and be at least 8 characters.
          </p>
        </fieldset>
      </section>
      <section
        v-show="section === 'Groups & contacts'"
        aria-label="Groups and contacts"
        class="space-y-3"
      >
        <p class="text-sm text-muted">Manage group membership and who this user can contact.</p>
        <ParticipantDirectoryFields
          v-model:groups="groups"
          v-model:contacts="contacts"
          v-model:contact-groups="contactGroups"
          v-model:restricted="restricted"
          :roster="roster"
        />
      </section>
      <section v-show="section === 'Tool policies'" aria-label="Tool policies">
        <ToolPolicyEditor
          v-if="availableTools.length || overrides.length"
          :available-tools="availableTools"
          :parameters="toolParameters"
          :overrides="overrides"
          @update:overrides="overrides = $event"
        />
        <p v-else class="text-sm text-muted">No tools are available to configure.</p>
      </section>
      <section
        v-show="section === 'Approval authority'"
        aria-label="Approval authority"
        class="space-y-3"
      >
        <p class="text-sm text-muted">Choose which tool requests this user can approve.</p>
        <ApprovalAuthorityEditor
          v-model="authority"
          :available-tools="availableTools"
          :readonly="!canSetAuthority"
        />
      </section>
      <template #actions>
        <button
          v-if="canSave"
          type="submit"
          data-test="save"
          :disabled="busy || !passwordValid"
          class="rounded bg-accent-soft px-3 py-1 font-medium text-accent"
        >
          {{ participantId === 'new' ? 'Create user' : 'Save changes' }}
        </button>
        <p v-if="!passwordValid && section !== 'Profile'" class="text-xs text-danger">
          Check the password fields in Profile to save changes.
        </p>
        <button
          v-if="canRetire && participantId !== 'new' && !isProtected"
          type="button"
          data-test="retire"
          :disabled="busy || retireDisabled"
          :title="retireTitle"
          class="ml-auto rounded border border-line px-3 py-1 text-danger disabled:opacity-50"
          @click="retire"
        >
          {{ confirmingRetire ? 'Confirm retire' : 'Retire' }}
        </button>
      </template>
    </ParticipantEditorLayout>
  </form>
</template>
