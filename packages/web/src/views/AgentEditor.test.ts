import { describe, expect, it, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import AgentEditor from './AgentEditor.vue';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useParticipants } from '../composables/useParticipants.js';
import { useAuth } from '../composables/useAuth.js';

vi.mock('../composables/useToolAccess.js', () => ({ useToolAccess: vi.fn() }));

function mockCan(can: (tool: string) => 'auto' | 'requires_approval' | 'hidden'): void {
  vi.mocked(useToolAccess).mockReturnValue({ can } as never);
}

const AGENT = {
  id: 'agent-a',
  name: 'Agent A',
  type: 'agent',
  status: 'active',
  tools: {},
  model: { model: 'gpt-4o' },
  systemPrompt: 'x',
  maxIterations: 20,
};

// One builtin:skills instance (renders SkillsSelector) and one schema-driven
// instance whose credential field is required (renders credential-key options
// and reports a validation error while empty).
const MIDDLEWARE_DEFINITIONS = [
  {
    type: 'builtin:skills',
    displayName: 'Skills',
    defaultFailureMode: 'open',
    configSchema: {
      type: 'object',
      properties: { skills: { type: 'array', items: { type: 'string' } } },
    },
    source: 'builtin',
  },
  {
    type: 'workspace:telegram',
    displayName: 'Telegram',
    defaultFailureMode: 'closed',
    configSchema: {
      type: 'object',
      properties: {
        botToken: { type: 'string', title: 'Bot token', format: 'credential-reference' },
      },
      required: ['botToken'],
    },
    source: 'workspace',
  },
];

const MIDDLEWARE = [
  { id: 'skills-1', type: 'builtin:skills', config: { skills: [] } },
  { id: 'telegram-1', type: 'workspace:telegram', config: {} },
];

function toolResponse(_tool: string, data: unknown): Response {
  return new Response(JSON.stringify({ result: { status: 'success', data } }), { status: 200 });
}

function stubFetch(agent: Record<string, unknown> = AGENT): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.tool === 'get_participant') return toolResponse('get_participant', agent);
    if (body.tool === 'list_tools')
      return toolResponse('list_tools', { tools: ['communicate', 'file_read'], callerPolicy: {} });
    if (body.tool === 'list_models')
      return toolResponse('list_models', [
        { provider: 'openai', model: { id: 'gpt-4o', name: 'GPT-4o' } },
      ]);
    if (body.tool === 'list_middleware')
      return toolResponse('list_middleware', { definitions: [] });
    return toolResponse(body.tool, {});
  });
}

function seedToken(): void {
  localStorage.setItem('legion-token', 'tok');
  localStorage.setItem('legion-expires-at', String(Math.floor(Date.now() / 1000) + 3600));
}

