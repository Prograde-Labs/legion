import { describe, it, expect, vi, beforeEach } from 'vitest';
import { defineComponent } from 'vue';
import { mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';

// Capture the onChunk handler from useToolStream so tests can emit chunks
let capturedOnChunk: ((chunk: unknown) => void) | null = null;
let currentWatchArgs: (() => unknown) | null = null;
const connection = ref<string | null>('conn-test');
const startMock = vi.fn().mockResolvedValue(undefined);
const cancelMock = vi.fn().mockResolvedValue(undefined);

// Real refs so the composable's watch on procStream.error observes changes.
const streamMocks = vi.hoisted(() => ({
  error: null as { value: string | null } | null,
  active: null as { value: boolean } | null,
}));

vi.mock('./useToolStream.js', async () => {
  const { ref } = await import('vue');
  const error = ref<string | null>(null);
  const active = ref(false);
  streamMocks.error = error;
  streamMocks.active = active;
  return {
    useToolStream: (
      _tool: string,
      args: () => unknown,
      opts?: { onChunk?: (c: unknown) => void },
    ) => {
      capturedOnChunk = opts?.onChunk ?? null;
      currentWatchArgs = args;
      return {
        start: startMock,
        cancel: cancelMock,
        detach: vi.fn(),
        chunks: { value: [] },
        done: { value: false },
        error,
        active,
        cancelling: { value: false },
        conversationId: { value: null },
        result: { value: null },
      };
    },
  };
});

vi.mock('./useWebSocket.js', () => ({
  useWebSocket: () => ({
    getConnectionId: () => connection.value,
    connect: vi.fn(),
    disconnect: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    send: vi.fn(),
    onStreamChunk: vi.fn(() => () => {}),
  }),
}));

const executeMock = vi.fn();
vi.mock('./useLegionApi.js', () => ({
  useLegionApi: () => ({ execute: executeMock }),
}));

const RUNNING_HANDLE = {
  id: 'proc-1',
  command: 'sleep',
  args: ['30'],
  cwd: '/tmp',
  tty: false,
  shell: false,
  startedAt: '2026-01-01T00:00:00.000Z',
  startedByParticipantId: 'op',
  pid: 9999,
  status: 'running',
  exitCode: null,
  exitedAt: null,
};

const EXITED_HANDLE = {
  ...RUNNING_HANDLE,
  status: 'exited',
  exitCode: 0,
  exitedAt: '2026-01-01T00:00:30.000Z',
};

function emitChunk(chunk: unknown): void {
  if (capturedOnChunk) capturedOnChunk(chunk);
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedOnChunk = null;
  currentWatchArgs = null;
  connection.value = 'conn-test';
  // Keep the refs themselves (the mock factory runs once per module graph);
  // clear only their values between tests.
  if (streamMocks.error) streamMocks.error.value = null;
  if (streamMocks.active) streamMocks.active.value = false;
  vi.resetModules();
});

