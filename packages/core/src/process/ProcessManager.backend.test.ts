import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { ProcessBackend, ProcessBackendContext } from './ProcessBackend.js';
import { ProcessManager } from './ProcessManager.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';

function backend(
  ctx: ProcessBackendContext,
  options: { pid?: number; exitOnStop?: boolean } = {},
): ProcessBackend & { stdin: string[]; resized: number[][]; stopped: string[] } {
  const instance = {
    pid: options.pid ?? 4242,
    stdin: [] as string[],
    resized: [] as number[][],
    stopped: [] as string[],
    async writeInput(data: string, eof?: boolean) {
      instance.stdin.push(`${data}:${eof === true}`);
    },
    resize(cols: number, rows: number) {
      instance.resized.push([cols, rows]);
    },
    async stop(opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number }) {
      instance.stopped.push(opts?.signal ?? 'SIGTERM');
      if (options.exitOnStop !== false) {
        ctx.exited({ exitCode: null, signal: opts?.signal ?? 'SIGTERM' });
      }
    },
  };
  return instance;
}

it('records backend output in the process log and routes input, resize, and stop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-backend-'));
  const manager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  let context!: ProcessBackendContext;
  try {
    const handle = await manager.startBackend(
      { command: 'cat', workspaceId: 'ws-1', tty: true, cols: 80, rows: 24 },
      'alice',
      async (ctx) => {
        context = ctx;
        return backend(ctx);
      },
    );
    expect(handle.workspaceId).toBe('ws-1');
    expect(handle.pid).toBe(4242);
    context.output('combined', Buffer.from('hello'));
    expect((await manager.inspect(handle.id))?.status).toBe('running');
    expect((await manager.readOutput(handle.id)).data.toString()).toBe('hello');
    await manager.writeInput(handle.id, 'abc', false);
    await manager.writeInput(handle.id, '', true);
    const resizeResult = manager.resize(handle.id, 120, 40);
    if (resizeResult instanceof Promise) await resizeResult;
    await manager.stop(handle.id);
    expect((await manager.inspect(handle.id))?.status).toBe('killed');
    expect(
      (await readFile(join(root, '.legion', 'processes', handle.id, 'output.log'))).toString(),
    ).toBe('hello');
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects executeBackend on pre-start and post-start backend errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-backend-'));
  const manager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  try {
    const preStart = new Error('backend failed before start');
    await expect(
      manager.executeBackend(
        { command: 'pre', workspaceId: 'ws-1' },
        'alice',
        async (ctx) => {
          ctx.error(preStart);
          return backend(ctx, { exitOnStop: false });
        },
        { timeoutMs: 1000 },
      ),
    ).rejects.toBe(preStart);

    const postStart = new Error('backend failed after start');
    await expect(
      manager.executeBackend(
        { command: 'post', workspaceId: 'ws-1' },
        'alice',
        async (ctx) => {
          const instance = backend(ctx, { exitOnStop: false });
          setImmediate(() => ctx.error(postStart));
          return instance;
        },
        { timeoutMs: 1000 },
      ),
    ).rejects.toBe(postStart);

    const recorded = await manager.list({ workspaceId: 'ws-1' });
    expect(recorded).toHaveLength(2);
    expect(recorded.every((process) => process.status === 'abandoned')).toBe(true);
    expect(recorded.every((process) => process.exitCode === null)).toBe(true);
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('collects backend output for one-shot execute and stops on timeout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-backend-'));
  const manager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  try {
    const result = await manager.executeBackend(
      { command: 'quick', workspaceId: 'ws-1' },
      'alice',
      async (ctx) => {
        const b = backend(ctx, { exitOnStop: false });
        setImmediate(() => {
          ctx.output('stdout', Buffer.from('out'));
          ctx.output('stderr', Buffer.from('err'));
          ctx.exited({ exitCode: 7 });
        });
        return b;
      },
      { timeoutMs: 1000 },
    );
    expect(result).toMatchObject({ exitCode: 7, stdout: 'out', stderr: 'err', timedOut: false });

    let stopCalled = false;
    const timedOut = await manager.executeBackend(
      { command: 'slow', workspaceId: 'ws-1' },
      'alice',
      async (ctx) => {
        const b = backend(ctx, { exitOnStop: false });
        const original = b.stop;
        b.stop = async (opts) => {
          stopCalled = true;
          await original(opts);
          ctx.exited({ exitCode: null, signal: 'SIGTERM' });
        };
        return b;
      },
      { timeoutMs: 20 },
    );
    expect(timedOut.timedOut).toBe(true);
    expect(stopCalled).toBe(true);
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('propagates failed backend termination on timeout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-backend-'));
  const manager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  try {
    await expect(
      manager.executeBackend(
        { command: 'slow' },
        'alice',
        async (ctx) => {
          const b = backend(ctx);
          const stop = b.stop;
          let failed = false;
          b.stop = async (opts) => {
            if (!failed) {
              failed = true;
              throw new Error('termination failed');
            }
            await stop(opts);
          };
          return b;
        },
        { timeoutMs: 10 },
      ),
    ).rejects.toThrow('termination failed');
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('does not treat backend errors as confirmed stops', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-backend-'));
  const manager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  try {
    const handle = await manager.startBackend({ command: 'slow' }, 'alice', async (ctx) => ({
      ...backend(ctx),
      async stop() {
        ctx.error(new Error('lost transport'));
      },
    }));
    await expect(manager.stop(handle.id)).rejects.toThrow('lost transport');
    expect(manager.get(handle.id)?.status).toBe('abandoned');
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
