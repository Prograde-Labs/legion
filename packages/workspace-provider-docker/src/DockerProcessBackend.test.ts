import { PassThrough } from 'node:stream';
import { vi } from 'vitest';
import type { ProcessBackendContext } from '@legion-collective/core';
import type { DockerClient, DockerExecInfo, DockerExecSession } from './DockerClient.js';
import { DockerProcessBackend } from './DockerProcessBackend.js';
import { DockerShellSignalError } from './DockerShellRunner.js';
import type { DockerShellRunner } from './DockerShellRunner.js';

function createBackend(
  signal: (pid: number, name: 'SIGTERM' | 'SIGKILL') => Promise<void>,
  inspect: () => Promise<DockerExecInfo>,
) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const session: DockerExecSession = {
    stdin: new PassThrough(),
    stdout,
    stderr,
    close: vi.fn(() => {
      stdout.destroy();
      stderr.destroy();
    }),
  };
  const client = { inspectExec: vi.fn(inspect) } as unknown as DockerClient;
  const runner = { signal: vi.fn(signal) } as unknown as DockerShellRunner;
  const context = {
    output: vi.fn(),
    exited: vi.fn(),
    error: vi.fn(),
  } satisfies ProcessBackendContext;
  const backend = new DockerProcessBackend(client, 'exec-1', session, false, context, runner, {
    pid: 42,
    ticks: '12345',
  });

  return { backend, context, runner };
}

it('rejects a missing signal target when inspect still reports running', async () => {
  vi.useFakeTimers();
  try {
    const { backend, context, runner } = createBackend(
      async (pid, signal) => {
        throw new DockerShellSignalError(pid, signal, '/bin/sh: 1: kill: No such process');
      },
      async () => ({ id: 'exec-1', running: true, exitCode: null, pid: 42 }),
    );

    const stop = expect(backend.stop({ signal: 'SIGKILL' })).rejects.toThrow(/No such process/);
    await vi.advanceTimersByTimeAsync(2000);
    await stop;
    expect(context.exited).not.toHaveBeenCalled();
    expect(runner.signal).toHaveBeenCalledWith(42, 'SIGKILL', '12345');
    expect(context.error).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('propagates signal failures while the exec still reports running', async () => {
  const { backend } = createBackend(
    async (pid, signal) => {
      throw new DockerShellSignalError(pid, signal, 'Operation not permitted');
    },
    async () => ({ id: 'exec-1', running: true, exitCode: null, pid: 42 }),
  );

  await expect(backend.stop({ signal: 'SIGKILL' })).rejects.toThrow(/Operation not permitted/);
});

it('does not report success after a delivered KILL while inspection still reports running', async () => {
  vi.useFakeTimers();
  try {
    const { backend, context } = createBackend(
      async () => {},
      async () => ({ id: 'exec-1', running: true, pid: 999, exitCode: null }),
    );
    const assertion = expect(backend.stop({ signal: 'SIGKILL' })).rejects.toThrow('did not exit');
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
    expect(context.exited).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
