<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useAuth } from '../composables/useAuth.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { friendlyToolError } from '../composables/friendlyToolError.js';
import ToolPolicyEditor from '../components/participants/ToolPolicyEditor.vue';
import {
  toToolOverrides,
  toToolPolicies,
  type ToolOverride,
} from '../components/participants/tool-overrides.js';
import MiddlewareEditor from '../components/participants/MiddlewareEditor.vue';
import ParticipantDirectoryFields from '../components/participants/ParticipantDirectoryFields.vue';
import ParticipantEditorLayout from '../components/participants/ParticipantEditorLayout.vue';
import DefaultWorkspaceField from '../components/participants/DefaultWorkspaceField.vue';
import { useParticipants } from '../composables/useParticipants.js';
import type {
  MiddlewareDefinitionInfo,
  SkillInfo,
} from '../components/participants/middleware-ui-types.js';
import ApprovalAuthorityEditor from '../components/common/ApprovalAuthorityEditor.vue';
import SearchableCombobox from '../components/common/SearchableCombobox.vue';
import type {
  BaseParticipant,
  JSONSchema,
  MiddlewareInstanceConfig,
  ToolPolicy,
} from '@legion-collective/types';

const props = defineProps<{ participantId: string | 'new' }>();

const emit = defineEmits<{ saved: [id: string]; retired: [] }>();

const { execute } = useLegionApi();
const auth = useAuth();
const toolAccess = useToolAccess();
// Tool-policy management is authorized by the caller's own tool policy, not an
// operator flag, so every caller that can save the agent can edit its policies.
// Declared before `canSave`, which reads both, so the computed has no
// forward reference to a later `const`.
const middlewareErrors = ref<string[]>([]);
const canSetMiddleware = computed(() => toolAccess.can('set_participant_middleware') === 'auto');
// Save covers create (new) or modify (existing); retire and authority-save are
// separate affordances with their own tools.
const canSave = computed(() => {
  // Middleware is only written through set_participant_middleware, and only when
  // the caller can invoke it. Block save on invalid config that would be written;
  // a caller who cannot change middleware can still save (it is preserved).
  if (canSetMiddleware.value && middlewareErrors.value.length > 0) return false;
  return props.participantId === 'new'
    ? toolAccess.can('create_agent') === 'auto' && modelText.value.trim().length > 0
    : toolAccess.can('modify_agent') === 'auto' && modelText.value.trim().length > 0;
});
const canRetire = computed(() => toolAccess.can('retire_agent') === 'auto');
const canSetAuthority = computed(() => toolAccess.can('set_approval_authority') === 'auto');

const name = ref('');
const modelText = ref('');
const modelInputId = useId();
const systemPrompt = ref('');
const maxIterationsText = ref('20');
const workspaceRoot = ref('');
const defaultWorkspace = ref('');
const loadedWorkspace = ref('');
const overrides = ref<ToolOverride[]>([]);
const availableTools = ref<string[]>([]);
const { participants } = useParticipants();
const directoryRoster = ref<BaseParticipant[] | null>(null);
const groups = ref<string[]>([]);
const contacts = ref<string[]>([]);
const contactGroups = ref<string[]>([]);
const restricted = ref(false);
const toolParameters = ref<Record<string, JSONSchema>>({});
const modelOptions = ref<{ provider: string; model: { id: string; name?: string } }[]>([]);
const middleware = ref<MiddlewareInstanceConfig[]>([]);
const middlewareDefinitions = ref<MiddlewareDefinitionInfo[]>([]);
const skills = ref<SkillInfo[]>([]);
const credentialKeys = ref<string[]>([]);
const authorityModel = ref<{
  tools?: Record<string, boolean> | '*';
  participants?: string[] | '*';
} | null>(null);
const loaded = ref<{ protected?: boolean } | null>(null);
const error = ref<string | null>(null);
const busy = ref(false);
const confirmingRetire = ref(false);
const section = ref('Profile');
const sections = [
  'Profile',
  'Groups & contacts',
  'Tool policies',
  'Middleware',
  'Approval authority',
];

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'agent'
  );
}

