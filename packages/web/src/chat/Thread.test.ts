import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import type { StreamChunk } from '@legion-collective/types';

// FakeWS harness transcribed from composables/useToolStream.test.ts: Thread's
// stream path reads connectionId/token from useWebSocket/useAuth and registers
// a chunk handler via onStreamChunk.
const mocks = vi.hoisted(() => ({
  connectionId: null as string | null,
  token: null as string | null,
  streamChunkHandler: null as ((chunk: { type: string; [k: string]: unknown }) => void) | null,
  streamUnregister: vi.fn(),
}));
const connectionRevision = ref(0);

vi.mock('../composables/useWebSocket.js', () => ({
  useWebSocket: () => ({
    ignoreStream: vi.fn(),
    getConnectionId: () => {
      void connectionRevision.value;
      return mocks.connectionId;
    },
    onMessage: vi.fn((_handler: (msg: unknown) => void) => () => undefined),
    onStreamChunk: vi.fn(
      (_streamId: string, handler: (chunk: { type: string; [k: string]: unknown }) => void) => {
        mocks.streamChunkHandler = handler;
        return mocks.streamUnregister;
      },
    ),
  }),
}));

vi.mock('../composables/useAuth.js', () => ({
  useAuth: () => ({ getToken: () => mocks.token, participantId: { value: 'user-1' } }),
}));

// Compact action is gated by Cluster A's tool-access gate (Task 2 cross-cluster
// dependency): same vi.mock pattern as MessageActions.test.ts / ForkControls.test.ts.
vi.mock('../composables/useToolAccess.js', () => ({ useToolAccess: vi.fn() }));

// Thread opens a conversation-scoped watch_activity stream. Stub only that
// tool so the communicate stream keeps running through the real composable
// (the FakeWS harness above is built for it), and capture its onChunk callback.
const activityMocks = vi.hoisted(() => ({
  onChunk: null as ((chunk: { type: string; data?: Record<string, unknown> }) => void) | null,
  getArgs: null as (() => unknown) | null,
  start: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
  done: null as unknown,
  error: null as unknown,
}));

const conversationMocks = vi.hoisted(() => ({
  onChunk: null as ((chunk: { type: string; data?: Record<string, unknown> }) => void) | null,
  getArgs: null as (() => unknown) | null,
  start: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
  done: null as unknown,
  error: null as unknown,
}));

vi.mock('../composables/useToolStream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../composables/useToolStream.js')>();
  const { ref } = await import('vue');
  const stubbed = (
    mocks: typeof activityMocks,
    getArgs: () => unknown,
    options: { onChunk?: (chunk: StreamChunk) => void },
  ) => {
    const done = ref(false);
    const error = ref<string | null>(null);
    mocks.onChunk = (options.onChunk ?? null) as typeof mocks.onChunk;
    mocks.getArgs = getArgs;
    mocks.done = done;
    mocks.error = error;
    return {
      start: mocks.start,
      cancel: mocks.cancel,
      detach: vi.fn(),
      chunks: ref([]),
      done,
      error,
      active: ref(false),
      cancelling: ref(false),
      conversationId: ref<string | null>(null),
      result: ref<unknown>(null),
    };
  };
  return {
    ...actual,
    useToolStream: (
      toolName: string,
      getArgs: () => unknown,
      options: { onChunk?: (chunk: StreamChunk) => void } = {},
    ) => {
      if (toolName === 'watch_activity') return stubbed(activityMocks, getArgs, options);
      if (toolName === 'watch_conversation') return stubbed(conversationMocks, getArgs, options);
      return actual.useToolStream(toolName, getArgs, options);
    },
  };
});

import Thread from './Thread.vue';
import MessagePart from './MessagePart.vue';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useParticipants } from '../composables/useParticipants.js';
import { useApprovals } from '../composables/useApprovals.js';
import type { BaseParticipant } from '@legion-collective/types';

const AGENTS: BaseParticipant[] = [
  {
    id: 'user-1',
    name: 'operator',
    type: 'user',
    tools: {},
  },
  {
    id: 'agent-a',
    name: 'Agent A',
    type: 'agent',
    tools: {},
    status: 'active',
  },
];

function mockCan(can: (tool: string) => 'auto' | 'requires_approval' | 'hidden'): void {
  vi.mocked(useToolAccess).mockReturnValue({ can } as never);
}

const CHAIN = [
  {
    id: 'm1',
    role: 'user',
    content: 'list the files',
    timestamp: '2026-10-08T01:00:00Z',
    status: 'complete',
  },
  {
    id: 'm2',
    role: 'assistant',
    content: 'Here you go.',
    timestamp: '2026-10-08T01:00:05Z',
    status: 'complete',
    toolCalls: [{ id: 'tc1', name: 'mcp__filesystem__read_file', arguments: {} }],
    toolResults: [
      {
        id: 'tc1',
        name: 'mcp__filesystem__read_file',
        result: { status: 'success', data: 'file-a\nfile-b' },
      },
    ],
  },
];

