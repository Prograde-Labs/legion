import { describe, expect, it, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ExternalEditor from './ExternalEditor.vue';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useParticipants } from '../composables/useParticipants.js';
import { useAuth } from '../composables/useAuth.js';

vi.mock('../composables/useToolAccess.js', () => ({ useToolAccess: vi.fn() }));

function mockCan(can: (tool: string) => 'auto' | 'requires_approval' | 'hidden'): void {
  vi.mocked(useToolAccess).mockReturnValue({ can } as never);
}

const EXTERNAL = {
  id: 'ext-a',
  name: 'External A',
  type: 'external',
  status: 'active',
  tools: { communicate: 'auto' },
  workspaceRoot: 'projects/ext',
  harness: {
    adapter: 'claude-code',
    command: '/usr/local/bin/claude',
    model: 'sonnet',
    timeoutMs: 1800000,
    promptTemplate: '{{history}}\n---\n{{message}}',
    approvalPromptTemplate: 'Decision:\n{{approvalDecisions}}',
    systemPrompt: 'Be concise.',
    systemPromptMode: 'replace',
    mcp: { serverName: 'tools', instructions: 'Use tools carefully.' },
    options: { strictMcpConfig: false, allowedTools: ['Bash'], extraArgs: ['--flag'] },
  },
};

function toolResponse(_tool: string, data: unknown): Response {
  return new Response(JSON.stringify({ result: { status: 'success', data } }), { status: 200 });
}

function stubFetch(
  participant: Record<string, unknown> = EXTERNAL,
  overrides: Record<string, unknown> = {},
): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.tool === 'get_participant') return toolResponse('get_participant', participant);
    if (body.tool === 'list_participants') return toolResponse('list_participants', []);
    if (body.tool === 'list_secrets')
      return toolResponse('list_secrets', { participantId: EXTERNAL.id, keys: [] });
    if (body.tool === 'list_tools')
      return toolResponse('list_tools', {
        tools: ['communicate', 'file_read'],
        callerPolicy: {},
      });
    if (body.tool === 'list_middleware')
      return toolResponse('list_middleware', { definitions: [] });
    if (body.tool === 'list_skills') return toolResponse('list_skills', { skills: [] });
    if (body.tool === 'create_external_agent')
      return toolResponse('create_external_agent', { id: 'external-a' });
    return toolResponse(body.tool, overrides[body.tool] ?? {});
  });
}

function seedAuth(): void {
  localStorage.setItem('legion-token', 'tok');
  localStorage.setItem('legion-expires-at', String(Math.floor(Date.now() / 1000) + 3600));
  localStorage.setItem('legion-participant-id', 'operator');
  useAuth().participantId.value = 'operator';
}

function inputValue(wrapper: ReturnType<typeof mount>, selector: string): string {
  return (wrapper.find(selector).element as HTMLInputElement | HTMLTextAreaElement).value;
}