describe('AgentEditor', () => {
  beforeEach(() => {
    mockCan(() => 'auto');
    localStorage.clear();
    vi.unstubAllGlobals();
    useParticipants().__resetForTests();
    seedToken();
  });

  it('prefills fields from get_participant', async () => {
    vi.stubGlobal('fetch', stubFetch());
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-name"]').element as HTMLInputElement).value).toBe(
        'Agent A',
      ),
    );
    expect(wrapper.find('[data-test="agent-system-prompt"]').element.textContent).toContain('x');
  });

  it.each([
    { maxIterations: 200, runtimeConfig: { maxIterations: 5 }, expected: 200 },
    { maxIterations: undefined, runtimeConfig: { maxIterations: 5 }, expected: 5 },
    { maxIterations: '', runtimeConfig: { maxIterations: 5 }, expected: 5 },
    { maxIterations: 2.5, runtimeConfig: { maxIterations: 0 }, expected: 20 },
  ])(
    'shows the effective limit $expected and saves edits to maxIterations',
    async ({ expected, ...settings }) => {
      const fetchMock = stubFetch({ ...AGENT, ...settings });
      vi.stubGlobal('fetch', fetchMock);
      const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
      const input = wrapper.get<HTMLInputElement>('[data-test="agent-max-iterations"]');
      await flushPromises();
      expect(input.element.value).toBe(String(expected));
      await input.setValue('42');
      await wrapper.get('[data-test="agent-save"]').trigger('click');
      await vi.waitFor(() => {
        const calls = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
        expect(calls).toContainEqual(
          expect.objectContaining({
            tool: 'modify_agent',
            args: expect.objectContaining({ maxIterations: 42 }),
          }),
        );
      });
    },
  );

  it.each(['', '   ', '0', '-1', '2.5', '2.0000000000000001', '9007199254740992', '４２', '1e2'])(
    'rejects invalid iteration input %j without writing or losing edits',
    async (invalid) => {
      const fetchMock = stubFetch();
      vi.stubGlobal('fetch', fetchMock);
      const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
      await flushPromises();
      const input = wrapper.get<HTMLInputElement>('[data-test="agent-max-iterations"]');
      const name = wrapper.get<HTMLInputElement>('[data-test="agent-name"]');
      await name.setValue('Renamed');
      await input.setValue(invalid);
      fetchMock.mockClear();
      await wrapper.get('[data-test="agent-save"]').trigger('click');
      await flushPromises();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(wrapper.emitted('saved')).toBeUndefined();
      expect(wrapper.get('[data-test="editor-error"]').text()).toContain('Max iterations');
      expect(input.element.value).toBe(invalid);
      expect(name.element.value).toBe('Renamed');
    },
  );

  it.each([
    { participantId: 'agent-a', tool: 'modify_agent' },
    { participantId: 'new', tool: 'create_agent' },
  ])(
    'clears iteration validation on a corrected $tool submission',
    async ({ participantId, tool }) => {
      const fetchMock = stubFetch();
      vi.stubGlobal('fetch', fetchMock);
      const wrapper = mount(AgentEditor, { props: { participantId } });
      await flushPromises();
      await wrapper.get('[data-test="agent-name"]').setValue('Edited Agent');
      if (participantId === 'new') {
        await wrapper.get('[data-test="agent-model"]').trigger('focus');
        await wrapper.get('[role="option"]').trigger('click');
      }
      const input = wrapper.get('[data-test="agent-max-iterations"]');
      await input.setValue('2.5');
      fetchMock.mockClear();
      await wrapper.get('[data-test="agent-save"]').trigger('click');
      await flushPromises();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(wrapper.get('[data-test="editor-error"]').text()).toContain('Max iterations');

      await input.setValue(' 42 ');
      await wrapper.get('[data-test="agent-save"]').trigger('click');
      expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(false);
      await flushPromises();
      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toContainEqual(
        expect.objectContaining({
          tool,
          args: expect.objectContaining({ maxIterations: 42, name: 'Edited Agent' }),
        }),
      );
      expect(wrapper.emitted('saved')).toHaveLength(1);
    },
  );

  it('clears iteration validation when switching participants', async () => {
    vi.stubGlobal('fetch', stubFetch({ ...AGENT, maxIterations: 42 }));
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await flushPromises();
    const input = wrapper.get<HTMLInputElement>('[data-test="agent-max-iterations"]');
    await input.setValue('0');
    await wrapper.get('[data-test="agent-save"]').trigger('click');
    expect(wrapper.get('[data-test="editor-error"]').text()).toContain('Max iterations');

    vi.stubGlobal('fetch', stubFetch({ ...AGENT, id: 'agent-b', maxIterations: 75 }));
    await wrapper.setProps({ participantId: 'agent-b' });
    await flushPromises();
    expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(false);
    expect(input.element.value).toBe('75');
  });

  it('hydrates name, system prompt and tool override policies for an existing agent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', {
            ...AGENT,
            systemPrompt: 'You are helpful.',
            maxIterations: 25,
            model: { model: 'GLM-5.3-Flash-EXL3' },
            tools: { communicate: 'auto', file_read: 'requires_approval' },
          });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', {
            tools: ['communicate', 'file_read', 'list_tools'],
            callerPolicy: {},
          });
        if (body.tool === 'list_models')
          return toolResponse('list_models', [
            { provider: 'openai', model: { id: 'gpt-4o', name: 'GPT-4o' } },
          ]);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: [] });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-name"]').element as HTMLInputElement).value).toBe(
        'Agent A',
      ),
    );
    expect(
      (wrapper.find('[data-test="agent-system-prompt"]').element as HTMLTextAreaElement).value,
    ).toBe('You are helpful.');
    // Every tool from get_participant's map plus the full list_tools roster renders
    // as an override row; hydrated policies start enabled.
    const rows = wrapper.findAll('[data-tool-row]');
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const checked = rows.filter(
      (r) => (r.find('input[type="checkbox"]').element as HTMLInputElement).checked,
    );
    expect(checked.length).toBe(2);
    expect(rows[1].text()).toContain('file_read');
    expect(rows[1].text()).toContain('require approval');
  });

  it('keeps an unlisted model visible and saves the ID chosen by catalog search', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', {
            ...AGENT,
            model: { model: 'legacy-model' },
          });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: ['communicate'], callerPolicy: {} });
        if (body.tool === 'list_models')
          return toolResponse('list_models', [
            {
              provider: 'local',
              model: { id: 'DeepSeek-V4.1-Flash-1017', name: 'DeepSeek V4.1 Flash' },
            },
          ]);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: [] });
        if (body.tool === 'modify_agent') return toolResponse('modify_agent', { id: 'agent-a' });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect(wrapper.get('[data-test="agent-model"]').attributes('role')).toBe('combobox'),
    );
    const picker = wrapper.get<HTMLInputElement>('[data-test="agent-model"]');
    expect(picker.element.value).toBe('legacy-model');
    await picker.setValue('local deepseek-v4');
    expect(wrapper.get('[role="option"]').text()).toContain('DeepSeek-V4.1-Flash-1017');
    await wrapper.get('[role="option"]').trigger('click');
    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await flushPromises();
    const saveCall = (vi.mocked(fetch).mock.calls as Array<[string, RequestInit]>).find(
      ([, init]) => JSON.parse(String(init?.body)).tool === 'modify_agent',
    );
    expect(JSON.parse(String(saveCall?.[1].body)).args.model).toEqual({
      model: 'DeepSeek-V4.1-Flash-1017',
    });
  });

  it('loads model options and middleware definitions for a new agent', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        calls.push(body.tool);
        if (body.tool === 'list_models')
          return toolResponse('list_models', [
            { provider: 'openai', model: { id: 'gpt-4o', name: 'GPT-4o' } },
          ]);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: MIDDLEWARE_DEFINITIONS });
        if (body.tool === 'list_skills') return toolResponse('list_skills', { skills: [] });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: ['communicate'], callerPolicy: {} });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'new' } });
    // New agents previously returned before the convenience fetches, leaving a
    // free-text model field and no middleware picker.
    await vi.waitFor(() =>
      expect(wrapper.get('[data-test="agent-model"]').attributes('role')).toBe('combobox'),
    );
    await wrapper.get('[data-test="agent-model"]').trigger('focus');
    expect(wrapper.get('[role="option"]').text()).toContain('gpt-4o');
    expect(calls).toContain('list_middleware');
    expect(calls).toContain('list_skills');
    // Credential keys remain gated to an existing participant.
    expect(calls).not.toContain('list_secrets');
  });

  it('requires a loaded model selection before saving a new agent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'list_models')
          return toolResponse('list_models', [
            { provider: 'openai', model: { id: 'gpt-4o', name: 'GPT-4o' } },
          ]);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: [] });
        if (body.tool === 'list_skills') return toolResponse('list_skills', { skills: [] });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: ['communicate'], callerPolicy: {} });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'new' } });
    await vi.waitFor(() =>
      expect(wrapper.get('[data-test="agent-model"]').attributes('role')).toBe('combobox'),
    );
    expect(wrapper.find('[data-test="agent-save"]').exists()).toBe(false);
    await wrapper.find('[data-test="agent-model"]').setValue('gpt-4o');
    expect(wrapper.find('[data-test="agent-save"]').exists()).toBe(false);
    await wrapper.get('[role="option"]').trigger('click');
    await vi.waitFor(() => expect(wrapper.find('[data-test="agent-save"]').exists()).toBe(true));
  });

  it('shows a friendly message when get_participant is denied', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return new Response(JSON.stringify({ result: { status: 'error', error: 'hidden' } }), {
            status: 200,
          });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: ['communicate'], callerPolicy: {} });
        if (body.tool === 'list_models') return toolResponse('list_models', []);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: [] });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(true));
    const banner = wrapper.find('[data-test="editor-error"]').text();
    expect(banner).not.toContain('hidden');
    expect(banner).toContain('access');
  });

  it('save on an existing agent calls modify_agent with edited fields', async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-name"]').element as HTMLInputElement).value).toBe(
        'Agent A',
      ),
    );
    await wrapper.find('[data-test="agent-name"]').setValue('Renamed');
    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) => JSON.parse(String(c[1]?.body)).tool === 'modify_agent',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]?.body)).args.name).toBe('Renamed');
    });
  });

  it('loads, edits, and clears the workspace root', async () => {
    const baseFetch = stubFetch() as unknown as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.tool === 'get_participant') {
        return toolResponse('get_participant', { ...AGENT, workspaceRoot: 'projects/a' });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect(
        (wrapper.find('[data-test="agent-workspace-root"]').element as HTMLInputElement).value,
      ).toBe('projects/a'),
    );
    await wrapper.find('[data-test="agent-workspace-root"]').setValue('');
    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) => JSON.parse(String(c[1]?.body)).tool === 'modify_agent',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]?.body)).args.workspaceRoot).toBe('');
    });
  });

  it('loads and saves participant directory fields', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', {
            ...AGENT,
            groups: ['eng'],
            contacts: ['operator'],
            contactGroups: ['ops'],
          });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', {
            tools: ['communicate'],
            callerPolicy: {},
            parameters: {},
          });
        if (body.tool === 'list_models')
          return toolResponse('list_models', [
            { provider: 'openai', model: { id: 'gpt-4o', name: 'GPT-4o' } },
          ]);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: [] });
        if (body.tool === 'modify_agent') return toolResponse('modify_agent', { id: 'agent-a' });
        return toolResponse(body.tool, {});
      }),
    );
    mockCan(() => 'auto');
    useParticipants().__setParticipantsForTests([
      { id: 'agent-a', name: 'Agent A', type: 'agent', tools: {} },
    ] as never);
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await flushPromises();

    expect(wrapper.get('ul[aria-label="Group membership"]').text()).toContain('eng');
    expect(wrapper.get('ul[aria-label="Outbound groups"]').text()).toContain('ops');

    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await flushPromises();
    const call = (vi.mocked(fetch).mock.calls as Array<[string, RequestInit]>).find(
      ([, init]) => JSON.parse(String(init.body)).tool === 'modify_agent',
    );
    const args = JSON.parse(String(call?.[1].body)).args;
    expect(args.groups).toEqual(['eng']);
    expect(args.contacts).toEqual(['operator']);
    expect(args.contactGroups).toEqual(['ops']);
  });

  it('clears directory fields to open when the restriction toggle is off', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', {
            ...AGENT,
            contacts: ['operator'],
            contactGroups: ['ops'],
          });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', {
            tools: ['communicate'],
            callerPolicy: {},
            parameters: {},
          });
        if (body.tool === 'list_models')
          return toolResponse('list_models', [
            { provider: 'openai', model: { id: 'gpt-4o', name: 'GPT-4o' } },
          ]);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: [] });
        return toolResponse(body.tool, {});
      }),
    );
    mockCan(() => 'auto');
    useParticipants().__setParticipantsForTests([]);
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await flushPromises();

    await wrapper.find('[data-test="restrict-toggle"]').setValue(false);
    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await flushPromises();
    const call = (vi.mocked(fetch).mock.calls as Array<[string, RequestInit]>).find(
      ([, init]) => JSON.parse(String(init.body)).tool === 'modify_agent',
    );
    const args = JSON.parse(String(call?.[1].body)).args;
    expect(args.contacts).toBeNull();
    expect(args.contactGroups).toBeNull();
  });

  it('save on new calls create_agent', async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(AgentEditor, { props: { participantId: 'new' } });
    await wrapper.find('[data-test="agent-name"]').setValue('Fresh Agent');
    // New agents skip load(), so the model field stays a free-text input.
    await wrapper.find('[data-test="agent-model"]').setValue('gpt-4o');
    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) => JSON.parse(String(c[1]?.body)).tool === 'create_agent',
      );
      expect(call).toBeDefined();
    });
  });

  it('save sends middleware via set_participant_middleware (modify_agent has no middleware param)', async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-name"]').element as HTMLInputElement).value).toBe(
        'Agent A',
      ),
    );
    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) => JSON.parse(String(c[1]?.body)).tool === 'set_participant_middleware',
      );
      expect(call).toBeDefined();
      const args = JSON.parse(String(call![1]?.body)).args;
      expect(args.participantId).toBe('agent-a');
      expect(Array.isArray(args.middleware)).toBe(true);
    });
  });

  it('skips middleware save when the caller lacks set_participant_middleware', async () => {
    mockCan((tool) => (tool === 'modify_agent' ? 'auto' : 'hidden'));
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        calls.push(body.tool);
        if (body.tool === 'get_participant') return toolResponse('get_participant', AGENT);
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: [], callerPolicy: {} });
        if (body.tool === 'list_models') return toolResponse('list_models', []);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: [] });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-model"]').element as HTMLInputElement).value).toBe(
        'gpt-4o',
      ),
    );
    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await flushPromises();
    expect(calls).toContain('modify_agent');
    expect(calls).not.toContain('set_participant_middleware');
    expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(false);
  });

  it('skips middleware save on create when the caller lacks set_participant_middleware', async () => {
    mockCan((tool) => (tool === 'create_agent' ? 'auto' : 'hidden'));
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        calls.push(body.tool);
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'new' } });
    await wrapper.find('[data-test="agent-name"]').setValue('Fresh Agent');
    await wrapper.find('[data-test="agent-model"]').setValue('gpt-4o');
    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await flushPromises();
    expect(calls).toContain('create_agent');
    expect(calls).not.toContain('set_participant_middleware');
    expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(false);
  });

  it('notes that middleware is preserved when it cannot be saved', async () => {
    mockCan((tool) => (tool === 'modify_agent' ? 'auto' : 'hidden'));
    vi.stubGlobal('fetch', stubFetch());
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-model"]').element as HTMLInputElement).value).toBe(
        'GPT-4o',
      ),
    );
    const note = wrapper.find('[data-test="middleware-readonly"]');
    expect(note.exists()).toBe(true);
    expect(note.text()).toContain('preserved');
  });

  it('hydrates skills and credential keys for middleware editing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', { ...AGENT, middleware: MIDDLEWARE });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: [], callerPolicy: {} });
        if (body.tool === 'list_models') return toolResponse('list_models', []);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: MIDDLEWARE_DEFINITIONS });
        if (body.tool === 'list_skills')
          return toolResponse('list_skills', {
            skills: [
              {
                name: 'brainstorming',
                description: 'Brainstorm',
                scope: 'global',
                location: '/skills/brainstorming/SKILL.md',
                baseDirectory: '/skills/brainstorming',
              },
            ],
            diagnostics: [],
          });
        if (body.tool === 'list_secrets')
          return toolResponse('list_secrets', {
            participantId: 'agent-a',
            keys: ['telegram-bot/x'],
          });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect(wrapper.find('[data-skill-option="brainstorming"]').exists()).toBe(true),
    );
    const credentialOptions = wrapper
      .find('[data-field="botToken"]')
      .findAll('option')
      .map((option) => option.text());
    expect(credentialOptions).toContain('telegram-bot/x');
  });

  it('does not fail the editor when list_secrets is denied for another participant', async () => {
    // list_secrets is self-or-operator only: an editor opened by a non-operator
    // for another participant gets a tool error, which must stay silent here.
    // The credential field is optional so save stays available, and it must show
    // no key options because `credentialKeys` stayed empty.
    const definitions = [
      {
        type: 'workspace:webhook',
        displayName: 'Webhook',
        defaultFailureMode: 'closed',
        configSchema: {
          type: 'object',
          properties: {
            token: { type: 'string', title: 'Token', format: 'credential-reference' },
          },
        },
        source: 'workspace',
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', {
            ...AGENT,
            middleware: [{ id: 'webhook-1', type: 'workspace:webhook', config: {} }],
          });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: [], callerPolicy: {} });
        if (body.tool === 'list_models') return toolResponse('list_models', []);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions });
        if (body.tool === 'list_skills') return toolResponse('list_skills', { skills: [] });
        if (body.tool === 'list_secrets')
          return new Response(
            JSON.stringify({
              result: {
                status: 'error',
                error: 'Only an operator can manage another participant secrets',
              },
            }),
            { status: 200 },
          );
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-model"]').element as HTMLInputElement).value).toBe(
        'gpt-4o',
      ),
    );
    await vi.waitFor(() => expect(wrapper.find('[data-field="token"]').exists()).toBe(true));
    await flushPromises();
    expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="agent-save"]').exists()).toBe(true);
    expect(
      wrapper
        .find('[data-field="token"]')
        .findAll('option')
        .map((option) => option.text()),
    ).toEqual(['Select credential...']);
  });

  it('blocks save while middleware config fails validation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', {
            ...AGENT,
            middleware: [{ id: 'telegram-1', type: 'workspace:telegram', config: {} }],
          });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: [], callerPolicy: {} });
        if (body.tool === 'list_models') return toolResponse('list_models', []);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: MIDDLEWARE_DEFINITIONS });
        if (body.tool === 'list_skills') return toolResponse('list_skills', { skills: [] });
        if (body.tool === 'list_secrets')
          return toolResponse('list_secrets', { keys: ['telegram-bot/x'] });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-model"]').element as HTMLInputElement).value).toBe(
        'gpt-4o',
      ),
    );
    await vi.waitFor(() => expect(wrapper.text()).toContain('Bot token is required'));
    expect(wrapper.find('[data-test="agent-save"]').exists()).toBe(false);
    // Fixing the field clears the validation error and re-enables save.
    await wrapper.find('[data-field="botToken"]').setValue('telegram-bot/x');
    await vi.waitFor(() => expect(wrapper.find('[data-test="agent-save"]').exists()).toBe(true));
  });

  it('keeps save available for invalid middleware the caller cannot change', async () => {
    mockCan((tool) => (tool === 'modify_agent' ? 'auto' : 'hidden'));
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', {
            ...AGENT,
            middleware: [{ id: 'telegram-1', type: 'workspace:telegram', config: {} }],
          });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: [], callerPolicy: {} });
        if (body.tool === 'list_models') return toolResponse('list_models', []);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: MIDDLEWARE_DEFINITIONS });
        if (body.tool === 'list_skills') return toolResponse('list_skills', { skills: [] });
        if (body.tool === 'list_secrets') return toolResponse('list_secrets', { keys: [] });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-model"]').element as HTMLInputElement).value).toBe(
        'gpt-4o',
      ),
    );
    await vi.waitFor(() => expect(wrapper.text()).toContain('Bot token is required'));
    // Middleware cannot be written by this caller, so its invalid config is
    // preserved rather than dead-ending the agent edit.
    expect(wrapper.find('[data-test="agent-save"]').exists()).toBe(true);
  });

  it('preserves authority participants through load, edit and save', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.tool === 'get_participant')
        return toolResponse('get_participant', {
          ...AGENT,
          approvalAuthority: { tools: { communicate: true }, participants: ['agent-a'] },
        });
      if (body.tool === 'list_tools')
        return toolResponse('list_tools', {
          tools: ['communicate', 'file_read'],
          callerPolicy: {},
        });
      if (body.tool === 'list_models') return toolResponse('list_models', []);
      if (body.tool === 'list_middleware')
        return toolResponse('list_middleware', { definitions: [] });
      if (body.tool === 'list_skills') return toolResponse('list_skills', { skills: [] });
      if (body.tool === 'list_secrets') return toolResponse('list_secrets', { keys: [] });
      return toolResponse(body.tool, {});
    });
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await flushPromises();
    expect(wrapper.get('ul[aria-label="Approvable tools"]').text()).toContain('communicate');
    await wrapper.get('input[aria-label="Approvable tools"]').setValue('file_read');
    await wrapper.get('[role="option"]').trigger('click');
    await wrapper.find('[data-test="authority-save"]').trigger('click');
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([, init]) => JSON.parse(String(init?.body)).tool === 'set_approval_authority',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]?.body)).args.authority).toEqual({
        tools: { communicate: true, file_read: true },
        participants: ['agent-a'],
      });
    });
  });

  it('hides the authority editor and save button for a new agent', async () => {
    vi.stubGlobal('fetch', stubFetch());
    const wrapper = mount(AgentEditor, { props: { participantId: 'new' } });
    await flushPromises();
    // The caller may set authority, but a participant does not exist yet, so
    // the editor would silently drop any configured authority.
    expect(wrapper.find('[data-test="authority-save"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="wildcard"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="authority-new-note"]').text()).toContain(
      'Save the agent first',
    );
  });

  it('retire hidden for protected participants', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', { ...AGENT, protected: true });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: [], callerPolicy: {} });
        if (body.tool === 'list_models') return toolResponse('list_models', []);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: [] });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() => wrapper.find('[data-test="agent-name"]').exists());
    expect(wrapper.find('[data-test="agent-retire"]').exists()).toBe(false);
  });

  it('saves the tools arg and renders policies editable for a non-operator', async () => {
    useParticipants().__setParticipantsForTests([
      { id: 'user-1', name: 'User', type: 'user', status: 'active', tools: {}, operator: false },
    ] as never);
    useAuth().participantId.value = 'user-1';
    mockCan((t) =>
      t === 'modify_agent' ||
      t === 'get_participant' ||
      t === 'list_tools' ||
      t === 'list_models' ||
      t === 'list_middleware' ||
      t === 'list_skills'
        ? 'auto'
        : 'hidden',
    );
    const fetchMock = stubFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-name"]').element as HTMLInputElement).value).toBe(
        'Agent A',
      ),
    );
    await vi.waitFor(() => expect(wrapper.find('[data-tool-row]').exists()).toBe(true));

    // Tool-policy management is authorized by the caller's own tool policy, so
    // the editor is editable and the save payload carries the tools map.
    expect(wrapper.find('[data-test="tools-readonly"]').exists()).toBe(false);
    for (const checkbox of wrapper.findAll('[data-tool-row] input')) {
      expect((checkbox.element as HTMLInputElement).disabled).toBe(false);
    }

    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([, init]) => JSON.parse(String(init?.body)).tool === 'modify_agent',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]?.body)).args.tools).toEqual({});
    });
    expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(false);
  });

  it('hides save/retire/authority affordances without the matching tool access', async () => {
    mockCan((t) => (t === 'get_participant' || t === 'list_tools' ? 'auto' : 'hidden'));
    vi.stubGlobal('fetch', stubFetch());
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() => wrapper.find('[data-test="agent-name"]').exists());
    expect(wrapper.find('[data-test="agent-save"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="agent-retire"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="authority-save"]').exists()).toBe(false);
  });

  it('saves the object policy form when a scope is present', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'get_participant')
          return toolResponse('get_participant', {
            ...AGENT,
            tools: {
              file_write: { policy: 'auto', scope: { path: { pathPrefix: 'work' } } },
            },
          });
        if (body.tool === 'list_tools')
          return toolResponse('list_tools', { tools: ['file_write'], callerPolicy: {} });
        if (body.tool === 'list_models')
          return toolResponse('list_models', [
            { provider: 'openai', model: { id: 'gpt-4o', name: 'GPT-4o' } },
          ]);
        if (body.tool === 'list_middleware')
          return toolResponse('list_middleware', { definitions: [] });
        if (body.tool === 'modify_agent') return toolResponse('modify_agent', { id: 'agent-a' });
        return toolResponse(body.tool, {});
      }),
    );
    // Save always carries the tools map now that policy management is not
    // operator-gated; seed the caller identity for the object-form path.
    useAuth().participantId.value = 'operator';
    useParticipants().__setParticipantsForTests([
      {
        id: 'operator',
        name: 'Operator',
        type: 'user',
        status: 'active',
        tools: {},
        operator: true,
      } as never,
    ]);
    const wrapper = mount(AgentEditor, { props: { participantId: 'agent-a' } });
    await vi.waitFor(() =>
      expect((wrapper.find('[data-test="agent-name"]').element as HTMLInputElement).value).toBe(
        'Agent A',
      ),
    );
    await wrapper.find('[data-test="agent-save"]').trigger('click');
    await flushPromises();
    const saveCall = (vi.mocked(fetch).mock.calls as Array<[string, RequestInit]>).find(
      ([, init]) => JSON.parse(String(init?.body)).tool === 'modify_agent',
    );
    expect(JSON.parse(String(saveCall?.[1].body)).args.tools).toEqual({
      file_write: { policy: 'auto', scope: { path: { pathPrefix: 'work' } } },
    });
  });
});