async function load(): Promise<void> {
  error.value = null;
  // Suggestions come from the authorized directory, independently of the
  // status and group filters applied to the roster beside this editor.
  void execute<BaseParticipant[]>('list_participants', { status: 'all' })
    .then((roster) => {
      if (Array.isArray(roster)) directoryRoster.value = roster;
    })
    .catch(() => {});
  // Reset lists owned by this editor so switching participants cannot show the
  // previous participant's skills/keys or a stale middleware validation error.
  middlewareErrors.value = [];
  skills.value = [];
  credentialKeys.value = [];
  overrides.value = [];
  toolParameters.value = {};
  middleware.value = [];
  authorityModel.value = null;
  if (props.participantId === 'new') {
    loaded.value = null;
    name.value = '';
    modelText.value = '';
    systemPrompt.value = '';
    maxIterationsText.value = '20';
    workspaceRoot.value = '';
    defaultWorkspace.value = loadedWorkspace.value = '';
    groups.value = [];
    contacts.value = [];
    contactGroups.value = [];
    restricted.value = false;
  } else {
    try {
      const p = await execute<Record<string, unknown>>('get_participant', {
        id: props.participantId,
      });
      loaded.value = p;
      name.value = String(p['name'] ?? '');
      const model = p['model'] as { model?: string } | undefined;
      modelText.value = model?.model ?? '';
      systemPrompt.value = String(p['systemPrompt'] ?? '');
      const runtimeConfig = p['runtimeConfig'] as { maxIterations?: unknown } | undefined;
      maxIterationsText.value = String(
        [p['maxIterations'], runtimeConfig?.maxIterations].find(
          (value): value is number =>
            typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
        ) ?? 20,
      );
      workspaceRoot.value = String(p['workspaceRoot'] ?? '');
      defaultWorkspace.value = loadedWorkspace.value = String(p['defaultWorkspace'] ?? '');
      groups.value = Array.isArray(p['groups']) ? (p['groups'] as string[]) : [];
      contacts.value = Array.isArray(p['contacts']) ? (p['contacts'] as string[]) : [];
      contactGroups.value = Array.isArray(p['contactGroups'])
        ? (p['contactGroups'] as string[])
        : [];
      restricted.value = p['contacts'] !== undefined || p['contactGroups'] !== undefined;
      overrides.value = toToolOverrides((p['tools'] ?? {}) as Record<string, ToolPolicy>);
      middleware.value = (p['middleware'] as MiddlewareInstanceConfig[]) ?? [];
      // Approval authority carries both tool approvals and participant approvals;
      // keep `participants` so saving authority round-trips it instead of erasing it.
      const authority = p['approvalAuthority'] as {
        tools?: Record<string, boolean> | '*';
        participants?: string[] | '*';
      } | null;
      authorityModel.value = authority
        ? {
            tools: authority.tools === '*' ? '*' : (authority.tools ?? {}),
            ...(authority.participants === undefined
              ? {}
              : { participants: authority.participants }),
          }
        : null;
    } catch (err) {
      error.value = friendlyToolError(err);
    }
  }
  // Convenience lists are loaded for new AND existing agents: a new agent needs
  // the model picker and middleware definitions too. Only credential keys stay
  // gated to an existing participant (list_secrets needs a real target).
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
        ...overrides.value.filter((o) => tools.includes(o.tool) || o.enabled),
        ...tools
          .filter((t) => !overrides.value.some((o) => o.tool === t))
          .map((t) => ({ tool: t, source: 'built-in', enabled: false, requireApproval: false })),
      ];
    })
    .catch(() => {});
  void execute<{ provider: string; model: { id: string; name?: string } }[]>('list_models', {})
    .then((models) => (modelOptions.value = Array.isArray(models) ? models : []))
    .catch(() => {});
  void execute<{ definitions: MiddlewareDefinitionInfo[] }>('list_middleware', {})
    .then(
      (data) =>
        (middlewareDefinitions.value = Array.isArray(data?.definitions) ? data.definitions : []),
    )
    .catch(() => {});
  // Skill names feed the builtin:skills selector; credential key names feed
  // schema fields marked credential-reference. Both are convenience lists, so a
  // failed fetch leaves them empty rather than failing the whole editor.
  void execute<{ skills: SkillInfo[] }>('list_skills', {})
    .then((data) => (skills.value = data.skills ?? []))
    .catch(() => {});
  // list_secrets is self-or-operator only. An editor opened by a non-operator for
  // another participant is denied here; that must not break editing the agent.
  // New agents have no participant to list secrets for, so skip the call.
  if (props.participantId !== 'new') {
    void execute<{ participantId: string; keys: string[] }>('list_secrets', {
      participantId: props.participantId,
    })
      .then((data) => (credentialKeys.value = data.keys ?? []))
      .catch(() => {});
  }
}

