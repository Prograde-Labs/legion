import { PassThrough } from 'node:stream';
import { vi } from 'vitest';
import type {
  DockerClient,
  DockerExecInfo,
  DockerExecSession,
  DockerExecSpec,
} from './DockerClient.js';
import { DockerShellRunner, DockerShellSignalError } from './DockerShellRunner.js';

function createStreams() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const close = vi.fn(() => {
    stdout.destroy();
    stderr.destroy();
  });
  const session: DockerExecSession = { stdin: new PassThrough(), stdout, stderr, close };
  return { stdout, stderr, close, session };
}

function signalNameFromScript(script: string): string {
  return `SIG${script.match(/kill -s (\w+)/)?.[1]}`;
}

it('runs scripts with shell args, merged env, cwd, and collects output', async () => {
  const streams = createStreams();
  const createExec = vi.fn(async (_spec: DockerExecSpec) => ({ id: 'exec-1' }));
  const startExec = vi.fn(async () => streams.session);
  const inspectExec = vi.fn(async (id: string): Promise<DockerExecInfo> => ({
    id,
    running: false,
    exitCode: 0,
    pid: 222,
  }));
  const client = { createExec, startExec, inspectExec } as unknown as DockerClient;

  const runner = new DockerShellRunner(
    client,
    'container-1',
    { program: '/bin/sh', args: ['-c'] },
    { BASE: '1' },
  );
  streams.stdout.write('out');
  streams.stderr.write('err');
  streams.stdout.end();
  streams.stderr.end();

  await expect(runner.run('echo hi', { cwd: '/workspace', env: { EXTRA: '2' } })).resolves.toEqual({
    exitCode: 0,
    stdout: Buffer.from('out'),
    stderr: Buffer.from('err'),
    timedOut: false,
    pid: 0,
  });
  expect(createExec).toHaveBeenCalledWith({
    containerId: 'container-1',
    cmd: ['/bin/sh', '-c', 'echo hi'],
    workingDir: '/workspace',
    env: ['BASE=1', 'EXTRA=2'],
    tty: false,
    attachStdin: false,
  });
  expect(startExec).toHaveBeenCalledWith('exec-1', { tty: false, stdin: false });
  expect(streams.close).toHaveBeenCalledTimes(1);
});

it('streams stdin to an exec only when requested', async () => {
  const streams = createStreams();
  let received = '';
  const createExec = vi.fn(async (_spec: DockerExecSpec) => ({ id: 'exec-1' }));
  const startExec = vi.fn(async () => {
    streams.session.stdin.on('data', (chunk: Buffer) => {
      received += chunk.toString();
    });
    streams.session.stdin.on('end', () => {
      streams.stdout.end();
      streams.stderr.end();
    });
    return streams.session;
  });
  const inspectExec = vi.fn(async (id: string): Promise<DockerExecInfo> => ({
    id,
    running: false,
    exitCode: 0,
    pid: 222,
  }));
  const client = { createExec, startExec, inspectExec } as unknown as DockerClient;

  const runner = new DockerShellRunner(client, 'container-1', {
    program: '/bin/sh',
    args: ['-c'],
  });
  await expect(runner.run('cat > file', { stdin: Buffer.from('payload') })).resolves.toMatchObject({
    exitCode: 0,
  });
  expect(createExec).toHaveBeenCalledWith({
    containerId: 'container-1',
    cmd: ['/bin/sh', '-c', 'cat > file'],
    workingDir: undefined,
    env: [],
    tty: false,
    attachStdin: true,
  });
  expect(startExec).toHaveBeenCalledWith('exec-1', { tty: false, stdin: true });
  expect(received).toBe('payload');
});

