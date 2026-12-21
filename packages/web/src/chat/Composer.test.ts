import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import Composer from './Composer.vue';

const toolAccessMock = vi.hoisted(() => ({
  access: null as { value: Record<string, 'auto' | 'requires_approval'> } | null,
  hidden: new Set<string>(),
}));

vi.mock('../composables/useToolAccess.js', async () => {
  const { ref } = await import('vue');
  const access = ref<Record<string, 'auto' | 'requires_approval'>>({});
  toolAccessMock.access = access;
  return {
    useToolAccess: () => ({
      access,
      can: (tool: string) =>
        toolAccessMock.hidden.has(tool) ? 'hidden' : (access.value[tool] ?? 'hidden'),
    }),
  };
});

const AGENTS = [
  { id: 'agent-a', name: 'Agent A', type: 'agent', tools: {} },
  { id: 'agent-b', name: 'Agent B', type: 'agent', tools: {} },
  { id: 'ext-a', name: 'External A', type: 'external', tools: {} },
  { id: 'op', name: 'Operator', type: 'user', tools: {} },
];

function okFetch(): ReturnType<typeof vi.fn> {
  return vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ result: { status: 'success', data: {} } }), { status: 200 }),
    );
}

/** happy-dom provides matchMedia (always matches=false); override to control pointer modality. */
function stubCoarsePointer(coarse: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation(() => ({
      matches: coarse,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
}

describe('Composer', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    if (toolAccessMock.access) toolAccessMock.access.value = {};
    toolAccessMock.hidden.clear();
    localStorage.setItem('legion-token', 'tok');
    localStorage.setItem('legion-expires-at', String(Math.floor(Date.now() / 1000) + 3600));
  });

  it('non-draft Enter hands off via streamSend; no communicate execute', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Composer, {
      props: { conversationId: 'c1', recipientId: 'agent-a' },
    });
    const area = wrapper.find('textarea');
    await area.setValue('hello');
    await area.trigger('keydown.enter', { key: 'Enter', shiftKey: false });
    await flushPromises();
    // Handoff, not a send: Thread.send owns the (streaming) communicate call.
    expect(wrapper.emitted('streamSend')?.[0]?.[0]).toEqual({ to: 'agent-a', message: 'hello' });
    expect(wrapper.emitted('sent')).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(area.element.value).toBe('');
    // Shift+Enter does NOT send
    await area.setValue('line1');
    await area.trigger('keydown.enter', { key: 'Enter', shiftKey: true });
    expect(wrapper.emitted('streamSend')?.length).toBe(1);
  });

  it('draft Enter hands off via streamSend; no communicate execute', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Composer, {
      props: { conversationId: null, recipientId: 'agent-a' },
    });
    const area = wrapper.find('textarea');
    await area.setValue('first!');
    await area.trigger('keydown.enter', { key: 'Enter', shiftKey: false });
    await flushPromises();
    // Draft sends stream through Thread.send like every other send (the first
    // message of a new conversation must stream too). Composer never executes
    // communicate itself; the created conversation id arrives via Thread's
    // `created` emit, not a Composer `sent` event.
    expect(wrapper.emitted('streamSend')?.[0]?.[0]).toEqual({ to: 'agent-a', message: 'first!' });
    expect(wrapper.emitted('sent')).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(area.element.value).toBe('');
  });

  it('@ opens the mention list filtered to agents; selecting inserts the name', async () => {
    const wrapper = mount(Composer, {
      props: { conversationId: 'c1', recipientId: 'agent-a' },
    });
    // seed participants through the composable helper (module-scoped state)
    const { useParticipants } = await import('../composables/useParticipants.js');
    useParticipants().__setParticipantsForTests(AGENTS as never);
    const area = wrapper.find('textarea');
    await area.setValue('@');
    const list = wrapper.find('[data-test="mention-list"]');
    expect(list.exists()).toBe(true);
    expect(list.text()).toContain('agent-a');
    expect(list.text()).toContain('ext-a');
    expect(list.text()).not.toContain("'op'");
    await list.findAll('button')[0].trigger('click');
    expect((wrapper.find('textarea').element.value as string).startsWith('@agent-a')).toBe(true);
  });

  it('shows tool hints from the caller policy map', () => {
    toolAccessMock.access!.value = { communicate: 'auto', file_read: 'auto' };
    const wrapper = mount(Composer, {
      props: { conversationId: null, recipientId: 'agent-a' },
    });
    expect(wrapper.text()).toContain('communicate');
    expect(wrapper.text()).toContain('file_read');
  });

  it('shows only curated user-facing chips for a realistic 40-tool policy', () => {
    // The caller policy map contains every tool the participant may invoke,
    // including subscription and management internals. The composer must not
    // render a wall of internal tool names.
    const policy: Record<string, 'auto'> = {};
    for (const tool of [
      'watch_activity',
      'watch_conversation',
      'watch_conversations',
      'watch_participants',
      'watch_process',
      'cancel_stream',
      'list_pending_approvals',
      'list_providers',
      'save_provider',
      'delete_provider',
      'list_models',
      'get_routing',
      'save_routing',
      'list_mcp_sources',
      'save_mcp_sources',
      'list_middleware',
      'list_skills',
      'list_secrets',
      'set_secret',
      'set_credential',
      'create_agent',
      'modify_agent',
      'retire_agent',
      'create_user',
      'modify_user',
      'set_tool_policy',
      'remove_tool_policy',
      'set_approval_authority',
      'set_participant_middleware',
      'approval_response',
      'list_participants',
      'get_participant',
      'list_tools',
      'list_conversations',
      'get_conversation',
      'modify_conversation',
      'edit_message',
      'prune_message',
      'compact_conversation',
      'generate',
    ]) {
      policy[tool] = 'auto';
    }
    policy['communicate'] = 'auto';
    policy['file_read'] = 'auto';
    toolAccessMock.access!.value = policy;

    const wrapper = mount(Composer, {
      props: { conversationId: null, recipientId: 'agent-a' },
    });
    const hints = wrapper.find('[data-test="tool-hints"]');
    expect(hints.exists()).toBe(true);
    const chips = hints.findAll('span').map((chip) => chip.text());
    expect(chips).toEqual(['communicate', 'file_read']);
  });

  it('renders no hint container when the caller policy is empty', () => {
    const wrapper = mount(Composer, {
      props: { conversationId: null, recipientId: 'agent-a' },
    });
    expect(wrapper.find('[data-test="tool-hints"]').exists()).toBe(false);
  });

  it('filters tools the caller policy hides', () => {
    toolAccessMock.access!.value = { communicate: 'auto', file_write: 'auto' };
    toolAccessMock.hidden.add('file_write');
    const wrapper = mount(Composer, {
      props: { conversationId: null, recipientId: 'agent-a' },
    });
    const hints = wrapper.find('[data-test="tool-hints"]');
    expect(hints.text()).toContain('communicate');
    expect(hints.text()).not.toContain('file_write');
  });

  it('shows the branch indicator when branchLabel is provided', () => {
    const wrapper = mount(Composer, {
      props: { conversationId: 'c1', recipientId: 'agent-a', branchLabel: 'branch-x' },
    });
    expect(wrapper.find('[data-test="branch-indicator"]').text()).toContain('branch-x');
  });

  it('keeps Send and Stop in one action slot', async () => {
    const wrapper = mount(Composer, {
      props: { conversationId: 'c1', recipientId: 'agent-a' },
    });
    const send = wrapper.get('[data-test="composer-send"]').element;
    await wrapper.setProps({ streaming: true, canStop: false });
    expect(wrapper.find('[data-test="composer-send"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="composer-stop"]').element).toBe(send);
    expect(wrapper.get('[data-test="composer-stop"]').text()).toBe('Sending…');
    await wrapper.setProps({ canStop: true });
    await wrapper.get('[data-test="composer-stop"]').trigger('click');
    expect(wrapper.emitted('stop')).toHaveLength(1);
    await wrapper.setProps({ stopping: true });
    expect(wrapper.get('[data-test="composer-stop"]').text()).toBe('Stopping…');
  });

  it('sends on Enter with fine pointer', async () => {
    stubCoarsePointer(false);
    const wrapper = mount(Composer, {
      props: { conversationId: 'c1', recipientId: 'agent-a' },
    });
    const area = wrapper.find('[data-test="composer-input"]');
    await area.setValue('hi');
    await area.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('streamSend')).toBeTruthy();
  });

  it('leaves Enter to the input method while composing', async () => {
    stubCoarsePointer(false);
    const wrapper = mount(Composer, { props: { conversationId: 'c1', recipientId: 'agent-a' } });
    const input = wrapper.get('textarea');
    await input.setValue('変換');
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    input.element.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(wrapper.emitted('streamSend')).toBeUndefined();
  });

  it('inserts newline on Enter with coarse pointer', async () => {
    stubCoarsePointer(true);
    const wrapper = mount(Composer, {
      props: { conversationId: 'c1', recipientId: 'agent-a' },
    });
    const input = wrapper.find('[data-test="composer-input"]');
    await input.setValue('line1');
    await input.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('streamSend')).toBeFalsy();
    // happy-dom does not simulate the textarea's native Enter default action
    // (probed: value never changes even with no handler), so the newline
    // insertion itself is untestable here — assert instead that the handler
    // leaves Enter alone (no preventDefault), which is what produces the
    // newline in a real browser.
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.element.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it('send button click emits streamSend', async () => {
    const wrapper = mount(Composer, {
      props: { conversationId: 'c1', recipientId: 'agent-a' },
    });
    await wrapper.find('[data-test="composer-input"]').setValue('hello');
    await wrapper.find('[data-test="composer-send"]').trigger('click');
    expect(wrapper.emitted('streamSend')?.[0]?.[0]).toEqual({ to: 'agent-a', message: 'hello' });
  });
});