watch(
  () => props.participantId,
  () => void load(),
  { immediate: true },
);

async function save(): Promise<void> {
  const input = maxIterationsText.value.trim();
  const maxIterations = Number(input);
  if (!/^[0-9]+$/.test(input) || !Number.isSafeInteger(maxIterations) || maxIterations <= 0) {
    error.value = 'Max iterations must be a whole number from 1 to 9,007,199,254,740,991.';
    return;
  }
  error.value = null;
  busy.value = true;
  try {
    // Directory: restricted agents carry explicit contact lists; an unrestricted
    // existing agent sends nulls to clear the restriction, and a new unrestricted
    // agent omits them so the defaults apply.
    const directory = restricted.value
      ? { contacts: contacts.value, contactGroups: contactGroups.value }
      : props.participantId === 'new'
        ? {}
        : { contacts: null, contactGroups: null };
    if (props.participantId === 'new') {
      const result = await execute<{ id: string }>('create_agent', {
        id: slugify(name.value),
        name: name.value,
        systemPrompt: systemPrompt.value,
        model: { model: modelText.value },
        tools: toToolPolicies(overrides.value),
        maxIterations,
        workspaceRoot: workspaceRoot.value,
        ...(defaultWorkspace.value ? { defaultWorkspace: defaultWorkspace.value } : {}),
        groups: groups.value,
        ...directory,
      });
      // modify_agent/create_agent have no middleware parameter — middleware goes
      // through set_participant_middleware (final-review B2 fix; same two-phase
      // save as the legacy ParticipantSlideOver: non-atomic, both retryable).
      // Skip it when the caller cannot invoke it, so save does not end in a
      // misleading error after the participant write already landed.
      if (canSetMiddleware.value) {
        await execute('set_participant_middleware', {
          participantId: result.id,
          middleware: middleware.value,
        });
      }
      emit('saved', result.id);
    } else {
      await execute('modify_agent', {
        id: props.participantId,
        name: name.value,
        systemPrompt: systemPrompt.value,
        model: { model: modelText.value },
        tools: toToolPolicies(overrides.value),
        maxIterations,
        workspaceRoot: workspaceRoot.value,
        ...(defaultWorkspace.value !== loadedWorkspace.value
          ? { defaultWorkspace: defaultWorkspace.value || null }
          : {}),
        groups: groups.value,
        ...directory,
      });
      if (canSetMiddleware.value) {
        await execute('set_participant_middleware', {
          participantId: props.participantId,
          middleware: middleware.value,
        });
      }
      emit('saved', props.participantId);
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

async function saveAuthority(): Promise<void> {
  busy.value = true;
  error.value = null;
  try {
    await execute('set_approval_authority', {
      participantId: props.participantId,
      authority: authorityModel.value ?? { tools: {} },
    });
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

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

const catalog = computed(() => {
  const models = new Map<string, { label: string; providers: Set<string> }>();
  for (const { provider, model } of modelOptions.value) {
    const entry = models.get(model.id) ?? {
      label: model.name ?? model.id,
      providers: new Set<string>(),
    };
    entry.providers.add(provider);
    models.set(model.id, entry);
  }
  return [...models].map(([value, { label, providers }]) => ({
    value,
    label,
    detail: [value, ...providers].join(' · '),
  }));
});
const modelChoices = computed(() => {
  const value = modelText.value;
  // An existing ID can outlive the provider catalog.
  if (!value || catalog.value.some((option) => option.value === value)) return catalog.value;
  return [{ value, label: value, detail: 'Current model' }, ...catalog.value];
});
</script>

<template>
  <ParticipantEditorLayout
    v-model="section"
    :title="participantId === 'new' ? 'New agent' : name || 'Agent'"
    :participant-id="participantId === 'new' ? undefined : participantId"
    :sections="sections"
    :error="error"
  >
    <section v-show="section === 'Profile'" aria-label="Profile" class="flex flex-col gap-4">
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Name</span>
        <input
          v-model="name"
          data-test="agent-name"
          class="rounded border border-line bg-surface px-2 py-1"
        />
      </label>
      <div class="flex flex-col gap-1">
        <label :for="modelInputId" class="text-xs text-faint">Model</label>
        <SearchableCombobox
          v-if="catalog.length"
          v-model="modelText"
          :id="modelInputId"
          :options="modelChoices"
          placeholder="Search models by name, ID, or provider…"
          data-test="agent-model"
        />
        <input
          v-else
          v-model="modelText"
          :id="modelInputId"
          data-test="agent-model"
          placeholder="Enter a model ID"
          class="rounded border border-line bg-surface px-2 py-1"
        />
      </div>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">System prompt</span>
        <textarea
          v-model="systemPrompt"
          data-test="agent-system-prompt"
          rows="7"
          class="rounded border border-line bg-surface px-2 py-1"
          >{{ systemPrompt }}</textarea>
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Max iterations</span>
        <input
          v-model="maxIterationsText"
          type="text"
          inputmode="numeric"
          data-test="agent-max-iterations"
          class="rounded border border-line bg-surface px-2 py-1"
        />
      </label>
      <DefaultWorkspaceField v-model="defaultWorkspace" :legacy-root="workspaceRoot" />
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Workspace root</span>
        <input
          v-model="workspaceRoot"
          data-test="agent-workspace-root"
          placeholder="Inherit collective workspace root"
          class="rounded border border-line bg-surface px-2 py-1"
        />
        <span class="text-xs text-muted">
          Base directory for file and process tools. Absolute or relative to the collective root.
          Empty inherits the collective root.
        </span>
      </label>
    </section>
    <section
      v-show="section === 'Groups & contacts'"
      aria-label="Groups and contacts"
      class="space-y-3"
    >
      <p class="text-sm text-muted">Manage group membership and who this agent can contact.</p>
      <ParticipantDirectoryFields
        v-model:groups="groups"
        v-model:contacts="contacts"
        v-model:contact-groups="contactGroups"
        v-model:restricted="restricted"
        :roster="directoryRoster ?? participants"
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
    <section v-show="section === 'Middleware'" aria-label="Middleware" class="space-y-3">
      <MiddlewareEditor
        v-model="middleware"
        :definitions="middlewareDefinitions"
        :skills="skills"
        :credential-keys="credentialKeys"
        @validation="middlewareErrors = $event"
      />
      <p v-if="!canSetMiddleware" data-test="middleware-readonly" class="text-xs text-muted">
        You do not have permission to change middleware; the existing configuration is preserved.
      </p>
    </section>
    <section
      v-show="section === 'Approval authority'"
      aria-label="Approval authority"
      class="space-y-3"
    >
      <p v-if="participantId !== 'new'" class="text-sm text-muted">
        Choose which tool requests this agent can approve. These settings are saved separately.
      </p>
      <ApprovalAuthorityEditor
        v-if="participantId !== 'new'"
        v-model="authorityModel"
        :available-tools="availableTools"
        :readonly="!canSetAuthority"
      />
      <p v-else data-test="authority-new-note" class="text-xs text-muted">
        Save the agent first, then configure approval authority.
      </p>
    </section>
    <template #actions>
      <button
        v-if="canSetAuthority && participantId !== 'new'"
        v-show="section === 'Approval authority'"
        type="button"
        data-test="authority-save"
        :disabled="busy"
        class="self-start rounded bg-accent-soft px-3 py-1 text-xs text-accent"
        @click="saveAuthority"
      >
        Save authority
      </button>
      <button
        v-if="canSave"
        v-show="participantId === 'new' || section !== 'Approval authority'"
        type="button"
        data-test="agent-save"
        :disabled="busy"
        class="rounded bg-accent-soft px-3 py-1 font-medium text-accent"
        @click="save"
      >
        {{ participantId === 'new' ? 'Create agent' : 'Save changes' }}
      </button>
      <p
        v-if="
          canSetMiddleware &&
          middlewareErrors.length &&
          (participantId === 'new' || section !== 'Approval authority')
        "
        class="text-xs text-danger"
      >
        Fix the validation errors in Middleware to save changes.
      </p>
      <button
        v-if="canRetire && loaded && participantId !== 'new' && !loaded?.['protected']"
        type="button"
        data-test="agent-retire"
        :disabled="busy || participantId === auth.participantId.value"
        class="ml-auto rounded border border-line px-3 py-1 text-danger disabled:opacity-50"
        @click="retire"
      >
        {{ confirmingRetire ? 'Confirm retire' : 'Retire' }}
      </button>
    </template>
  </ParticipantEditorLayout>
</template>
