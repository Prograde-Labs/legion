import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import TopologyMap from './TopologyMap.vue';
import { useParticipants } from '../composables/useParticipants.js';

enableAutoUnmount(afterEach);

const wsMocks = vi.hoisted(() => ({
  connectionId: 'conn-1' as string | null,
  streamChunkHandler: null as
    ((chunk: { type: string; data?: Record<string, unknown> }) => void) | null,
}));

// useToolStream requires a token; the module-level useLocalStorage refs are
// captured at import time, so stub auth rather than seeding localStorage.
vi.mock('../composables/useAuth.js', () => ({
  useAuth: () => ({ getToken: () => 'tok' }),
}));

vi.mock('../composables/useToolAccess.js', () => ({
  useToolAccess: () => ({ can: () => 'auto' }),
}));

vi.mock('../composables/useWebSocket.js', () => ({
  useWebSocket: () => ({
    getConnectionId: () => wsMocks.connectionId,
    onMessage: () => () => undefined,
    onStreamChunk: (
      _streamId: string,
      handler: (chunk: { type: string; data?: Record<string, unknown> }) => void,
    ) => {
      wsMocks.streamChunkHandler = handler;
      return () => undefined;
    },
  }),
}));

const PARTICIPANTS = [
  {
    id: 'agent-a',
    name: 'Agent A',
    type: 'agent',
    status: 'active',
    groups: ['Engineering', 'Support'],
    middleware: [
      { id: 'skills', type: 'builtin:skills', config: {} },
      { id: 'disabled', type: 'workspace:disabled', enabled: false, config: {} },
    ],
    tools: { get_participant: 'requires_approval' },
    contacts: ['agent-b'],
    model: { provider: 'test', model: 'test-model' },
  },
  {
    id: 'agent-b',
    name: 'Agent B',
    type: 'agent',
    status: 'active',
    groups: ['Engineering'],
    tools: {},
  },
  { id: 'operator', name: 'Operator', type: 'user', status: 'active', tools: {} },
];

const MCP = [{ name: 'filesystem', command: 'npx' }];

/** Serve the MCP load and the watch_activity stream POST from one mock. */
function stubExecute(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { tool?: string };
    if (body.tool === 'watch_activity') {
      return new Response(JSON.stringify({ streamId: 'activity', conversationId: '' }), {
        status: 200,
      });
    }
    if (body.tool === 'get_participant') {
      return Response.json({ result: { status: 'success', data: PARTICIPANTS[0] } });
    }
    return new Response(JSON.stringify({ result: { status: 'success', data: MCP } }), {
      status: 200,
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('TopologyMap', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    localStorage.setItem('legion-token', 'tok');
    localStorage.setItem('legion-expires-at', String(Math.floor(Date.now() / 1000) + 3600));
    useParticipants().__setParticipantsForTests(PARTICIPANTS as never);
    wsMocks.connectionId = 'conn-1';
    wsMocks.streamChunkHandler = null;
  });

  it('shows unique totals and counts multi-group participants in each group', async () => {
    stubExecute();
    const wrapper = mount(TopologyMap);
    await flushPromises();
    expect(wrapper.text()).toContain('3 participants');
    expect(wrapper.get('[data-test="topology-mcp"]').text()).toBe('filesystem');
    const branches = wrapper.findAll('[data-test="topology-branch"]');
    expect(branches).toHaveLength(3);
    expect(branches[0].text()).toContain('Engineering');
    expect(branches[1].text()).toContain('Support');
    expect(branches[2].text()).toContain('Ungrouped');
    await branches[0].trigger('click');
    expect(wrapper.findAll('[data-test="topo-node"]')).toHaveLength(2);
    await wrapper.get('button[type="button"]').trigger('click'); // Back to groups
    await wrapper.findAll('[data-test="topology-branch"]')[1].trigger('click');
    expect(wrapper.get('[data-test="topo-node"]').text()).toContain('Agent A');
  });

  it('previews configured tools and contacts before opening the participant', async () => {
    stubExecute();
    const wrapper = mount(TopologyMap);
    await wrapper.get('[data-test="topology-branch"]').trigger('click');
    await wrapper.get('[data-test="topo-node"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Participant: agent-b');
    expect(wrapper.text()).toContain('get_participant · approval');
    expect(wrapper.emitted('select')).toBeUndefined();
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Open participant')!
      .trigger('click');
    expect(wrapper.emitted('select')?.[0]).toEqual(['agent-a']);
  });

  it('can regroup by middleware and find participants by ID without counting disabled hooks', async () => {
    stubExecute();
    const wrapper = mount(TopologyMap);
    await wrapper.get('select').setValue('middleware');
    expect(wrapper.text()).toContain('builtin:skills');
    expect(wrapper.text()).not.toContain('workspace:disabled');
    await wrapper.get('input[type="search"]').setValue('agent-b');
    expect(wrapper.findAll('[data-test="topology-branch"]')).toHaveLength(1);
    await wrapper.get('[data-test="topology-branch"]').trigger('click');
    expect(wrapper.get('[data-test="topo-node"]').text()).toContain('Agent B');
  });

  it('paginates a large branch without hiding participants from search', async () => {
    stubExecute();
    useParticipants().__setParticipantsForTests(
      Array.from({ length: 50 }, (_, i) => ({
        id: `participant-${i}`,
        name: `Participant ${i}`,
        type: 'agent',
        tools: {},
      })),
    );
    const wrapper = mount(TopologyMap);
    await wrapper.get('[data-test="topology-branch"]').trigger('click');
    expect(wrapper.findAll('[data-test="topo-node"]')).toHaveLength(24);
    expect(wrapper.text()).toContain('Page 1 of 3');
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Next')!
      .trigger('click');
    expect(wrapper.text()).toContain('Page 2 of 3');
    await wrapper.get('input[type="search"]').setValue('participant-49');
    expect(wrapper.findAll('[data-test="topo-node"]')).toHaveLength(1);
    expect(wrapper.get('[data-test="topo-node"]').text()).toContain('Participant 49');
  });

  it('shows a non-blocking note when the activity stream is denied', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { tool?: string };
      if (body.tool === 'watch_activity') return new Response('hidden', { status: 403 });
      return new Response(JSON.stringify({ result: { status: 'success', data: MCP } }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(TopologyMap);
    await flushPromises();
    expect(wrapper.find('[data-test="topology-live-error"]').text()).toContain('unavailable');
    expect(wrapper.find('[data-test="topology-branch"]').exists()).toBe(true);
  });

  it('labels the acting participant without inventing a link to another node', async () => {
    stubExecute();
    const wrapper = mount(TopologyMap);
    await wrapper.get('[data-test="topology-branch"]').trigger('click');
    await vi.waitFor(() => expect(wsMocks.streamChunkHandler).not.toBeNull());

    wsMocks.streamChunkHandler?.({
      type: 'tool:call',
      data: { conversationId: 'c1', participantId: 'agent-a', tool: 'communicate' },
    });
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('[data-test="topology-recent"]')).toHaveLength(1);
    expect(wrapper.get('[data-test="topology-recent"]').text()).toContain('communicate');
  });
});
