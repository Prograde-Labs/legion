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
import MiddlewareEditor from '../components/participants/MiddlewareEditor.vue';
import ParticipantDirectoryFields from '../components/participants/ParticipantDirectoryFields.vue';
import ParticipantEditorLayout from '../components/participants/ParticipantEditorLayout.vue';
import DefaultWorkspaceField from '../components/participants/DefaultWorkspaceField.vue';
import ApprovalAuthorityEditor from '../components/common/ApprovalAuthorityEditor.vue';
import type {
  MiddlewareDefinitionInfo,
  SkillInfo,
} from '../components/participants/middleware-ui-types.js';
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
const { participants } = useParticipants();

const middlewareErrors = ref<string[]>([]);
const canSetMiddleware = computed(() => toolAccess.can('set_participant_middleware') === 'auto');
const canSave = computed(() => {
  if (canSetMiddleware.value && middlewareErrors.value.length > 0) return false;
  return props.participantId === 'new'
    ? toolAccess.can('create_external_agent') === 'auto'
    : toolAccess.can('modify_external_agent') === 'auto';
});
const canRetire = computed(() => toolAccess.can('retire_agent') === 'auto');
const canSetAuthority = computed(() => toolAccess.can('set_approval_authority') === 'auto');

const name = ref('');
const adapter = ref('');
const adapterOptions = [
  { value: 'opencode', label: 'OpenCode' },
  { value: 'claude-code', label: 'Claude Code' },
];
const adapterChoices = computed(() => {
  const current = adapter.value.trim();
  if (current === '' || adapterOptions.some((option) => option.value === current)) {
    return adapterOptions;
  }
  return [...adapterOptions, { value: current, label: `${current} (current)` }];
});
const command = ref('');
const model = ref('');
const timeoutText = ref('');
const promptTemplate = ref('');
const approvalPromptTemplate = ref('');
const systemPrompt = ref('');
const systemPromptMode = ref<'append' | 'replace'>('append');
const mcpServerName = ref('');
const mcpInstructions = ref('');
const optionsText = ref('');
const workspaceRoot = ref('');
const defaultWorkspace = ref('');
const loadedWorkspace = ref('');
const overrides = ref<ToolOverride[]>([]);
const availableTools = ref<string[]>([]);
const toolParameters = ref<Record<string, JSONSchema>>({});
const directoryRoster = ref<BaseParticipant[] | null>(null);
const groups = ref<string[]>([]);
const contacts = ref<string[]>([]);
const contactGroups = ref<string[]>([]);
const restricted = ref(false);
const middleware = ref<MiddlewareInstanceConfig[]>([]);
const middlewareDefinitions = ref<MiddlewareDefinitionInfo[]>([]);
const skills = ref<SkillInfo[]>([]);
const credentialKeys = ref<string[]>([]);
const authorityModel = ref<{
  tools?: Record<string, boolean> | '*';
  participants?: string[] | '*';
} | null>(null);
const loaded = ref<Record<string, unknown> | null>(null);
const error = ref<string | null>(null);
const busy = ref(false);
const confirmingRetire = ref(false);
const section = ref('Profile');
const sections = [
  'Profile',
  'Harness',
  'Prompts & MCP',
  'Groups & contacts',
  'Tool policies',
  'Middleware',
  'Approval authority',
];

const PROMPT_VARIABLES = new Set([
  'message',
  'history',
  'senderId',
  'recipientId',
  'participantId',
  'conversationId',
  'replyTo',
]);
const APPROVAL_VARIABLES = new Set([
  'approvalDecisions',
  'history',
  'participantId',
  'conversationId',
]);

function templateVariables(template: string): string[] {
  const variables: string[] = [];
  for (const match of template.matchAll(/\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g)) {
    const value = match[1];
    if (!variables.includes(value)) variables.push(value);
  }
  return variables;
}

function validateTemplate(template: string, kind: 'prompt' | 'approval'): string | null {
  if (template.trim() === '') return null;
  const label = kind === 'prompt' ? 'Prompt template' : 'Approval prompt template';
  const variables = templateVariables(template);
  const required = kind === 'prompt' ? 'message' : 'approvalDecisions';
  if (!variables.includes(required)) {
    return `${label} must contain {{${required}}}.`;
  }
  const allowed = kind === 'prompt' ? PROMPT_VARIABLES : APPROVAL_VARIABLES;
  const unknown = variables.find((variable) => !allowed.has(variable));
  if (unknown) return `${label} contains unknown variable {{${unknown}}}.`;
  return null;
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'external'
  );
}

