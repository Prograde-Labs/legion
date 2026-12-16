import { PassThrough } from 'node:stream';
import { vi } from 'vitest';
import type { ProcessBackendContext } from '../../../process/ProcessBackend.js';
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
  const backend = new DockerProcessBackend(client, 'exec-1', session, false, context, runner);
  backend.pid = 42;
  return { backend, context, runner };
}

it('treats a missing process signal target as stopped even if inspect still reports running', async () => {
  vi.useFakeTimers();
  try {
    const { backend, context, runner } = createBackend(
      async (pid, signal) => {
        throw new DockerShellSignalError(pid, signal, '/bin/sh: 1: kill: No such process');
      },
      async () => ({ id: 'exec-1', running: true, exitCode: null, pid: 42 }),
    );

    const stop = backend.stop({ signal: 'SIGKILL' });
    await vi.advanceTimersByTimeAsync(2000);
    await expect(stop).resolves.toBeUndefined();
    expect(runner.signal).toHaveBeenCalledWith(42, 'SIGKILL');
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
