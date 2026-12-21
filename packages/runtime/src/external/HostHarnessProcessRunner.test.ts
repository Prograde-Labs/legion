import { HostHarnessProcessRunner } from './HostHarnessProcessRunner.js';

describe('HostHarnessProcessRunner', () => {
  it('captures stdout/stderr and exit code', async () => {
    const runner = new HostHarnessProcessRunner();
    const result = await runner.run({
      command: process.execPath,
      args: ['-e', 'console.log("out"); console.error("err");'],
      cwd: process.cwd(),
      signal: new AbortController().signal,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('out');
    expect(result.stderr.trim()).toBe('err');
  });

  it('kills the process tree on timeout', async () => {
    const runner = new HostHarnessProcessRunner();
    const result = await runner.run({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 25,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode === null || result.signal !== null).toBe(true);
  });

  it('reports spawn failure as a typed error', async () => {
    const runner = new HostHarnessProcessRunner();
    await expect(
      runner.run({
        command: '/definitely/missing/harness',
        args: [],
        cwd: process.cwd(),
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ failure: 'spawn_failed' });
  });

  it('reports cancellation when the abort signal fires', async () => {
    const runner = new HostHarnessProcessRunner();
    const controller = new AbortController();
    const pending = runner.run({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 25);
    const result = await pending;
    expect(result.aborted).toBe(true);
  });

  it('reports output limit exceeded', async () => {
    const runner = new HostHarnessProcessRunner();
    const result = await runner.run({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(4096))'],
      cwd: process.cwd(),
      signal: new AbortController().signal,
      maxOutputBytes: 64,
    });
    expect(result.outputLimitExceeded).toBe(true);
  });

  it('allows output larger than the previous 1 MiB default', async () => {
    const runner = new HostHarnessProcessRunner();
    const bytes = 2 * 1024 * 1024;
    const result = await runner.run({
      command: process.execPath,
      args: ['-e', `process.stdout.write("x".repeat(${bytes}))`],
      cwd: process.cwd(),
      signal: new AbortController().signal,
    });
    expect(result.outputLimitExceeded).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toHaveLength(bytes);
  });
});
