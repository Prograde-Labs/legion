import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import { vi } from 'vitest';
import { DockerodeDockerClient } from './DockerodeDockerClient.js';
import { identifiedCommand, readIdentity } from './DockerExecIdentity.js';

it('rejects paired transport errors during identity negotiation without an uncaught second error', async () => {
  const transport = new PassThrough();
  const client = new DockerodeDockerClient(
    'unused',
    () => ({ getExec: () => ({ start: async () => transport }) }) as unknown as Docker,
  );
  const session = await client.startExec('id', { tty: false, stdin: true });
  const identity = readIdentity(session);
  const failure = new Error('connection lost');
  transport.destroy(failure);
  await expect(identity).rejects.toBe(failure);
  await new Promise((resolve) => setImmediate(resolve));
  expect(session.stderr?.destroyed).toBe(true);
});

it.each(['malformed', 'timeout'])(
  'never launches the user command after %s negotiation',
  async (mode) => {
    const [program, ...args] = identifiedCommand({ program: '/bin/sh', args: ['-c'] }, [
      'sh',
      '-c',
      'echo launched >&2',
    ]);
    const child = spawn(program!, args);
    const closed = once(child, 'close');
    let output = '';
    child.stderr.on('data', (data) => {
      output += data;
    });
    const stdout = new PassThrough();
    // Hide the real header, without killing the child on transport closure.
    await once(child.stdout, 'data');
    vi.useFakeTimers();
    try {
      const identity = readIdentity({
        stdin: child.stdin,
        stdout,
        close() {
          child.stdin.end();
          stdout.destroy();
        },
      });
      const assertion = expect(identity).rejects.toThrow(
        mode === 'timeout' ? /timeout/ : /invalid/,
      );
      if (mode === 'malformed') stdout.write('trace output\n');
      else await vi.advanceTimersByTimeAsync(5000);
      await assertion;
    } finally {
      vi.useRealTimers();
      child.stdin.end();
    }
    await closed;
    expect(output).not.toContain('launched');
    expect(child.exitCode).not.toBe(0);
  },
);