describe('useProcess', () => {
  it('restarts a gapped watch without waiting for the detached stream to cancel', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa('a'), from: 0 });
    const w = mount(defineComponent({ setup: () => useProcess('proc-1'), template: '<div/>' }));
    await new Promise((r) => setTimeout(r, 0));

    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    cancelMock.mockReturnValueOnce(promise);
    emitChunk({ type: 'process:output', offset: 4, data: btoa('e') });
    emitChunk({ type: 'process:output', offset: 5, data: btoa('f') });
    expect((w.vm as any).chunks.join('')).toBe('a');
    await nextTick();
    expect(startMock).toHaveBeenCalledTimes(2);
    expect(currentWatchArgs?.()).toEqual({ processId: 'proc-1', from: 1 });
    emitChunk({ type: 'process:output', offset: 1, replay: true, data: btoa('bcdef') });
    expect((w.vm as any).chunks.join('')).toBe('abcdef');
    resolve();
    w.unmount();
  });

  it('resumes at the last byte without duplicating output or corrupting split UTF-8', async () => {
    const { useProcess } = await import('./useProcess.js');
    const bytes = new TextEncoder().encode('é中🙂');
    const encoded = (part: Uint8Array) => btoa(String.fromCharCode(...part));
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: encoded(bytes.subarray(0, 1)), from: 0 });
    const w = mount(defineComponent({ setup: () => useProcess('proc-1'), template: '<div/>' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(currentWatchArgs?.()).toEqual({ processId: 'proc-1', from: 1 });
    emitChunk({ type: 'process:output', offset: 0, data: encoded(bytes.subarray(0, 4)) });
    connection.value = 'conn-reconnected';
    await nextTick();
    expect(startMock).toHaveBeenCalledTimes(2);
    expect(currentWatchArgs?.()).toEqual({ processId: 'proc-1', from: 4 });
    emitChunk({ type: 'process:output', offset: 4, data: encoded(bytes.subarray(4)) });
    expect((w.vm as any).chunks.join('')).toBe('é中🙂');
    w.unmount();
  });

  it('marks a truncated replay and skips any incomplete leading UTF-8 bytes', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(EXITED_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa('\xa9tail'), from: 4 });
    const w = mount(defineComponent({ setup: () => useProcess('proc-1'), template: '<div/>' }));
    await new Promise((r) => setTimeout(r, 0));
    expect((w.vm as any).truncated).toBe(true);
    expect((w.vm as any).chunks.join('')).toBe('tail');
    w.unmount();
  });

  it('fetches handle on load', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa('hello'), totalBytes: 5, from: 0 });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    expect((w.vm as any).handle?.id).toBe('proc-1');
    w.unmount();
  });

  it('loads output tail for running process', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa('hello world'), totalBytes: 11, from: 0 });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));
    expect((w.vm as any).chunks).toContain('hello world');
    w.unmount();
  });

  it('starts watch_process stream for running process', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa(''), totalBytes: 0, from: 0 });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));
    expect(startMock).toHaveBeenCalled();
    w.unmount();
  });

  it('does not start stream for exited process', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(EXITED_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa('old output'), totalBytes: 10, from: 0 });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));
    expect(startMock).not.toHaveBeenCalled();
    w.unmount();
  });

  it('appends chunk on process:output stream chunk', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa(''), totalBytes: 0, from: 0 });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));

    emitChunk({
      type: 'process:output',
      processId: 'proc-1',
      stream: 'stdout',
      data: btoa('new line\n'),
    });
    await nextTick();

    expect((w.vm as any).chunks).toContain('new line\n');
    w.unmount();
  });

  it('updates handle status on process:exited stream chunk', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa(''), totalBytes: 0, from: 0 });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));

    emitChunk({ type: 'process:exited', processId: 'proc-1', exitCode: 0, signal: null });
    await nextTick();

    expect((w.vm as any).handle?.status).toBe('exited');
    expect((w.vm as any).handle?.exitCode).toBe(0);
    w.unmount();
  });

  it('surfaces a stream error into the composable error', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa(''), totalBytes: 0, from: 0 });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));

    streamMocks.error!.value = 'watch stream failed';
    await nextTick();

    expect((w.vm as any).error).toBe('watch stream failed');
    w.unmount();
  });

  it('clears a stale stream error when the stream restarts or output resumes', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa(''), totalBytes: 0, from: 0 });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));

    streamMocks.error!.value = 'watch stream failed';
    await nextTick();
    expect((w.vm as any).error).toBe('watch stream failed');

    // Reconnect: the stream becomes active again → stale error is cleared.
    streamMocks.active!.value = true;
    await nextTick();
    expect((w.vm as any).error).toBeNull();

    streamMocks.error!.value = 'watch stream failed again';
    await nextTick();
    expect((w.vm as any).error).toBe('watch stream failed again');

    // First output chunk after an error clears it too.
    emitChunk({
      type: 'process:output',
      processId: 'proc-1',
      stream: 'stdout',
      data: btoa('resumed\n'),
    });
    await nextTick();
    expect((w.vm as any).error).toBeNull();
    expect((w.vm as any).chunks).toContain('resumed\n');
    w.unmount();
  });

  it('cancels stream on unmount', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa(''), totalBytes: 0, from: 0 });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));

    w.unmount();
    expect(cancelMock).toHaveBeenCalled();
  });

  it('stop() calls stop_process and updates handle', async () => {
    const { useProcess } = await import('./useProcess.js');
    const stoppedHandle = {
      ...RUNNING_HANDLE,
      status: 'killed',
      exitCode: null,
      exitedAt: '2026-01-01T00:01:00.000Z',
    };
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa(''), totalBytes: 0, from: 0 });
    executeMock.mockResolvedValueOnce(stoppedHandle);

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));

    await (w.vm as any).stop();
    expect(executeMock).toHaveBeenCalledWith('stop_process', { id: 'proc-1' });
    expect((w.vm as any).handle?.status).toBe('killed');
    w.unmount();
  });

  it('send() calls write_process_input', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(RUNNING_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa(''), totalBytes: 0, from: 0 });
    executeMock.mockResolvedValueOnce({ ok: true });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));

    await (w.vm as any).send('hello\n');
    expect(executeMock).toHaveBeenCalledWith('write_process_input', {
      id: 'proc-1',
      data: 'hello\n',
    });
    w.unmount();
  });

  it('del() calls delete_process', async () => {
    const { useProcess } = await import('./useProcess.js');
    executeMock.mockResolvedValueOnce(EXITED_HANDLE);
    executeMock.mockResolvedValueOnce({ data: btoa(''), totalBytes: 0, from: 0 });
    executeMock.mockResolvedValueOnce({ ok: true, id: 'proc-1' });

    const TestComponent = defineComponent({
      setup() {
        return useProcess('proc-1');
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));

    await (w.vm as any).del();
    expect(executeMock).toHaveBeenCalledWith('delete_process', { id: 'proc-1' });
    w.unmount();
  });
});