async function load(): Promise<void> {
  error.value = null;
  void execute<BaseParticipant[]>('list_participants', { status: 'all' })
    .then((roster) => {
      if (Array.isArray(roster)) directoryRoster.value = roster;
    })
    .catch(() => {});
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
    adapter.value = '';
    command.value = '';
    model.value = '';
    timeoutText.value = '';
    promptTemplate.value = '';
    approvalPromptTemplate.value = '';
    systemPrompt.value = '';
    systemPromptMode.value = 'append';
    mcpServerName.value = '';
    mcpInstructions.value = '';
    optionsText.value = '';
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
      const harness = (p['harness'] ?? {}) as Record<string, unknown>;
      adapter.value = String(harness['adapter'] ?? '');
      command.value = String(harness['command'] ?? '');
      model.value = String(harness['model'] ?? '');
      timeoutText.value =
        typeof harness['timeoutMs'] === 'number' ? String(harness['timeoutMs']) : '';
      promptTemplate.value = String(harness['promptTemplate'] ?? '');
      approvalPromptTemplate.value = String(harness['approvalPromptTemplate'] ?? '');
      systemPrompt.value = String(harness['systemPrompt'] ?? '');
      systemPromptMode.value = harness['systemPromptMode'] === 'replace' ? 'replace' : 'append';
      const mcp = (harness['mcp'] ?? {}) as Record<string, unknown>;
      mcpServerName.value = String(mcp['serverName'] ?? '');
      mcpInstructions.value = String(mcp['instructions'] ?? '');
      const options = harness['options'];
      optionsText.value =
        typeof options === 'object' && options !== null && !Array.isArray(options)
          ? Object.keys(options).length > 0
            ? JSON.stringify(options, null, 2)
            : ''
          : '';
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
  void execute<{ definitions: MiddlewareDefinitionInfo[] }>('list_middleware', {})
    .then(
      (data) =>
        (middlewareDefinitions.value = Array.isArray(data?.definitions) ? data.definitions : []),
    )
    .catch(() => {});
  void execute<{ skills: SkillInfo[] }>('list_skills', {})
    .then((data) => (skills.value = data.skills ?? []))
    .catch(() => {});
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

function buildHarnessPayload(): Record<string, unknown> {
  const adapterValue = adapter.value.trim();
  if (adapterValue === '') throw new Error('Adapter is required.');
  let timeoutMs: number | undefined;
  if (timeoutText.value.trim() !== '') {
    const input = timeoutText.value.trim();
    const parsed = Number(input);
    if (!/^[0-9]+$/.test(input) || !Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error('Timeout must be a positive whole number of milliseconds.');
    }
    timeoutMs = parsed;
  }
  const promptProblem = validateTemplate(promptTemplate.value, 'prompt');
  if (promptProblem) throw new Error(promptProblem);
  const approvalProblem = validateTemplate(approvalPromptTemplate.value, 'approval');
  if (approvalProblem) throw new Error(approvalProblem);
  if (adapterValue === 'opencode' && systemPrompt.value.trim() !== '') {
    throw new Error(
      'OpenCode does not support system prompt injection; leave System prompt empty for this adapter.',
    );
  }
  const mcpServer = mcpServerName.value.trim();
  if (mcpServer !== '' && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(mcpServer)) {
    throw new Error('MCP server name must match ^[A-Za-z0-9][A-Za-z0-9_-]*$.');
  }
  let options: Record<string, unknown> | undefined;
  if (optionsText.value.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(optionsText.value);
    } catch {
      throw new Error('Adapter options must be valid JSON.');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Adapter options must be a JSON object.');
    }
    options = parsed as Record<string, unknown>;
  }
  const hasSystemPrompt = systemPrompt.value.trim() !== '';
  const hasInstructions = mcpInstructions.value.trim() !== '';
  if (props.participantId === 'new') {
    return {
      adapter: adapterValue,
      ...(command.value.trim() ? { command: command.value.trim() } : {}),
      ...(model.value.trim() ? { model: model.value.trim() } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(promptTemplate.value.trim() ? { promptTemplate: promptTemplate.value } : {}),
      ...(approvalPromptTemplate.value.trim()
        ? { approvalPromptTemplate: approvalPromptTemplate.value }
        : {}),
      ...(hasSystemPrompt
        ? { systemPrompt: systemPrompt.value, systemPromptMode: systemPromptMode.value }
        : {}),
      ...(mcpServer !== '' || hasInstructions
        ? {
            mcp: {
              ...(mcpServer === '' ? {} : { serverName: mcpServer }),
              ...(hasInstructions ? { instructions: mcpInstructions.value } : {}),
            },
          }
        : {}),
      ...(options === undefined ? {} : { options }),
    };
  }
  return {
    adapter: adapterValue,
    command: command.value.trim() || null,
    model: model.value.trim() || null,
    timeoutMs: timeoutMs ?? null,
    promptTemplate: promptTemplate.value.trim() ? promptTemplate.value : null,
    approvalPromptTemplate: approvalPromptTemplate.value.trim()
      ? approvalPromptTemplate.value
      : null,
    systemPrompt: hasSystemPrompt ? systemPrompt.value : null,
    systemPromptMode: hasSystemPrompt ? systemPromptMode.value : null,
    mcp:
      mcpServer !== '' || hasInstructions
        ? {
            serverName: mcpServer || null,
            instructions: hasInstructions ? mcpInstructions.value : null,
          }
        : null,
    options: options ?? null,
  };
}

async function save(): Promise<void> {
  error.value = null;
  if (canSetMiddleware.value && middlewareErrors.value.length > 0) {
    error.value = 'Fix the validation errors in Middleware to save changes.';
    return;
  }
  let harness: Record<string, unknown>;
  try {
    harness = buildHarnessPayload();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    return;
  }
  busy.value = true;
  try {
    const directory = restricted.value
      ? { contacts: contacts.value, contactGroups: contactGroups.value }
      : props.participantId === 'new'
        ? {}
        : { contacts: null, contactGroups: null };
    if (props.participantId === 'new') {
      const result = await execute<{ id: string }>('create_external_agent', {
        id: slugify(name.value),
        name: name.value,
        harness,
        tools: toToolPolicies(overrides.value),
        workspaceRoot: workspaceRoot.value,
        ...(defaultWorkspace.value ? { defaultWorkspace: defaultWorkspace.value } : {}),
        groups: groups.value,
        ...directory,
      });
      if (canSetMiddleware.value) {
        await execute('set_participant_middleware', {
          participantId: result.id,
          middleware: middleware.value,
        });
      }
      emit('saved', result.id);
    } else {
      await execute('modify_external_agent', {
        id: props.participantId,
        name: name.value,
        harness,
        tools: toToolPolicies(overrides.value),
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
</script>

<template>
  <ParticipantEditorLayout
    v-model="section"
    :title="participantId === 'new' ? 'New external agent' : name || 'External agent'"
    :participant-id="participantId === 'new' ? undefined : participantId"
    :sections="sections"
    :error="error"
  >
    <section v-show="section === 'Profile'" aria-label="Profile" class="flex flex-col gap-4">
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Name</span>
        <input
          v-model="name"
          data-test="external-name"
          class="rounded border border-line bg-surface px-2 py-1"
        />
      </label>
      <DefaultWorkspaceField v-model="defaultWorkspace" :legacy-root="workspaceRoot" />
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Workspace root</span>
        <input
          v-model="workspaceRoot"
          data-test="external-workspace-root"
          placeholder="Inherit collective workspace root"
          class="rounded border border-line bg-surface px-2 py-1"
        />
        <span class="text-xs text-muted">
          Base directory for file and process tools. Absolute or relative to the collective root.
          Empty inherits the collective root.
        </span>
      </label>
    </section>

    <section v-show="section === 'Harness'" aria-label="Harness" class="flex flex-col gap-4">
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Adapter</span>
        <select
          v-model="adapter"
          data-test="external-adapter"
          class="rounded border border-line bg-surface px-2 py-1"
        >
          <option value="" disabled>Select an adapter</option>
          <option v-for="option in adapterChoices" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
        <span class="text-xs text-muted"> Harness adapter registered by the runtime. </span>
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Command</span>
        <input
          v-model="command"
          data-test="external-command"
          placeholder="Defaults to the adapter command"
          class="rounded border border-line bg-surface px-2 py-1"
        />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Model</span>
        <input
          v-model="model"
          data-test="external-model"
          placeholder="Harness default"
          class="rounded border border-line bg-surface px-2 py-1"
        />
        <span class="text-xs text-muted">
          Adapter-specific model id or alias; leave empty to use the harness default.
        </span>
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Timeout (ms)</span>
        <input
          v-model="timeoutText"
          type="text"
          inputmode="numeric"
          data-test="external-timeout"
          placeholder="Unset"
          class="rounded border border-line bg-surface px-2 py-1"
        />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">System prompt</span>
        <textarea
          v-model="systemPrompt"
          data-test="external-system-prompt"
          rows="5"
          placeholder="Optional; injected only by adapters that support system prompts"
          class="rounded border border-line bg-surface px-2 py-1"
        ></textarea>
        <span class="text-xs text-muted">
          Claude Code supports this via --append-system-prompt or --system-prompt. OpenCode
          currently rejects non-empty values.
        </span>
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">System prompt mode</span>
        <select
          v-model="systemPromptMode"
          data-test="external-system-prompt-mode"
          :disabled="systemPrompt.trim() === ''"
          class="rounded border border-line bg-surface px-2 py-1"
        >
          <option value="append">Append to harness default</option>
          <option value="replace">Replace harness default</option>
        </select>
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Adapter options (JSON)</span>
        <textarea
          v-model="optionsText"
          data-test="external-options"
          rows="5"
          placeholder='{ "extraArgs": [] }'
          class="rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
        ></textarea>
        <span class="text-xs text-muted">
          Non-secret adapter options. Claude Code accepts strictMcpConfig, allowedTools (false or
          string array), permissionMode (false or string), maxOutputBytes (positive integer), and
          extraArgs. OpenCode accepts maxOutputBytes (positive integer) and extraArgs.
        </span>
      </label>
    </section>

    <section
      v-show="section === 'Prompts & MCP'"
      aria-label="Prompts and MCP"
      class="flex flex-col gap-4"
    >
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Prompt template</span>
        <textarea
          v-model="promptTemplate"
          data-test="external-prompt-template"
          rows="5"
          placeholder="{{message}}"
          class="rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
        ></textarea>
        <span class="text-xs text-muted">
          Default: incoming content verbatim. Optional variables:
          <code v-pre>{{ history }}</code
          >, <code v-pre>{{ senderId }}</code
          >, <code v-pre>{{ recipientId }}</code
          >, <code v-pre>{{ participantId }}</code
          >, <code v-pre>{{ conversationId }}</code
          >, <code v-pre>{{ replyTo }}</code
          >. Leave empty for the default.
        </span>
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Approval prompt template</span>
        <textarea
          v-model="approvalPromptTemplate"
          data-test="external-approval-prompt-template"
          rows="4"
          placeholder="{{approvalDecisions}}"
          class="rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
        ></textarea>
        <span class="text-xs text-muted">
          Default: minimal approval decisions block. Supports
          <code v-pre>{{ approvalDecisions }}</code
          >, <code v-pre>{{ history }}</code
          >, <code v-pre>{{ participantId }}</code
          >, and <code v-pre>{{ conversationId }}</code
          >.
        </span>
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">MCP server name</span>
        <input
          v-model="mcpServerName"
          data-test="external-mcp-server-name"
          placeholder="legion"
          class="rounded border border-line bg-surface px-2 py-1"
        />
        <span class="text-xs text-muted">
          Name used by the harness for the Legion MCP server. Defaults to legion.
        </span>
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">MCP instructions</span>
        <textarea
          v-model="mcpInstructions"
          data-test="external-mcp-instructions"
          rows="4"
          placeholder="Optional MCP server instructions (omitted by default)"
          class="rounded border border-line bg-surface px-2 py-1"
        ></textarea>
        <span class="text-xs text-muted">
          Sent as MCP server instructions when non-empty; leave empty to omit them.
        </span>
      </label>
    </section>

    <section
      v-show="section === 'Groups & contacts'"
      aria-label="Groups and contacts"
      class="space-y-3"
    >
      <p class="text-sm text-muted">
        Manage group membership and who this external agent can contact.
      </p>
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
        Choose which tool requests this external agent can approve. These settings are saved
        separately.
      </p>
      <ApprovalAuthorityEditor
        v-if="participantId !== 'new'"
        v-model="authorityModel"
        :available-tools="availableTools"
        :readonly="!canSetAuthority"
      />
      <p v-else data-test="authority-new-note" class="text-xs text-muted">
        Save the external agent first, then configure approval authority.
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
        data-test="external-save"
        :disabled="busy"
        class="rounded bg-accent-soft px-3 py-1 font-medium text-accent"
        @click="save"
      >
        {{ participantId === 'new' ? 'Create external agent' : 'Save changes' }}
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
        data-test="external-retire"
        :disabled="busy || participantId === auth.participantId.value"
        class="ml-auto rounded border border-line px-3 py-1 text-danger disabled:opacity-50"
        @click="retire"
      >
        {{ confirmingRetire ? 'Confirm retire' : 'Retire' }}
      </button>
    </template>
  </ParticipantEditorLayout>
</template>