describe('ExternalEditor', () => {
  beforeEach(() => {
    mockCan(() => 'auto');
    localStorage.clear();
    vi.unstubAllGlobals();
    seedAuth();
    useParticipants().__resetForTests();
  });

  it('prefills harness, prompt, system prompt, and MCP settings', async () => {
    vi.stubGlobal('fetch', stubFetch());
    const wrapper = mount(ExternalEditor, { props: { participantId: 'ext-a' } });
    await vi.waitFor(() =>
      expect(inputValue(wrapper, '[data-test="external-name"]')).toBe('External A'),
    );
    expect(inputValue(wrapper, '[data-test="external-adapter"]')).toBe('claude-code');
    expect(inputValue(wrapper, '[data-test="external-command"]')).toBe('/usr/local/bin/claude');
    expect(inputValue(wrapper, '[data-test="external-model"]')).toBe('sonnet');
    expect(inputValue(wrapper, '[data-test="external-timeout"]')).toBe('1800000');
    expect(inputValue(wrapper, '[data-test="external-prompt-template"]')).toBe(
      '{{history}}\n---\n{{message}}',
    );
    expect(inputValue(wrapper, '[data-test="external-approval-prompt-template"]')).toBe(
      'Decision:\n{{approvalDecisions}}',
    );
    expect(inputValue(wrapper, '[data-test="external-system-prompt"]')).toBe('Be concise.');
    expect(
      (wrapper.find('[data-test="external-system-prompt-mode"]').element as HTMLSelectElement)
        .value,
    ).toBe('replace');
    expect(inputValue(wrapper, '[data-test="external-mcp-server-name"]')).toBe('tools');
    expect(inputValue(wrapper, '[data-test="external-mcp-instructions"]')).toBe(
      'Use tools carefully.',
    );
    expect(JSON.parse(inputValue(wrapper, '[data-test="external-options"]'))).toEqual(
      EXTERNAL.harness.options,
    );
  });

  it('offers only valid adapter choices while preserving an unknown current adapter', async () => {
    vi.stubGlobal(
      'fetch',
      stubFetch({
        ...EXTERNAL,
        harness: { ...EXTERNAL.harness, adapter: 'custom-adapter' },
      }),
    );
    const wrapper = mount(ExternalEditor, { props: { participantId: 'ext-a' } });
    await vi.waitFor(() =>
      expect(inputValue(wrapper, '[data-test="external-name"]')).toBe('External A'),
    );
    const select = wrapper.get<HTMLSelectElement>('[data-test="external-adapter"]');
    expect(select.element.value).toBe('custom-adapter');
    expect(Array.from(select.element.options).map((option) => option.value)).toEqual([
      '',
      'opencode',
      'claude-code',
      'custom-adapter',
    ]);
  });

  it('saves edited settings through modify_external_agent', async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(ExternalEditor, { props: { participantId: 'ext-a' } });
    await vi.waitFor(() =>
      expect(inputValue(wrapper, '[data-test="external-name"]')).toBe('External A'),
    );
    await wrapper.find('[data-test="external-model"]').setValue('opus');
    await wrapper.find('[data-test="external-timeout"]').setValue('60000');
    await wrapper
      .find('[data-test="external-prompt-template"]')
      .setValue('{{message}} {{senderId}}');
    await wrapper
      .find('[data-test="external-approval-prompt-template"]')
      .setValue('{{approvalDecisions}}');
    await wrapper.find('[data-test="external-mcp-server-name"]').setValue('custom');
    await wrapper.find('[data-test="external-mcp-instructions"]').setValue('Updated instructions.');
    await wrapper.find('[data-test="external-options"]').setValue('{"strictMcpConfig": true}');
    await wrapper.find('[data-test="external-save"]').trigger('click');
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([, init]) => JSON.parse(String(init?.body)).tool === 'modify_external_agent',
      );
      expect(call).toBeDefined();
      const args = JSON.parse(String(call![1]?.body)).args;
      expect(args.id).toBe('ext-a');
      expect(args.harness).toEqual({
        adapter: 'claude-code',
        command: '/usr/local/bin/claude',
        model: 'opus',
        timeoutMs: 60000,
        promptTemplate: '{{message}} {{senderId}}',
        approvalPromptTemplate: '{{approvalDecisions}}',
        systemPrompt: 'Be concise.',
        systemPromptMode: 'replace',
        mcp: { serverName: 'custom', instructions: 'Updated instructions.' },
        options: { strictMcpConfig: true },
      });
    });
    await vi.waitFor(() => expect(wrapper.emitted('saved')?.[0]).toEqual(['ext-a']));
  });

  it('sends nulls to clear optional harness settings', async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(ExternalEditor, { props: { participantId: 'ext-a' } });
    await vi.waitFor(() =>
      expect(inputValue(wrapper, '[data-test="external-name"]')).toBe('External A'),
    );
    for (const selector of [
      '[data-test="external-command"]',
      '[data-test="external-model"]',
      '[data-test="external-timeout"]',
      '[data-test="external-prompt-template"]',
      '[data-test="external-approval-prompt-template"]',
      '[data-test="external-system-prompt"]',
      '[data-test="external-mcp-server-name"]',
      '[data-test="external-mcp-instructions"]',
      '[data-test="external-options"]',
    ]) {
      await wrapper.find(selector).setValue('');
    }
    await wrapper.find('[data-test="external-save"]').trigger('click');
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([, init]) => JSON.parse(String(init?.body)).tool === 'modify_external_agent',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]?.body)).args.harness).toEqual({
        adapter: 'claude-code',
        command: null,
        model: null,
        timeoutMs: null,
        promptTemplate: null,
        approvalPromptTemplate: null,
        systemPrompt: null,
        systemPromptMode: null,
        mcp: null,
        options: null,
      });
    });
  });

  it('validates prompt templates, timeout, options, and OpenCode system prompts', async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(ExternalEditor, { props: { participantId: 'ext-a' } });
    await vi.waitFor(() =>
      expect(inputValue(wrapper, '[data-test="external-name"]')).toBe('External A'),
    );

    await wrapper.find('[data-test="external-prompt-template"]').setValue('{{history}}');
    await wrapper.find('[data-test="external-save"]').trigger('click');
    expect(wrapper.find('[data-test="editor-error"]').text()).toContain('{{message}}');

    await wrapper.find('[data-test="external-prompt-template"]').setValue('{{message}}');
    await wrapper.find('[data-test="external-timeout"]').setValue('0');
    await wrapper.find('[data-test="external-save"]').trigger('click');
    expect(wrapper.find('[data-test="editor-error"]').text()).toContain('Timeout');

    await wrapper.find('[data-test="external-timeout"]').setValue('');
    await wrapper.find('[data-test="external-options"]').setValue('[1]');
    await wrapper.find('[data-test="external-save"]').trigger('click');
    expect(wrapper.find('[data-test="editor-error"]').text()).toContain('JSON object');

    await wrapper.find('[data-test="external-options"]').setValue('');
    await wrapper.find('[data-test="external-adapter"]').setValue('opencode');
    await wrapper.find('[data-test="external-system-prompt"]').setValue('Do not use');
    await wrapper.find('[data-test="external-save"]').trigger('click');
    expect(wrapper.find('[data-test="editor-error"]').text()).toContain('OpenCode');
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => JSON.parse(String(init?.body)).tool === 'modify_external_agent',
      ),
    ).toBe(false);
  });

  it('creates an external agent and saves middleware when permitted', async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(ExternalEditor, { props: { participantId: 'new' } });
    await flushPromises();
    await wrapper.find('[data-test="external-name"]').setValue('Claude Worker');
    await wrapper.find('[data-test="external-adapter"]').setValue('opencode');
    await wrapper.find('[data-test="external-model"]').setValue('local/spark-active');
    await wrapper
      .find('[data-test="external-prompt-template"]')
      .setValue('{{history}}\n{{message}}');
    await wrapper.find('[data-test="external-mcp-server-name"]').setValue('tools');
    await wrapper.find('[data-test="external-options"]').setValue('{"extraArgs":["--x"]}');
    await wrapper.find('[data-test="external-save"]').trigger('click');
    await vi.waitFor(() => {
      const calls = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
      expect(calls).toContainEqual(
        expect.objectContaining({
          tool: 'create_external_agent',
          args: expect.objectContaining({
            id: 'claude-worker',
            name: 'Claude Worker',
            harness: {
              adapter: 'opencode',
              model: 'local/spark-active',
              promptTemplate: '{{history}}\n{{message}}',
              mcp: { serverName: 'tools' },
              options: { extraArgs: ['--x'] },
            },
          }),
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          tool: 'set_participant_middleware',
          args: { participantId: 'external-a', middleware: [] },
        }),
      );
    });
    await vi.waitFor(() => expect(wrapper.emitted('saved')?.[0]).toEqual(['external-a']));
  });

  it('hides save and retire affordances without matching access', async () => {
    mockCan((tool) => (tool === 'get_participant' || tool === 'list_tools' ? 'auto' : 'hidden'));
    vi.stubGlobal('fetch', stubFetch());
    const wrapper = mount(ExternalEditor, { props: { participantId: 'ext-a' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="external-name"]').exists()).toBe(true));
    expect(wrapper.find('[data-test="external-save"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="external-retire"]').exists()).toBe(false);
  });
});