it('escalates timed-out commands from SIGTERM to SIGKILL', async () => {
  vi.useFakeTimers();
  try {
    const original = createStreams();
    original.stdout.write('legion:4');
    original.stdout.write('2:12345\n');
    const sessions = new Map<string, ReturnType<typeof createStreams>>([['exec-1', original]]);
    const signalsSent: string[] = [];
    let originalRunning = true;
    let killCount = 0;

    const createExec = vi.fn(async (spec: DockerExecSpec) => {
      const script = spec.cmd[spec.cmd.length - 1] ?? '';
      if (!script.includes('kill -')) return { id: 'exec-1' };
      expect(script).toContain('kill -s ' + signalNameFromScript(script).slice(3) + ' 42');
      const signalName = signalNameFromScript(script);
      signalsSent.push(signalName);
      const id = `kill-${++killCount}`;
      sessions.set(id, createStreams());
      if (signalName === 'SIGKILL') {
        originalRunning = false;
        original.stdout.end();
        original.stderr.end();
      }
      return { id };
    });
    const startExec = vi.fn(async (execId: string) => {
      const entry = sessions.get(execId);
      if (!entry) throw new Error(`unknown exec ${execId}`);
      if (execId !== 'exec-1') {
        entry.stdout.end();
        entry.stderr.end();
      }
      return entry.session;
    });
    const inspectExec = vi.fn(async (id: string): Promise<DockerExecInfo> => {
      if (id === 'exec-1') {
        return { id, running: originalRunning, exitCode: originalRunning ? null : 137, pid: 123 };
      }
      return { id, running: false, exitCode: 0, pid: 456 };
    });
    const client = { createExec, startExec, inspectExec } as unknown as DockerClient;
    const runner = new DockerShellRunner(client, 'c1', { program: '/bin/sh', args: ['-c'] });

    const promise = runner.run('sleep 10', { timeoutMs: 100 });
    const assertion = expect(promise).resolves.toEqual({
      exitCode: 137,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      timedOut: true,
      pid: 42,
    });

    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    expect(signalsSent).toEqual(['SIGTERM', 'SIGKILL']);
    expect(original.close).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('runs signal kill commands without recursive timeout escalation', async () => {
  vi.useFakeTimers();
  try {
    const streams = createStreams();
    const createExec = vi.fn(async () => ({ id: 'kill-1' }));
    const startExec = vi.fn(async () => streams.session);
    const inspectExec = vi.fn(async (id: string): Promise<DockerExecInfo> => ({
      id,
      running: true,
      exitCode: null,
      pid: 999,
    }));
    const client = { createExec, startExec, inspectExec } as unknown as DockerClient;
    const runner = new DockerShellRunner(client, 'c1', { program: '/bin/sh', args: ['-c'] });

    const promise = runner.signal(42, 'SIGKILL', '12345');
    const assertion = expect(promise).rejects.toThrow(/timed out after 5000ms/i);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(createExec).toHaveBeenCalledTimes(1);
    expect(createExec.mock.calls[0][0].cmd).toEqual([
      '/bin/sh',
      '-c',
      expect.stringContaining('kill -s KILL 42'),
    ]);
    expect(streams.close).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('validates pids and surfaces kill command failures', async () => {
  const streams = createStreams();
  const createExec = vi.fn(async () => ({ id: 'kill-1' }));
  const startExec = vi.fn(async () => {
    streams.stderr.end('No such process');
    streams.stdout.end();
    return streams.session;
  });
  const inspectExec = vi.fn(async (id: string): Promise<DockerExecInfo> => ({
    id,
    running: false,
    exitCode: 1,
    pid: 456,
  }));
  const client = { createExec, startExec, inspectExec } as unknown as DockerClient;
  const runner = new DockerShellRunner(client, 'c1', { program: '/bin/sh', args: ['-c'] });

  await expect(runner.signal(0, 'SIGTERM', '12345')).rejects.toThrow(
    'Invalid container process id',
  );
  await expect(runner.signal(1.5, 'SIGTERM', '12345')).rejects.toThrow(
    'Invalid container process id',
  );
  expect(createExec).not.toHaveBeenCalled();

  const error = await runner.signal(42, 'SIGTERM', '12345').catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(DockerShellSignalError);
  expect(error).toMatchObject({
    message: expect.stringMatching(/No such process/),
    processMissing: true,
  });
  expect(createExec).toHaveBeenCalledWith({
    containerId: 'c1',
    cmd: ['/bin/sh', '-c', expect.stringContaining('kill -s TERM 42')],
    workingDir: '/',
    env: [],
    tty: false,
    attachStdin: false,
  });
});

it('propagates escalation failures instead of swallowing them', async () => {
  vi.useFakeTimers();
  try {
    const original = createStreams();
    original.stdout.write('legion:4');
    original.stdout.write('2:12345\n');
    const sessions = new Map<string, ReturnType<typeof createStreams>>([['exec-1', original]]);
    const signalsSent: string[] = [];
    let killCount = 0;

    const createExec = vi.fn(async (spec: DockerExecSpec) => {
      const script = spec.cmd[spec.cmd.length - 1] ?? '';
      if (!script.includes('kill -')) return { id: 'exec-1' };
      signalsSent.push(signalNameFromScript(script));
      const id = `kill-${++killCount}`;
      sessions.set(id, createStreams());
      return { id };
    });
    const startExec = vi.fn(async (execId: string) => {
      const entry = sessions.get(execId);
      if (!entry) throw new Error(`unknown exec ${execId}`);
      if (execId !== 'exec-1') {
        entry.stderr.end(execId === 'kill-2' ? 'operation not permitted' : '');
        entry.stdout.end();
      }
      return entry.session;
    });
    const inspectExec = vi.fn(async (id: string): Promise<DockerExecInfo> => {
      if (id === 'exec-1') return { id, running: true, exitCode: null, pid: 123 };
      return { id, running: false, exitCode: id === 'kill-2' ? 1 : 0, pid: 456 };
    });
    const client = { createExec, startExec, inspectExec } as unknown as DockerClient;
    const runner = new DockerShellRunner(client, 'c1', { program: '/bin/sh', args: ['-c'] });

    const promise = runner.run('slow', { timeoutMs: 100 });
    const assertion = expect(promise).rejects.toThrow(/operation not permitted/);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(1200);
    await assertion;
    expect(signalsSent).toEqual(['SIGTERM', 'SIGKILL']);
    expect(original.close).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('rejects instead of hanging when the process does not exit after SIGKILL', async () => {
  vi.useFakeTimers();
  try {
    const original = createStreams();
    original.stdout.write('legion:4');
    original.stdout.write('2:12345\n');
    const sessions = new Map<string, ReturnType<typeof createStreams>>([['exec-1', original]]);
    const signalsSent: string[] = [];
    let killCount = 0;

    const createExec = vi.fn(async (spec: DockerExecSpec) => {
      const script = spec.cmd[spec.cmd.length - 1] ?? '';
      if (!script.includes('kill -')) return { id: 'exec-1' };
      signalsSent.push(signalNameFromScript(script));
      const id = `kill-${++killCount}`;
      sessions.set(id, createStreams());
      return { id };
    });
    const startExec = vi.fn(async (execId: string) => {
      const entry = sessions.get(execId);
      if (!entry) throw new Error(`unknown exec ${execId}`);
      if (execId !== 'exec-1') {
        entry.stdout.end();
        entry.stderr.end();
      }
      return entry.session;
    });
    const inspectExec = vi.fn(async (id: string): Promise<DockerExecInfo> => {
      if (id === 'exec-1') return { id, running: true, exitCode: null, pid: 123 };
      return { id, running: false, exitCode: 0, pid: 456 };
    });
    const client = { createExec, startExec, inspectExec } as unknown as DockerClient;
    const runner = new DockerShellRunner(client, 'c1', { program: '/bin/sh', args: ['-c'] });

    const promise = runner.run('stuck', { timeoutMs: 100 });
    const assertion = expect(promise).rejects.toThrow(/did not exit after SIGKILL/);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1100);
    await assertion;
    expect(signalsSent).toEqual(['SIGTERM', 'SIGKILL']);
    expect(original.close).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('propagates inspect failures during timeout escalation', async () => {
  vi.useFakeTimers();
  try {
    const streams = createStreams();
    const createExec = vi.fn(async () => ({ id: 'exec-1' }));
    const startExec = vi.fn(async () => streams.session);
    streams.stdout.write('legion:42:12345\n');
    let inspectCalls = 0;
    const inspectExec = vi.fn(async (id: string): Promise<DockerExecInfo> => {
      inspectCalls += 1;
      if (inspectCalls === 1) return { id, running: true, exitCode: null, pid: 123 };
      throw new Error('docker inspect failed');
    });
    const client = { createExec, startExec, inspectExec } as unknown as DockerClient;
    const runner = new DockerShellRunner(client, 'c1', { program: '/bin/sh', args: ['-c'] });

    const promise = runner.run('slow', { timeoutMs: 10 });
    const assertion = expect(promise).rejects.toThrow('docker inspect failed');
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(streams.close).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
