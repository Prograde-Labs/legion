import { describe, it, expect, vi, beforeEach } from 'vitest';
import { defineComponent } from 'vue';
import { mount } from '@vue/test-utils';

vi.mock('./useLegionApi.js', () => ({
  useLegionApi: vi.fn(() => ({
    execute: vi.fn().mockResolvedValue([]),
  })),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
});

describe('useProcesses', () => {
  it('exports processes, loading, error, refresh', async () => {
    const { useProcesses } = await import('./useProcesses.js');
    const TestComponent = defineComponent({
      setup() {
        const result = useProcesses();
        return result;
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    const { processes, loading, error, refresh } = w.vm as any;
    expect(typeof refresh).toBe('function');
    expect(Array.isArray(processes)).toBe(true);
    expect(typeof loading).toBe('boolean');
    expect(error).toBeNull();
    w.unmount();
  });

  it('calls list_processes on first use', async () => {
    const { useLegionApi } = (await import('./useLegionApi.js')) as any;
    const executeMock = vi.fn().mockResolvedValue([]);
    useLegionApi.mockReturnValue({ execute: executeMock });

    const { useProcesses } = await import('./useProcesses.js');
    const TestComponent = defineComponent({
      setup() {
        return useProcesses();
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    // Wait for async refresh
    await new Promise((r) => setTimeout(r, 0));
    expect(executeMock).toHaveBeenCalledWith(
      'list_processes',
      { status: 'all' },
      expect.anything(),
    );
    w.unmount();
  });

  it('populates processes from execute result', async () => {
    const { useLegionApi } = (await import('./useLegionApi.js')) as any;
    const fakeProcesses = [
      {
        id: 'proc-1',
        command: 'sleep',
        args: ['10'],
        cwd: '/tmp',
        tty: false,
        shell: false,
        startedAt: '2026-01-01T00:00:00Z',
        startedByParticipantId: 'op',
        pid: 1234,
        status: 'running',
        exitCode: null,
        exitedAt: null,
      },
    ];
    useLegionApi.mockReturnValue({ execute: vi.fn().mockResolvedValue(fakeProcesses) });

    const { useProcesses } = await import('./useProcesses.js');
    const TestComponent = defineComponent({
      setup() {
        return useProcesses();
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));
    expect((w.vm as any).processes).toHaveLength(1);
    expect((w.vm as any).processes[0].id).toBe('proc-1');
    w.unmount();
  });

  it('clears poll interval when last consumer unmounts', async () => {
    vi.useFakeTimers();
    const { useLegionApi } = (await import('./useLegionApi.js')) as any;
    const executeMock = vi.fn().mockResolvedValue([]);
    useLegionApi.mockReturnValue({ execute: executeMock });

    const { useProcesses } = await import('./useProcesses.js');
    const TestComponent = defineComponent({
      setup() {
        return useProcesses();
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await vi.runAllTicks();
    const callsAtMount = executeMock.mock.calls.length;

    w.unmount();
    // After unmount, advancing 10s should NOT trigger additional calls
    await vi.advanceTimersByTimeAsync(10_000);
    expect(executeMock.mock.calls.length).toBe(callsAtMount);

    vi.useRealTimers();
  });

  it('lets a slow refresh finish without a polling request superseding it', async () => {
    vi.useFakeTimers();
    const { useLegionApi } = (await import('./useLegionApi.js')) as any;
    let resolve!: (processes: unknown[]) => void;
    const promise = new Promise<unknown[]>((done) => {
      resolve = done;
    });
    const executeMock = vi.fn().mockReturnValue(promise);
    useLegionApi.mockReturnValue({ execute: executeMock });
    const { useProcesses } = await import('./useProcesses.js');
    const w = mount(defineComponent({ setup: () => useProcesses(), template: '<div/>' }));
    try {
      await vi.advanceTimersByTimeAsync(6000);
      expect(executeMock).toHaveBeenCalledTimes(1);
      resolve([{ id: 'slow-list' }]);
      await vi.advanceTimersByTimeAsync(0);
      expect((w.vm as any).processes).toEqual([{ id: 'slow-list' }]);
      expect((w.vm as any).loading).toBe(false);
    } finally {
      w.unmount();
      vi.useRealTimers();
    }
  });

  it('refresh() re-fetches and updates processes', async () => {
    const { useLegionApi } = (await import('./useLegionApi.js')) as any;
    const executeMock = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'proc-2',
          command: 'echo',
          args: [],
          cwd: '/tmp',
          tty: false,
          shell: false,
          startedAt: '2026-01-01T00:00:00Z',
          startedByParticipantId: 'op',
          pid: 999,
          status: 'exited',
          exitCode: 0,
          exitedAt: '2026-01-01T00:00:01Z',
        },
      ]);
    useLegionApi.mockReturnValue({ execute: executeMock });

    const { useProcesses } = await import('./useProcesses.js');
    const TestComponent = defineComponent({
      setup() {
        return useProcesses();
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));
    expect((w.vm as any).processes).toHaveLength(0);

    await (w.vm as any).refresh();
    expect((w.vm as any).processes).toHaveLength(1);
    expect((w.vm as any).processes[0].id).toBe('proc-2');
    w.unmount();
  });

  it('reset clears processes, loading and error', async () => {
    const { useLegionApi } = (await import('./useLegionApi.js')) as any;
    const fakeProcesses = [
      {
        id: 'proc-1',
        command: 'sleep',
        args: ['10'],
        cwd: '/tmp',
        tty: false,
        shell: false,
        startedAt: '2026-01-01T00:00:00Z',
        startedByParticipantId: 'op',
        pid: 1234,
        status: 'running',
        exitCode: null,
        exitedAt: null,
      },
    ];
    useLegionApi.mockReturnValue({
      execute: vi
        .fn()
        .mockResolvedValueOnce(fakeProcesses)
        .mockRejectedValueOnce(new Error('boom')),
    });

    const { useProcesses } = await import('./useProcesses.js');
    const TestComponent = defineComponent({
      setup() {
        return useProcesses();
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await new Promise((r) => setTimeout(r, 0));
    expect((w.vm as any).processes).toHaveLength(1);

    // Make the error non-null so the reset assertion is not vacuous.
    await (w.vm as any).refresh();
    expect((w.vm as any).error).toBe('boom');
    expect((w.vm as any).processes).toHaveLength(1);

    (w.vm as any).reset();
    expect((w.vm as any).processes).toHaveLength(0);
    expect((w.vm as any).loading).toBe(false);
    expect((w.vm as any).error).toBeNull();
    w.unmount();
  });

  it('discards a refresh that resolves after reset', async () => {
    const { useLegionApi } = (await import('./useLegionApi.js')) as any;
    let resolveExecute!: (value: unknown) => void;
    const executeMock = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveExecute = resolve;
      }),
    );
    useLegionApi.mockReturnValue({ execute: executeMock });

    const { useProcesses } = await import('./useProcesses.js');
    const TestComponent = defineComponent({
      setup() {
        return useProcesses();
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);

    // The mount-time refresh is still in flight; logging out resets the store.
    (w.vm as any).reset();
    resolveExecute([
      {
        id: 'proc-1',
        command: 'sleep',
        args: ['10'],
        cwd: '/tmp',
        tty: false,
        shell: false,
        startedAt: '2026-01-01T00:00:00Z',
        startedByParticipantId: 'op',
        pid: 1234,
        status: 'running',
        exitCode: null,
        exitedAt: null,
      },
    ]);
    await new Promise((r) => setTimeout(r, 0));

    expect((w.vm as any).processes).toHaveLength(0);
    expect((w.vm as any).loading).toBe(false);
    w.unmount();
  });

  it('pauses the poll while the document is hidden', async () => {
    vi.useFakeTimers();
    const { useLegionApi } = (await import('./useLegionApi.js')) as any;
    const executeMock = vi.fn().mockResolvedValue([]);
    useLegionApi.mockReturnValue({ execute: executeMock });

    const { useProcesses } = await import('./useProcesses.js');
    const TestComponent = defineComponent({
      setup() {
        return useProcesses();
      },
      template: '<div/>',
    });
    const w = mount(TestComponent);
    await vi.runAllTicks();
    const callsAtMount = executeMock.mock.calls.length;
    expect(callsAtMount).toBeGreaterThan(0);

    let hidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(executeMock.mock.calls.length).toBe(callsAtMount);

      hidden = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(executeMock.mock.calls.length).toBeGreaterThan(callsAtMount);
    } finally {
      delete (document as { hidden?: boolean }).hidden;
      w.unmount();
      vi.useRealTimers();
    }
  });
});