function stubFetch(messages: unknown[] = CHAIN): void {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages } } }),
          { status: 200 },
        ),
      ),
  );
}

// Unmount every wrapper so Thread's 60s quiet-period timer and stream watchers
// cannot outlive a test (no open handles).
enableAutoUnmount(afterEach);

afterEach(() => {
  vi.useRealTimers();
});

it('leaves earlier messages in place and lets the reader jump back to the latest', async () => {
  mockCan(() => 'hidden');
  stubFetch();
  const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
  await flushPromises();
  const scroller = wrapper.get('[data-test="chat-transcript"]');
  Object.defineProperties(scroller.element, {
    scrollHeight: { value: 800 },
    clientHeight: { value: 300 },
  });
  scroller.element.scrollTop = 80;
  await scroller.trigger('scroll');
  expect(scroller.element.scrollTop).toBe(80);
  await wrapper.get('[data-test="jump-to-latest"]').trigger('click');
  expect(scroller.element.scrollTop).toBeGreaterThanOrEqual(500);
  expect(wrapper.find('[data-test="jump-to-latest"]').exists()).toBe(false);
});

describe('Thread', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    localStorage.setItem('legion-token', 'tok');
    localStorage.setItem('legion-expires-at', String(Math.floor(Date.now() / 1000) + 3600));
    mocks.connectionId = 'conn-1';
    mocks.token = 'tok';
    mocks.streamChunkHandler = null;
    mocks.streamUnregister.mockReset();
    activityMocks.onChunk = null;
    activityMocks.getArgs = null;
    activityMocks.done = null;
    activityMocks.error = null;
    activityMocks.start.mockClear();
    activityMocks.cancel.mockClear();
    conversationMocks.onChunk = null;
    conversationMocks.getArgs = null;
    conversationMocks.done = null;
    conversationMocks.error = null;
    conversationMocks.start.mockClear();
    conversationMocks.cancel.mockClear();
    mockCan(() => 'auto');
    useParticipants().__resetForTests();
    useParticipants().__setParticipantsForTests(AGENTS);
    useApprovals().__setPendingForTests([]);
    stubFetch();
  });

  it('renders text as markdown and puts even one tool call in a collapsed disclosure', async () => {
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));
    expect(wrapper.find('.md-content').exists()).toBe(true);
    const group = wrapper.get<HTMLDetailsElement>('[data-test="tool-group"]');
    expect(group.get('summary').text()).toBe('1 tool call');
    expect(group.element.open).toBe(false);
    await group.get('summary').trigger('click');
    const chip = group.get('[data-test="tool-chip"]');
    expect(chip.text()).toContain('mcp__filesystem__read_file');
    expect(group.get('[data-test="tool-call"] details').text()).toContain('file-a');
    await group.get('summary').trigger('click');
    // Find in Page can reveal the native disclosure without clicking its summary.
    group.element.open = true;
    await group.get('summary').trigger('click');
    expect(group.element.open).toBe(false);
  });

  it('groups adjacent saved tools across iterations without crossing visible text', async () => {
    const first = { ...CHAIN[1], content: '' };
    const failed = {
      ...first,
      id: 'm3',
      toolCalls: [{ id: 'tc2', name: 'failed_tool', arguments: {} }],
      toolResults: [{ id: 'tc2', result: { status: 'error', error: 'missing file' } }],
    };
    const text = { ...CHAIN[0], id: 'm4', role: 'assistant', content: 'Trying another way.' };
    const last = {
      ...text,
      id: 'm5',
      content: '',
      toolCalls: [{ id: 'tc3', name: 'other_tool', arguments: {} }],
    };
    stubFetch([CHAIN[0], first, failed, text, last]);

    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await flushPromises();
    const groups = wrapper.findAll<HTMLDetailsElement>('[data-test="tool-group"]');
    expect(groups).toHaveLength(2);
    expect(groups[0].get('summary').text()).toMatch(/2 tool calls.*1 failed/);
    expect(groups[1].get('summary').text()).toMatch(/^1 tool call/);
    expect(groups.map((group) => group.element.open)).toEqual([false, false]);
    expect(
      wrapper
        .findAll('[data-test="tool-group"] > summary, [data-test="bubble"]')
        .map((part) => part.text()),
    ).toEqual([
      'list the files',
      expect.stringContaining('2 tool calls'),
      'Trying another way.',
      expect.stringContaining('1 tool call'),
    ]);
    expect(groups[0].findAll('[data-test="tool-chip"]').map((chip) => chip.text())).toEqual([
      expect.stringContaining('mcp__filesystem__read_file'),
      expect.stringContaining('failed_tool'),
    ]);
  });

  it('keeps message actions and the branch pager accessible beside a collapsed group', async () => {
    const first = {
      ...CHAIN[1],
      content: '',
      alternates: [{ id: 'other', content: 'other version', timestamp: '2026-10-08T01:01:00Z' }],
    };
    const second = {
      ...first,
      id: 'm3',
      alternates: [],
      toolCalls: [{ id: 'tc2', name: 'second_tool', arguments: {} }],
      toolResults: [],
    };
    stubFetch([CHAIN[0], first, second]);

    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await flushPromises();
    const groups = wrapper.findAll<HTMLDetailsElement>('[data-test="tool-group"]');
    expect(groups).toHaveLength(1);
    expect(groups[0].element.open).toBe(false);
    expect(groups[0].get('summary').text()).toContain('2 tool calls');
    expect(wrapper.get('[data-test="fork-pager"]').element.closest('details')).toBeNull();
    const actions = wrapper.get('[aria-label="Message actions: Tool turn 2: second_tool"]');
    expect(actions.element.closest('details')).toBeNull();
    await actions.trigger('click');
    const rerun = wrapper.get('[data-test="action-rerun"]');
    expect(rerun.text()).toBe('Re-run');
    expect(rerun.element.parentElement?.textContent).toContain('Tool turn 2: second_tool');
  });

  it('preserves open tool details when an approval splits or rejoins a group', async () => {
    const first = { ...CHAIN[1], content: '' };
    const second = {
      ...first,
      id: 'm3',
      toolCalls: [{ id: 'tc2', name: 'reviewed_tool', arguments: {} }],
      toolResults: [],
    };
    stubFetch([CHAIN[0], first, second]);

    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await flushPromises();
    await wrapper.get('[data-test="tool-group"] > summary').trigger('click');
    useApprovals().__setPendingForTests([
      {
        approvalId: 'a1',
        conversationId: 'c1',
        requesterId: 'agent-a',
        tool: 'reviewed_tool',
        args: {},
        createdAt: '2026-10-08T01:00:00Z',
      },
    ]);
    await wrapper.vm.$nextTick();
    const split = wrapper.findAll<HTMLDetailsElement>('[data-test="tool-group"]');
    expect(split.map((group) => group.element.open)).toEqual([true, true]);
    await split[0].get('summary').trigger('click');

    useApprovals().removeLocal('a1');
    await wrapper.vm.$nextTick();
    const joined = wrapper.findAll<HTMLDetailsElement>('[data-test="tool-group"]');
    expect(joined.map((group) => group.element.open)).toEqual([true]);
    expect(joined[0].get('summary').text()).toContain('2 tool calls');
  });

  it('shows a thinking indicator while the activity stream reports an iteration', async () => {
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));
    // The conversation-scoped stream started once the socket + conversation exist.
    expect(activityMocks.start).toHaveBeenCalled();

    activityMocks.onChunk?.({ type: 'iteration' });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test="thinking-indicator"]').exists()).toBe(true);

    // A stream error clears the indicator.
    (activityMocks.error as { value: string | null }).value = 'WebSocket disconnected';
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test="thinking-indicator"]').exists()).toBe(false);
  });

  it('clears the thinking indicator after a quiet period, reset by each chunk', async () => {
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    vi.useFakeTimers();
    try {
      activityMocks.onChunk?.({ type: 'iteration' });
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="thinking-indicator"]').exists()).toBe(true);

      // Any later chunk pushes the quiet period out again.
      activityMocks.onChunk?.({ type: 'tool:result' });
      vi.advanceTimersByTime(59_000);
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="thinking-indicator"]').exists()).toBe(true);

      vi.advanceTimersByTime(1_000);
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="thinking-indicator"]').exists()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits conversationId from activity args when there is no conversation', async () => {
    const wrapper = mount(Thread, { props: { conversationId: null } });
    await flushPromises();
    expect(activityMocks.getArgs?.()).toEqual({});

    await wrapper.setProps({ conversationId: 'c1' });
    expect(activityMocks.getArgs?.()).toEqual({ conversationId: 'c1' });
  });

  it('subscribes a conversation-scoped stream and reloads on message events', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    expect(conversationMocks.start).toHaveBeenCalled();
    expect(conversationMocks.getArgs?.()).toEqual({ conversationId: 'c1' });

    const loadsBefore = fetchMock.mock.calls.length;
    conversationMocks.onChunk?.({
      type: 'message:sent',
      data: { conversationId: 'c1', messageId: 'm9' },
    });
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(loadsBefore + 1));
  });

  it('surfaces a denied conversation stream as a non-blocking live note', async () => {
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    (conversationMocks.error as { value: string | null }).value = 'unauthorized';
    await wrapper.vm.$nextTick();

    const note = wrapper.find('[data-test="live-error"]');
    expect(note.exists()).toBe(true);
    expect(note.text()).toContain('unauthorized');
    // Non-blocking: the thread content is still rendered.
    expect(wrapper.find('[data-test="msg"]').exists()).toBe(true);

    (conversationMocks.error as { value: string | null }).value = null;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test="live-error"]').exists()).toBe(false);
  });

  it('clears the live note when switching to a draft (no conversation)', async () => {
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    (conversationMocks.error as { value: string | null }).value = 'unauthorized';
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test="live-error"]').exists()).toBe(true);

    await wrapper.setProps({ conversationId: null });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test="live-error"]').exists()).toBe(false);
  });

  it('clears the thinking indicator when switching conversations', async () => {
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));
    activityMocks.onChunk?.({ type: 'iteration' });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test="thinking-indicator"]').exists()).toBe(true);

    await wrapper.setProps({ conversationId: 'c2' });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test="thinking-indicator"]').exists()).toBe(false);
  });

  it('emits open(tool, payload) on chip click', async () => {
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    // vi.waitFor only retries on a thrown error in vitest 5 (a falsy return
    // resolves immediately), so use the throwing-assertion form (same as test 1).
    await vi.waitFor(() => expect(wrapper.find('[data-test="tool-chip"]').exists()).toBe(true));
    await wrapper.get('[data-test="tool-group"] > summary').trigger('click');
    await wrapper.find('[data-test="tool-chip"]').trigger('click');
    expect(wrapper.emitted('open')?.[0]?.[0]).toBe('mcp__filesystem__read_file');
  });

  it('attaches a pending approval to only the first matching tool call', async () => {
    const chain = [
      {
        id: 'm1',
        role: 'assistant',
        content: '',
        timestamp: '2026-10-08T01:00:00Z',
        status: 'complete',
        toolCalls: [{ id: 'tc1', name: 'file_write', arguments: {} }],
      },
      {
        id: 'm2',
        role: 'assistant',
        content: '',
        timestamp: '2026-10-08T01:00:05Z',
        status: 'complete',
        toolCalls: [{ id: 'tc2', name: 'file_write', arguments: {} }],
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: chain } } }),
            { status: 200 },
          ),
        ),
    );
    useApprovals().__setPendingForTests([
      {
        approvalId: 'a1',
        conversationId: 'c1',
        requesterId: 'agent-a',
        tool: 'file_write',
        args: {},
        createdAt: '2026-10-08T01:00:00Z',
      },
    ]);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.findAll('[data-test="tool-group"]')).toHaveLength(1));
    expect(wrapper.findAll('[data-test="approval-card"]')).toHaveLength(1);
    expect(wrapper.get('[data-test="approval-card"]').element.closest('details')).toBeNull();
    // ...and it sits on the FIRST matching message, not the later duplicate.
    expect(
      wrapper.find('[data-message-id="m1"]').findAll('[data-test="approval-card"]'),
    ).toHaveLength(1);
    expect(
      wrapper.find('[data-message-id="m2"]').findAll('[data-test="approval-card"]'),
    ).toHaveLength(0);
  });

  it('keeps the live reply in place until its saved message loads', async () => {
    // First fetch = initial load (get_conversation). Second = the streaming
    // communicate POST issued by send() → stream.start().
    const savedReply = {
      id: 'saved-reply',
      role: 'assistant',
      senderId: 'agent-a',
      content: 'work done',
      reasoning: 'plan',
      status: 'active',
      toolCalls: [{ id: 'handoff-call', name: 'search_notes', arguments: {} }],
      toolResults: [{ id: 'handoff-call', result: { status: 'success', data: 'found it' } }],
    };
    let finishLoad!: (response: Response) => void;
    const reload = new Promise<Response>((resolve) => {
      finishLoad = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ streamId: 's1', conversationId: 'c1' }), { status: 200 }),
      )
      .mockReturnValueOnce(reload);
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    await (wrapper.vm as unknown as { send: (to: string, message: string) => Promise<void> }).send(
      'agent-a',
      'do the thing',
    );

    // The streaming POST: X-Stream-Connection header, communicate args from send().
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('/api/execute');
    expect((init.headers as Record<string, string>)['X-Stream-Connection']).toBe('conn-1');
    expect(JSON.parse(String(init.body))).toEqual({
      tool: 'communicate',
      args: {
        to: 'agent-a',
        message: 'do the thing',
        conversationId: 'c1',
        detail: 'full',
      },
    });

    mocks.streamChunkHandler?.({ type: 'iteration_start' });
    mocks.streamChunkHandler?.({ type: 'reasoning_delta', delta: 'plan' });
    mocks.streamChunkHandler?.({ type: 'text_delta', delta: 'work' });
    mocks.streamChunkHandler?.({
      type: 'tool_call_start',
      id: 'handoff-call',
      index: 0,
      name: 'search_notes',
    });
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="streaming-part"]').exists()).toBe(true),
    );
    const liveRow = wrapper.get('[data-test="streaming-part"]');
    const reasoning = liveRow.get<HTMLDetailsElement>('details[data-reasoning]').element;
    reasoning.open = true;
    const toolGroup = wrapper.findAll<HTMLDetailsElement>('[data-test="tool-group"]').at(-1)!;
    expect(toolGroup.get('summary').text()).toMatch(/1 tool call.*1 running/);
    await toolGroup.get('summary').trigger('click');
    mocks.streamChunkHandler?.({
      type: 'stream:done',
      result: { status: 'success', data: { conversationId: 'c1', storedMessageId: 'saved-reply' } },
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(wrapper.vm).toMatchObject({ streaming: false, loadingSavedReply: true });
    expect(wrapper.get('[data-test="streaming-part"]').text()).toContain('work');

    finishLoad(
      Response.json({
        result: { status: 'success', data: { id: 'c1', messages: [...CHAIN, savedReply] } },
      }),
    );
    await vi.waitFor(() =>
      expect(wrapper.find('[data-message-id="saved-reply"]').exists()).toBe(true),
    );
    const savedRow = wrapper.get('[data-message-id="saved-reply"]');
    expect(savedRow.element).toBe(liveRow.element);
    expect(savedRow.get('details[data-reasoning]').element).toBe(reasoning);
    expect(reasoning.open).toBe(true);
    const savedGroup = wrapper.findAll<HTMLDetailsElement>('[data-test="tool-group"]').at(-1)!;
    expect(savedGroup.element).toBe(toolGroup.element);
    expect(savedGroup.element.open).toBe(true);
    expect(savedGroup.get('summary').text()).toBe('1 tool call');
    expect(savedGroup.get('[data-test="tool-call"] details').text()).toContain('found it');
    expect(savedRow.text()).toContain('work done');
    expect(wrapper.find('[data-test="streaming-part"]').exists()).toBe(false);
    expect(wrapper.vm).toMatchObject({ loadingSavedReply: false });
  });

  it('keeps the deadline notice visible after the stream ends, until the next send', async () => {
    // load → communicate POST → post-done reload → second communicate POST.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ streamId: 's1', conversationId: 'c1' }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ streamId: 's2', conversationId: 'c1' }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    const vm = wrapper.vm as unknown as {
      send: (to: string, message: string) => Promise<void>;
      loadingSavedReply: boolean;
    };
    await vm.send('agent-a', 'do the thing');

    mocks.streamChunkHandler?.({ type: 'iteration_start' });
    mocks.streamChunkHandler?.({ type: 'call_timeout', timeoutMs: 5000 });
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="stream-timeout"]').exists()).toBe(true),
    );

    // stream:done is consumed by useToolStream and ends the stream — the
    // notice must survive that transition (it used to sit inside the
    // v-if="isStreaming" block and disappear with it).
    mocks.streamChunkHandler?.({
      type: 'stream:done',
      result: { status: 'timeout', partial: true },
    });
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="streaming-part"]').exists()).toBe(false),
    );
    const notice = wrapper.find('[data-test="stream-timeout"]');
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toContain('Stopped after 5s');

    // A fresh send() clears the previous deadline notice.
    await vi.waitFor(() => expect(vm.loadingSavedReply).toBe(false));
    await vm.send('agent-a', 'try again');
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="stream-timeout"]').exists()).toBe(false),
    );
  });

  it('stays quiet when a user Stop ends the stream with a cancellation error', async () => {
    // Stop aborts the stream before any content streams; the router reports the
    // cancellation as a normal `stream:done` carrying an error ToolResult. That
    // is a deliberate user action, not a failure — no red banner.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ streamId: 's1', conversationId: 'c1' }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    const vm = wrapper.vm as unknown as {
      send: (to: string, message: string) => Promise<void>;
      streaming?: boolean;
    };
    await vm.send('agent-a', 'do the thing');

    mocks.streamChunkHandler?.({
      type: 'stream:done',
      result: { status: 'error', error: 'Runtime cancelled' },
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(vm.streaming).toBe(false));
    expect(wrapper.find('[data-test="stream-error"]').exists()).toBe(false);
  });

  it.each(['full', 'minimal'] as const)(
    'respects %s detail for live tool calls',
    async (detail) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ streamId: 's1', conversationId: 'c1' }), { status: 200 }),
        )
        .mockResolvedValue(
          new Response(
            JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
            { status: 200 },
          ),
        );
      vi.stubGlobal('fetch', fetchMock);
      const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
      await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

      await wrapper.vm.send('agent-a', 'do the thing', detail);

      mocks.streamChunkHandler?.({ type: 'iteration_start', iteration: 0 });
      mocks.streamChunkHandler?.({
        type: 'tool_call_start',
        index: 0,
        id: 'c1',
        name: 'search_notes',
      });
      mocks.streamChunkHandler?.({
        type: 'tool_call_args_delta',
        index: 0,
        delta: '{"query":"legion"}',
      });

      await wrapper.vm.$nextTick();
      if (detail === 'full') {
        const live = wrapper.get('[data-test="streaming-part"]');
        expect(live.get('[data-test="tool-chip"]').text()).toContain('search_notes');
        expect(live.get('[data-test="tool-args"]').text()).toContain('legion');
      } else {
        expect(wrapper.find('[data-test="streaming-part"]').exists()).toBe(false);
        expect(wrapper.findAll('[data-test="tool-group"]')).toHaveLength(1); // Only saved activity.
      }

      mocks.streamChunkHandler?.({ type: 'stream:done', result: null });
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="streaming-part"]').exists()).toBe(false),
      );
    },
  );

  it('keys tool calls per iteration so repeated provider indexes do not collide', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ streamId: 's1', conversationId: 'c1' }), { status: 200 }),
      )
      .mockResolvedValue(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    await (wrapper.vm as unknown as { send: (to: string, message: string) => Promise<void> }).send(
      'agent-a',
      'do the thing',
    );

    // Iteration 1: provider index 0.
    mocks.streamChunkHandler?.({ type: 'iteration_start', iteration: 0 });
    mocks.streamChunkHandler?.({
      type: 'tool_call_start',
      index: 0,
      id: 'c1',
      name: 'search_notes',
    });
    mocks.streamChunkHandler?.({
      type: 'tool_call_args_delta',
      index: 0,
      delta: '{"query":"legion"}',
    });

    // Iteration 2: the provider index restarts at 0 for a different call.
    mocks.streamChunkHandler?.({ type: 'iteration_start', iteration: 1 });
    mocks.streamChunkHandler?.({
      type: 'tool_call_start',
      index: 0,
      id: 'c2',
      name: 'write_file',
    });
    mocks.streamChunkHandler?.({
      type: 'tool_call_args_delta',
      index: 0,
      delta: '{"path":"a.md"}',
    });

    const liveCalls = '[data-test="streaming-part"] [data-test="tool-call"]';
    await vi.waitFor(() => expect(wrapper.findAll(liveCalls)).toHaveLength(2));
    const [first, second] = wrapper.findAll(liveCalls);
    expect(first.text()).toContain('search_notes');
    expect(first.text()).toContain('"query":"legion"');
    expect(first.text()).not.toContain('"path"');
    expect(second.text()).toContain('write_file');
    expect(second.text()).toContain('"path":"a.md"');
    expect(second.text()).not.toContain('"query"');
  });

  it('accumulates reasoning deltas into the streaming part', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValue(
        new Response(JSON.stringify({ streamId: 's1', conversationId: 'c1' }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    await (wrapper.vm as unknown as { send: (to: string, message: string) => Promise<void> }).send(
      'agent-a',
      'think then reply',
    );

    mocks.streamChunkHandler?.({ type: 'iteration_start' });
    mocks.streamChunkHandler?.({ type: 'reasoning_delta', delta: 'step 1 ' });
    mocks.streamChunkHandler?.({ type: 'reasoning_delta', delta: 'step 2' });

    await vi.waitFor(() =>
      expect(
        wrapper
          .get('[data-test="streaming-part"]')
          .find('[data-reasoning][data-streaming-reasoning]')
          .exists(),
      ).toBe(true),
    );
    expect(
      wrapper
        .get('[data-test="streaming-part"]')
        .find('[data-reasoning][data-streaming-reasoning]')
        .text(),
    ).toContain('step 1 step 2');
  });

  it('hides reasoning at standard detail while still streaming text', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValue(
        new Response(JSON.stringify({ streamId: 's1', conversationId: 'c1' }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    await (
      wrapper.vm as unknown as {
        send: (to: string, message: string, detail?: string) => Promise<void>;
      }
    ).send('agent-a', 'think then reply', 'standard');

    mocks.streamChunkHandler?.({ type: 'iteration_start' });
    mocks.streamChunkHandler?.({ type: 'reasoning_delta', delta: 'secret thought' });
    mocks.streamChunkHandler?.({ type: 'text_delta', delta: 'the answer' });

    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="streaming-part"]').exists()).toBe(true),
    );
    const part = wrapper.get('[data-test="streaming-part"]');
    expect(part.text()).toContain('the answer');
    expect(part.text()).not.toContain('secret thought');
    expect(part.find('[data-reasoning]').exists()).toBe(false);
  });

  it('passes the addressed agent as senderId to the streaming reply part', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValue(
        new Response(JSON.stringify({ streamId: 's1', conversationId: 'c1' }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    await (wrapper.vm as unknown as { send: (to: string, message: string) => Promise<void> }).send(
      'agent-a',
      'hello',
    );
    mocks.streamChunkHandler?.({ type: 'iteration_start' });
    mocks.streamChunkHandler?.({ type: 'text_delta', delta: 'hi' });
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="streaming-part"]').exists()).toBe(true),
    );

    const streaming = wrapper
      .findAllComponents(MessagePart)
      .find((part) => part.props('streaming'));
    expect(streaming?.props('message').senderId).toBe('agent-a');
  });

  it('exposes streaming=true while chunks arrive and cancelStream for Stop', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValue(
        new Response(JSON.stringify({ streamId: 's2', conversationId: 'c1' }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    const vm = wrapper.vm as unknown as {
      send: (to: string, message: string) => Promise<void>;
      streaming?: boolean;
      cancelStream: () => Promise<void>;
    };
    expect(typeof vm.cancelStream).toBe('function');
    const pending = vm.send('agent-a', 'hello again');
    expect(vm.streaming).toBe(true);
    await pending;
    mocks.streamChunkHandler?.({ type: 'iteration_start' });
    mocks.streamChunkHandler?.({ type: 'stream:done', result: null });
    await vi.waitFor(() => expect(vm.streaming).toBe(false));
  });

  it('reports an interrupted send and ignores late chunks from the old socket', async () => {
    const execute = vi.fn(async (_url: string, options?: RequestInit) => {
      const tool = JSON.parse(String(options?.body)).tool;
      const response =
        tool === 'communicate'
          ? { streamId: 's1', conversationId: 'c1' }
          : { result: { status: 'success', data: { id: 'c1', messages: CHAIN } } };
      return new Response(JSON.stringify(response), { status: 200 });
    });
    vi.stubGlobal('fetch', execute);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await flushPromises();
    await wrapper.vm.send('agent-a', 'message to check');
    const oldHandler = mocks.streamChunkHandler;

    mocks.connectionId = null;
    connectionRevision.value++;
    await flushPromises();
    expect(wrapper.emitted('sendFailed')).toEqual([
      [
        {
          conversationId: 'c1',
          original: 'message to check',
          reason: 'The connection was interrupted.',
        },
      ],
    ]);
    oldHandler?.({ type: 'text_delta', delta: 'late reply' });
    mocks.connectionId = 'replacement';
    connectionRevision.value++;
    await flushPromises();
    expect(wrapper.text()).not.toContain('late reply');
    expect(
      execute.mock.calls.filter(
        ([, init]) => JSON.parse(String(init?.body)).tool === 'communicate',
      ),
    ).toHaveLength(1);
  });

  it.each([
    { type: 'text_delta', delta: 'A single' },
    { type: 'reasoning_delta', delta: 'Work in progress' },
  ])(
    'keeps one reply when history arrives after $type and before the terminal chunk',
    async (chunk) => {
      let persisted = false;
      const reply = {
        id: 'stored-reply',
        role: 'assistant',
        senderId: 'agent-a',
        recipientId: 'user-1',
        content: 'A single reply',
        reasoning: 'Work in progress with more detail',
      };
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, options?: RequestInit) => {
          const tool = JSON.parse(String(options?.body)).tool;
          return new Response(
            JSON.stringify(
              tool === 'communicate'
                ? { streamId: 's1' }
                : {
                    result: {
                      status: 'success',
                      data: { id: 'c1', messages: persisted ? [...CHAIN, reply] : CHAIN },
                    },
                  },
            ),
          );
        }),
      );
      const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
      await flushPromises();
      await wrapper.vm.send('agent-a', 'hello');
      mocks.streamChunkHandler?.(chunk);
      persisted = true;
      await wrapper.vm.refresh();
      await flushPromises();
      const preview = wrapper.get('[data-test="streaming-part"]').element;
      expect(wrapper.find('[data-message-id="stored-reply"]').exists()).toBe(false);
      mocks.streamChunkHandler?.({
        type: 'message_snapshot',
        content: reply.content,
        reasoning: reply.reasoning,
      });
      mocks.streamChunkHandler?.({
        type: 'stream:done',
        result: {
          status: 'success',
          data: { conversationId: 'c1', storedMessageId: 'stored-reply' },
        },
      });
      await flushPromises();
      expect(wrapper.get('[data-message-id="stored-reply"]').element).toBe(preview);
    },
  );

  it('waits for the newer history response when an event supersedes a recovery refresh', async () => {
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await flushPromises();
    const requests: Array<(response: Response) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => requests.push(resolve))),
    );
    const checking = wrapper.vm.refresh();
    conversationMocks.onChunk?.({ type: 'message:delivered', data: {} });
    expect(requests).toHaveLength(2);
    const history = () =>
      new Response(
        JSON.stringify({
          result: { status: 'success', data: { id: 'c1', messages: CHAIN } },
        }),
      );
    requests[1](history());
    await expect(checking).resolves.toBe(true);
    requests[0](history());
  });

  it('keeps draft messages in place when the conversation is created', async () => {
    // Draft mount: conversationId null, so the only fetch is the streaming POST.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ streamId: 's3' }))
      .mockResolvedValueOnce(
        Response.json({
          result: {
            status: 'success',
            data: {
              id: 'new-conv',
              messages: [
                { ...CHAIN[0], senderId: 'user-1', recipientId: 'agent-a', content: 'hello' },
                { ...CHAIN[1], content: 'hi' },
              ],
            },
          },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: null } });
    await flushPromises();

    await (wrapper.vm as unknown as { send: (to: string, message: string) => Promise<void> }).send(
      'agent-a',
      'hello',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({
      tool: 'communicate',
      args: { to: 'agent-a', message: 'hello', detail: 'full' },
    });

    mocks.streamChunkHandler?.({ type: 'text_delta', delta: 'hi' });
    await flushPromises();
    const liveMessages = wrapper.findAll('[data-test="msg"]').map((message) => message.element);
    expect(liveMessages).toHaveLength(2);

    // The same Thread stays mounted while ChatView replaces the draft route.
    mocks.streamChunkHandler?.({
      type: 'stream:done',
      result: { status: 'success', data: { conversationId: 'new-conv', storedMessageId: 'm2' } },
    });
    await flushPromises();
    expect(wrapper.emitted('created')?.[0]).toEqual(['new-conv']);
    await wrapper.setProps({ conversationId: 'new-conv' });
    await vi.waitFor(() => expect(wrapper.find('[data-message-id="m2"]').exists()).toBe(true));
    const savedMessages = wrapper.findAll('[data-test="msg"]');
    expect(savedMessages).toHaveLength(2);
    expect(savedMessages[0].element).toBe(liveMessages[0]);
    expect(savedMessages[1].element).toBe(liveMessages[1]);
  });

  it('does not emit created for an existing conversation', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValue(
        new Response(JSON.stringify({ streamId: 's4', conversationId: 'c1' }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    const pending = (
      wrapper.vm as unknown as { send: (to: string, message: string) => Promise<void> }
    ).send('agent-a', 'again');
    mocks.streamChunkHandler?.({
      type: 'stream:done',
      result: { status: 'success', data: { conversationId: 'c1' } },
    });
    await pending;
    await flushPromises();
    expect(wrapper.emitted('created')).toBeUndefined();
  });

  it('highlights persisted messages by id only, never by recipientId', async () => {
    // Outbound copy of a freshly-persisted draft send (senderId = self,
    // recipientId = the agent). Highlighting matches by message id ONLY: an
    // outboundMessageId sitting in the recipient id-space must not ring the
    // message (the removed carry-across clause compared recipientId against
    // ChatView's literal 'streaming-outbound', which is never a real id).
    const chain = [
      {
        id: 'mo',
        role: 'user',
        content: 'hello agent',
        senderId: 'user-1',
        recipientId: 'agent-a',
        timestamp: '2026-10-08T01:00:00Z',
        status: 'complete',
      },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: chain } } }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, {
      props: { conversationId: 'c1', highlight: { outboundMessageId: 'agent-a' } },
    });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));
    expect(wrapper.find('[data-highlight="true"]').exists()).toBe(false);

    // The id-match contract is unchanged: a real message id still rings.
    await wrapper.setProps({ highlight: { outboundMessageId: 'mo' } });
    expect(wrapper.find('[data-highlight="true"]').exists()).toBe(true);
  });

  it('scrollToMessage scrolls the matching message into view', async () => {
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));
    const scroller = wrapper.get('[data-test="chat-transcript"]').element;
    Object.defineProperty(scroller, 'clientHeight', { value: 300 });
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 50, 400, 300));
    const message = wrapper.get('[data-message-id="m1"]').element;
    vi.spyOn(message, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 450, 200, 100));
    const vm = wrapper.vm as unknown as { scrollToMessage: (id: string) => void };
    const start = scroller.scrollTop;
    vm.scrollToMessage('m1');
    expect(scroller.scrollTop - start).toBe(300);
  });

  it('compacts the active conversation from the thread header', async () => {
    // Fresh Response per call — a shared mockResolvedValue Response's body is
    // single-read (res.json() disturbs it), so each fetch needs its own.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: { status: 'success', data: {} } }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: [] } } }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    await wrapper.find('[data-test="compact-btn"]').trigger('click');
    expect(wrapper.find('[data-test="compact-confirm"]').exists()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1); // confirm step comes first — no API call yet

    await wrapper.find('[data-test="compact-confirm"]').trigger('click');
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(3); // compact POST + post-compact reload
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('/api/execute?stream=false');
    const body = JSON.parse(String(init.body));
    expect(body.tool).toBe('compact_conversation');
    expect(body.args.conversationId).toBe('c1');
    expect(body.args.messageIds).toEqual(['m1', 'm2']);
    expect(body.args.agentId).toBe('agent-a');
    // Third call reloads the thread after compaction.
    const [reloadUrl, reloadInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(reloadUrl).toBe('/api/execute?stream=false');
    expect(JSON.parse(String(reloadInit.body)).tool).toBe('get_conversation');
    expect(wrapper.find('[data-test="compact-btn"]').exists()).toBe(true); // confirm UI reset
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(false));
  });

  it('hides the compact action when access is not auto', async () => {
    mockCan(() => 'hidden');
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));
    expect(wrapper.find('[data-test="compact-btn"]').exists()).toBe(false);
  });

  it('compacts without an agentId and surfaces the backend error when no active agent exists', async () => {
    useParticipants().__resetForTests(); // no participants → no agent summarizer
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'success', data: { id: 'c1', messages: CHAIN } } }),
          { status: 200 },
        ),
      )
      // compact POST returns a tool error (backend rejects agentId-less manual
      // compaction) — the raw error must surface in the thread error banner.
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { status: 'error', error: 'Summary agent did not complete' } }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(Thread, { props: { conversationId: 'c1' } });
    await vi.waitFor(() => expect(wrapper.find('[data-test="msg"]').exists()).toBe(true));

    await wrapper.find('[data-test="compact-btn"]').trigger('click');
    await wrapper.find('[data-test="compact-confirm"]').trigger('click');
    await flushPromises();

    const body = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body));
    expect(body.args.agentId).toBeUndefined();
    expect(body.args.messageIds).toEqual(['m1', 'm2']);
    expect(wrapper.find('[data-test="thread-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="thread-error"]').text()).toContain(
      'Summary agent did not complete',
    );
  });
});
