import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { FileStorage } from '../storage/FileStorage.js';
import { createDatabase } from '../storage/sql/Database.js';
import { runMigrations } from '../storage/sql/Migrations.js';
import { SqlStorage } from '../storage/sql/SqlStorage.js';
import { writeMeta } from './process-storage.js';
import { readMeta } from './process-storage.js';
import { ProcessManager } from './ProcessManager.js';
import type { ProcessMeta } from '@legion-collective/types';
import { watchProcessTool } from '../tools/watch-process-tool.js';
import type { ToolContext } from '../tools/Tool.js';

// ── Fake spawner ────────────────────────────────────────────────────────────

class FakeChild extends EventEmitter {
  stdin = {
    write: vi.fn((_data: Buffer, cb?: (err?: Error | null) => void) => {
      cb?.();
    }),
    end: vi.fn(),
  };
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid = 9999;
  killed = false;
  kill(signal?: string): boolean {
    this.killed = true;
    // Auto-emit exit (and close) so stop() resolves in tests
    setImmediate(() => {
      const code = signal === 'SIGKILL' ? null : 0;
      this.emit('exit', code, signal ?? null);
      this.emit('close', code, signal ?? null);
    });
    return true;
  }
}

function makeFakeSpawn(child: FakeChild) {
  return vi.fn().mockReturnValue(child);
}

async function makeManager(fakeChild?: FakeChild) {
  const dir = await mkdtemp(join(tmpdir(), 'legion-pm-'));
  // Match production layout: FileStorage root = <workspace>/.legion
  const storage = new FileStorage(join(dir, '.legion'));
  const child = fakeChild ?? new FakeChild();
  const manager = new ProcessManager({
    storage,
    workspaceRoot: dir,
    spawn: makeFakeSpawn(child) as any,
    ptySpawn: vi.fn() as any,
  });
  return { manager, storage, dir, child };
}

// ── Fake PTY ────────────────────────────────────────────────────────────────

class FakePty extends EventEmitter {
  readonly pid = 8888;
  readonly cols = 80;
  readonly rows = 24;
  readonly process = '';
  handleFlowControl = false;
  killed = false;
  private exitEmitted = false;

  onData(cb: (data: string) => void): { dispose(): void } {
    this.on('data', cb);
    return { dispose: () => this.off('data', cb) };
  }

  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.on('exit', cb);
    return { dispose: () => this.off('exit', cb) };
  }

  resize(_columns: number, _rows: number): void {}

  clear(): void {}

  write(_data: string | Buffer): void {}

  kill(signal?: string): void {
    if (this.exitEmitted) return;
    this.killed = true;
    this.exitEmitted = true;
    setImmediate(() =>
      this.emit('exit', {
        exitCode: signal === 'SIGKILL' ? undefined : 0,
        signal: signal === 'SIGKILL' ? 9 : undefined,
      }),
    );
  }

  pause(): void {}

  resume(): void {}
}

async function makePtyManager(fakePty?: FakePty) {
  const dir = await mkdtemp(join(tmpdir(), 'legion-pm-pty-'));
  const storage = new FileStorage(join(dir, '.legion'));
  const ptyChild = fakePty ?? new FakePty();
  const ptySpawn = vi.fn().mockReturnValue(ptyChild);
  const manager = new ProcessManager({
    storage,
    workspaceRoot: dir,
    spawn: vi.fn() as any,
    ptySpawn: ptySpawn as any,
  });
  return { manager, storage, dir, ptyChild, ptySpawn };
}

// ── reconcileOnStartup ───────────────────────────────────────────────────────

describe('ProcessManager.reconcileOnStartup', () => {
  it('marks stale running entries as abandoned', async () => {
    const { manager, storage, dir } = await makeManager();
    const stale: ProcessMeta = {
      id: 'proc-stale-1',
      command: 'sleep',
      args: ['999'],
      cwd: dir,
      tty: false,
      shell: false,
      startedAt: '2026-01-01T00:00:00.000Z',
      startedByParticipantId: 'user-1',
      pid: 11111,
      status: 'running',
      exitCode: null,
      exitedAt: null,
    };
    const scoped = storage.scope('processes');
    await writeMeta(scoped, stale);

    await manager.reconcileOnStartup();

    const updated = await readMeta(scoped, 'proc-stale-1');
    expect(updated?.status).toBe('abandoned');
    expect(updated?.exitCode).toBeNull();
    expect(updated?.exitedAt).not.toBeNull();
    expect(updated?.abandonedReason).toBe('parent_unclean_shutdown');
    await rm(dir, { recursive: true, force: true });
  });

  it('leaves clean entries untouched', async () => {
    const { manager, storage, dir } = await makeManager();
    const clean: ProcessMeta = {
      id: 'proc-clean-1',
      command: 'echo',
      args: [],
      cwd: dir,
      tty: false,
      shell: false,
      startedAt: '2026-01-01T00:00:00.000Z',
      startedByParticipantId: 'user-1',
      pid: 22222,
      status: 'exited',
      exitCode: 0,
      exitedAt: '2026-01-01T00:01:00.000Z',
    };
    const scoped = storage.scope('processes');
    await writeMeta(scoped, clean);

    await manager.reconcileOnStartup();

    const result = await readMeta(scoped, 'proc-clean-1');
    expect(result?.status).toBe('exited');
    await rm(dir, { recursive: true, force: true });
  });
});

// ── start ────────────────────────────────────────────────────────────────────

describe('ProcessManager.start', () => {
  it('passes a shell command line intact to an interactive PTY', async () => {
    const { manager, ptySpawn, dir } = await makePtyManager();
    const command = 'printf "%s" "two words"';
    const handle = await manager.start({ command, tty: true, shell: true }, 'user-1');
    if (process.platform === 'win32') {
      expect(ptySpawn).toHaveBeenCalledWith(
        process.env.ComSpec || 'cmd.exe',
        `/d /s /c "${command}"`,
        expect.anything(),
      );
    } else {
      expect(ptySpawn).toHaveBeenCalledWith('/bin/sh', ['-c', command], expect.anything());
    }
    await manager.stop(handle.id);
    await rm(dir, { recursive: true, force: true });
  });

  it.each([undefined, 'vt100'])('sets the PTY terminal type (override: %s)', async (term) => {
    const { manager, ptySpawn, dir } = await makePtyManager();
    const process = await manager.start(
      { command: 'sh', tty: true, env: term ? { TERM: term } : undefined },
      'user-1',
    );
    expect(ptySpawn).toHaveBeenCalledWith(
      'sh',
      [],
      expect.objectContaining({
        name: term ?? 'xterm-256color',
        env: expect.objectContaining({ TERM: term ?? 'xterm-256color' }),
      }),
    );
    await manager.stop(process.id);
    await rm(dir, { recursive: true, force: true });
  });

  it('spawns process, persists running meta, returns handle', async () => {
    const { manager, child, dir } = await makeManager();

    const handle = await manager.start({ command: 'sleep', args: ['10'], cwd: dir }, 'user-1');

    expect(handle.command).toBe('sleep');
    expect(handle.status).toBe('running');
    expect(handle.pid).toBe(9999);
    expect(handle.id).toMatch(/^proc-/);

    const got = manager.get(handle.id);
    expect(got).toBeDefined();
    expect(got?.status).toBe('running');

    await rm(dir, { recursive: true, force: true });
  });

  it('returns error result on spawn failure (ENOENT)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'legion-pm-'));
    const badChild = new FakeChild();
    const spawnFn = vi.fn().mockImplementation(() => {
      setImmediate(() => {
        const err = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
        badChild.emit('error', err);
      });
      return badChild;
    });
    // Match production layout
    const storage = new FileStorage(join(dir, '.legion'));
    const manager = new ProcessManager({
      storage,
      workspaceRoot: dir,
      spawn: spawnFn as any,
      ptySpawn: vi.fn() as any,
    });

    await expect(manager.start({ command: 'does-not-exist' }, 'user-1')).rejects.toThrow('ENOENT');

    await rm(dir, { recursive: true, force: true });
  });
});

// ── stop ─────────────────────────────────────────────────────────────────────

describe('ProcessManager.stop', () => {
  it('sends SIGTERM and resolves after exit', async () => {
    const { manager, child, dir } = await makeManager();
    const handle = await manager.start({ command: 'sleep', args: ['999'] }, 'user-1');

    await manager.stop(handle.id);

    const updated = manager.get(handle.id);
    expect(['killed', 'exited']).toContain(updated?.status);
    expect(child.killed).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it('errors on non-running process', async () => {
    const { manager, dir } = await makeManager();
    await expect(manager.stop('proc-does-not-exist')).rejects.toThrow();
    await rm(dir, { recursive: true, force: true });
  });
});

// ── writeInput ────────────────────────────────────────────────────────────────

describe('ProcessManager.writeInput', () => {
  it('writes data to child stdin in pipe mode', async () => {
    const { manager, child, dir } = await makeManager();
    const handle = await manager.start({ command: 'cat' }, 'user-1');

    await manager.writeInput(handle.id, 'hello\n');
    expect(child.stdin.write).toHaveBeenCalledWith(Buffer.from('hello\n'), expect.any(Function));
    await rm(dir, { recursive: true, force: true });
  });

  it('closes stdin on eof:true', async () => {
    const { manager, child, dir } = await makeManager();
    const handle = await manager.start({ command: 'cat' }, 'user-1');

    await manager.writeInput(handle.id, '', true);
    expect(child.stdin.end).toHaveBeenCalled();
    await rm(dir, { recursive: true, force: true });
  });
});

// ── subscribe ─────────────────────────────────────────────────────────────────

describe('ProcessManager.resize', () => {
  it('resizes a live PTY and rejects a resize after exit', async () => {
    const { manager, ptyChild, dir } = await makePtyManager();
    const resize = vi.spyOn(ptyChild, 'resize');
    const handle = await manager.start({ command: 'sh', tty: true }, 'user-1');
    manager.resize(handle.id, 100, 35);
    expect(resize).toHaveBeenCalledWith(100, 35);
    expect(() => manager.resize(handle.id, 1.5, 35)).toThrow(/dimensions/);
    await manager.stop(handle.id);
    expect(() => manager.resize(handle.id, 100, 35)).toThrow(/not running/);
    expect(resize).toHaveBeenCalledTimes(1);
    await rm(dir, { recursive: true, force: true });
  });

  it('rejects resize for a pipe process', async () => {
    const { manager, dir } = await makeManager();
    const handle = await manager.start({ command: 'cat' }, 'user-1');
    expect(() => manager.resize(handle.id, 80, 24)).toThrow(/interactive terminal/);
    await manager.stop(handle.id);
    await rm(dir, { recursive: true, force: true });
  });
});

describe('ProcessManager.subscribe', () => {
  it('resumes from the exact byte position of a previous watch', async () => {
    const { manager, child, dir } = await makeManager();
    const handle = await manager.start({ command: 'fixture' }, 'user-1');
    const ctx = { processManager: manager, participant: { id: 'user-1' } } as ToolContext;
    const bytes = Buffer.from('hé🙂');
    child.stdout.emit('data', bytes.subarray(0, 2));
    const first = watchProcessTool.stream({ processId: handle.id, from: 0 }, ctx);
    const { value: before } = await first.next();
    const head = Buffer.from(before?.type === 'process:output' ? before.data : '', 'base64');
    await first.return();
    child.stderr.emit('data', bytes.subarray(2));
    await manager.stop(handle.id);
    const after = [];
    for await (const chunk of watchProcessTool.stream(
      { processId: handle.id, from: head.length },
      ctx,
    )) {
      after.push(chunk);
    }
    expect(after).toMatchObject([
      { type: 'process:output', offset: 2, data: bytes.subarray(2).toString('base64') },
      { type: 'process:exited' },
    ]);
    const resumed = after[0];
    if (resumed?.type !== 'process:output') throw new Error('Expected resumed process output');
    expect(Buffer.concat([head, Buffer.from(resumed.data, 'base64')]).toString()).toBe('hé🙂');
    await rm(dir, { recursive: true, force: true });
  });

  it.each([0, 9])('classifies a PTY exit with signal %d', async (signal) => {
    const { manager, ptyChild, dir } = await makePtyManager();
    const handle = await manager.start({ command: 'sh', tty: true }, 'user-1');
    const ctx = { processManager: manager, participant: { id: 'user-1' } } as ToolContext;
    const legacy = watchProcessTool.stream({ processId: handle.id }, ctx);
    const event = legacy.next();
    ptyChild.emit('exit', { exitCode: 0, signal });
    expect((await event).value).toEqual({
      type: 'process:exited',
      processId: handle.id,
      exitCode: 0,
    });
    await legacy.return();
    const replay = watchProcessTool.stream({ processId: handle.id, from: 0 }, ctx);
    await replay.next();
    expect((await replay.next()).value).toMatchObject({ status: signal ? 'killed' : 'exited' });
    await replay.return();
    await rm(dir, { recursive: true, force: true });
  });

  it('receives output events and can unsubscribe', async () => {
    const { manager, child, dir } = await makeManager();
    const handle = await manager.start({ command: 'echo', args: ['hi'] }, 'user-1');

    const received: unknown[] = [];
    const unsub = manager.subscribe(handle.id, 'output', (evt) => {
      received.push(evt);
    });

    child.stdout.emit('data', Buffer.from('hello'));
    child.stderr.emit('data', Buffer.from('é'));
    expect(received).toMatchObject([
      { stream: 'stdout', offset: 0, data: Buffer.from('hello') },
      { stream: 'stderr', offset: 5, data: Buffer.from('é') },
    ]);

    unsub();
    child.stdout.emit('data', Buffer.from('world'));
    expect(received).toHaveLength(2);

    await rm(dir, { recursive: true, force: true });
  });

  it('captures final pipe output before signalling exit', async () => {
    const { manager, child, dir } = await makeManager();
    Object.assign(child.stdout, { readableEnded: false });
    const handle = await manager.start({ command: 'fixture' }, 'user-1');
    const events: string[] = [];
    manager.subscribe(handle.id, 'output', () => events.push('output'));
    manager.subscribe(handle.id, 'exited', () => events.push('exited'));
    const exited = new Promise<void>((resolve) => manager.subscribe(handle.id, 'exited', resolve));
    child.emit('exit', 0, null);
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
    child.stdout.emit('data', Buffer.from('final output'));
    child.emit('close', 0, null);
    await exited;
    expect(events).toEqual(['output', 'exited']);
    expect((await manager.readOutput(handle.id)).data.toString()).toBe('final output');
    await rm(dir, { recursive: true, force: true });
  });
});

// ── execute ───────────────────────────────────────────────────────────────────

describe('ProcessManager.execute', () => {
  it('captures stdout and returns on exit', async () => {
    const { manager, child, dir } = await makeManager();

    const resultP = manager.execute({ command: 'echo', args: ['hi'] }, 'user-1');

    // Wait for start to fully complete (two awaits) before emitting, so the
    // output/exit listeners are attached when we emit.
    await new Promise<void>((r) => setTimeout(r, 20));
    child.stdout.emit('data', Buffer.from('hi\n'));
    child.emit('exit', 0, null);
    child.emit('close', 0, null);

    const result = await resultP;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('hi');
    expect(result.timedOut).toBe(false);
    expect(result.processId).toMatch(/^proc-/);
    await rm(dir, { recursive: true, force: true });
  });

  it('captures output emitted before start() resolves', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'legion-pm-'));
    const storage = new FileStorage(join(dir, '.legion'));
    const child = new FakeChild();
    // Emit after attachOutputHandlers but before start() resolves — the old
    // implementation only subscribed to output once start() had returned.
    const spawn = vi.fn(() => {
      process.nextTick(() => child.stdout.emit('data', Buffer.from('early\n')));
      return child;
    });
    const manager = new ProcessManager({
      storage,
      workspaceRoot: dir,
      spawn: spawn as any,
      ptySpawn: vi.fn() as any,
    });

    const resultP = manager.execute({ command: 'echo', args: ['early'] }, 'user-1');

    await new Promise<void>((r) => setTimeout(r, 20));
    child.emit('exit', 0, null);
    child.emit('close', 0, null);

    const result = await resultP;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('early\n');
    await rm(dir, { recursive: true, force: true });
  });

  it('captures output that arrives between exit and close', async () => {
    const { manager, child, dir } = await makeManager();

    const resultP = manager.execute({ command: 'echo', args: ['hi'] }, 'user-1');

    await new Promise<void>((r) => setTimeout(r, 20));
    // 'exit' can arrive before the pipe has been drained.
    child.emit('exit', 0, null);
    child.stdout.emit('data', Buffer.from('hi\n'));
    child.emit('close', 0, null);

    const result = await resultP;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('hi\n');
    await rm(dir, { recursive: true, force: true });
  });

  it('returns at exit when a background child keeps stdio open', async () => {
    const { manager, child, dir } = await makeManager();

    const resultP = manager.execute({ command: 'bash', args: ['-c', 'sleep 300 &'] }, 'user-1');

    await new Promise<void>((r) => setTimeout(r, 20));
    child.stdout.emit('data', Buffer.from('started\n'));
    child.emit('exit', 0, null);
    // No 'close' — the backgrounded grandchild still holds the pipe.

    const started = Date.now();
    const result = await resultP;
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('started\n');
    await rm(dir, { recursive: true, force: true });
  });

  it('does not miss a fast signal exit while the pipes are draining', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'legion-pm-'));
    const child = new FakeChild();
    Object.assign(child.stdout, { readableEnded: false });
    const manager = new ProcessManager({
      storage: new FileStorage(join(dir, '.legion')),
      workspaceRoot: dir,
      spawn: vi.fn(() => {
        queueMicrotask(() => {
          Object.assign(child, { exitCode: null, signalCode: 'SIGTERM' });
          child.emit('exit', null, 'SIGTERM');
        });
        return child;
      }) as any,
    });
    const result = await manager.execute({ command: 'fixture' }, 'user-1', { timeoutMs: 250 });
    expect(result).toMatchObject({ exitCode: null, timedOut: false });
    await rm(dir, { recursive: true, force: true });
  });

  it('returns timedOut:true when timeout exceeded', async () => {
    const { manager, child, dir } = await makeManager();

    child.kill = vi.fn().mockImplementation(() => {
      setImmediate(() => child.emit('exit', null, 'SIGKILL'));
      return true;
    });

    const resultP = manager.execute({ command: 'sleep', args: ['999'] }, 'user-1', {
      timeoutMs: 1,
    });

    const result = await resultP;
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });

  it('reports the real exit result when stop fails because the process already exited', async () => {
    const { manager, dir } = await makeManager();

    const resultP = manager.execute({ command: 'sleep', args: ['999'] }, 'user-1', {
      timeoutMs: 50,
    });

    // Let start() settle, then mark the entry as already exited and make stop()
    // fail the way it does when the child left the live map between the timeout
    // firing and the stop call.
    await new Promise<void>((r) => setTimeout(r, 20));
    const entry = [...(manager as any).live.values()][0];
    entry.meta.status = 'exited';
    entry.meta.exitCode = 0;
    entry.meta.exitedAt = new Date().toISOString();
    vi.spyOn(manager, 'stop').mockRejectedValue(new Error('Process is not running'));

    const result = await resultP;
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    await rm(dir, { recursive: true, force: true });
  });
});

// ── list ──────────────────────────────────────────────────────────────────────

describe('ProcessManager.list', () => {
  it('returns running processes from live map', async () => {
    const { manager, dir } = await makeManager();
    await manager.start({ command: 'sleep' }, 'user-1');

    const results = await manager.list({ status: 'running' });
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('running');
    await rm(dir, { recursive: true, force: true });
  });
});

// ── readOutput ────────────────────────────────────────────────────────────────

describe('ProcessManager.readOutput', () => {
  it('inspects and reads a bounded tail for a process on disk', async () => {
    const { manager, storage, dir } = await makeManager();
    const id = 'proc-abandoned';
    const scoped = storage.scope('processes');
    await writeMeta(scoped, {
      id,
      command: 'sh',
      args: [],
      cwd: dir,
      tty: true,
      shell: false,
      startedAt: '2026-01-01T00:00:00.000Z',
      startedByParticipantId: 'user-1',
      pid: 0,
      status: 'abandoned',
      exitCode: null,
      exitedAt: '2026-01-01T00:01:00.000Z',
    });
    const processDir = join(dir, '.legion', 'processes', id);
    await mkdir(processDir, { recursive: true });
    await writeFile(join(processDir, 'output.log'), 'before tail');
    expect(await manager.inspect(id)).toMatchObject({ status: 'abandoned' });
    expect(await manager.readOutput(id, { bytes: 4 })).toEqual({
      data: Buffer.from('tail'),
      from: 7,
      totalBytes: 11,
    });
    await manager.delete(id);
    expect(await manager.inspect(id)).toBeUndefined();
    await rm(dir, { recursive: true, force: true });
  });

  it('returns ring buffer tail when from not specified', async () => {
    const { manager, child, dir } = await makeManager();
    const handle = await manager.start({ command: 'echo' }, 'user-1');

    child.stdout.emit('data', Buffer.from('hello world'));

    const result = await manager.readOutput(handle.id);
    expect(result.data.toString()).toContain('hello world');
    await rm(dir, { recursive: true, force: true });
  });
});

// ── delete ────────────────────────────────────────────────────────────────────

describe('ProcessManager.delete', () => {
  it('removes SQL metadata and file output before restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'legion-pm-sql-'));
    const { db } = await createDatabase({ backend: 'sql' }, dir);
    try {
      await runMigrations(db);
      const storage = new SqlStorage(db);
      const options = { workspaceRoot: dir, storage };
      const manager = new ProcessManager(options);
      await storage.writeJson('processes/test/meta.json', { id: 'test', status: 'exited' });
      const logDir = join(dir, '.legion/processes/test');
      await mkdir(logDir, { recursive: true });
      await writeFile(join(logDir, 'output.log'), 'log');
      await manager.delete('test');
      expect(await storage.exists('processes/test/meta.json')).toBe(false);
      expect(await new FileStorage(logDir).exists('output.log')).toBe(false);
      const restarted = new ProcessManager(options);
      await restarted.reconcileOnStartup();
      expect(await restarted.inspect('test')).toBeUndefined();
    } finally {
      await db.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('removes dead process from live map and storage', async () => {
    const { manager, child, dir } = await makeManager();
    const handle = await manager.start({ command: 'echo' }, 'user-1');

    await new Promise<void>((resolve) => {
      manager.subscribe(handle.id, 'exited', () => resolve());
      child.emit('exit', 0, null);
    });

    await manager.delete(handle.id);
    expect(manager.get(handle.id)).toBeUndefined();
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses to delete running process', async () => {
    const { manager, dir } = await makeManager();
    const handle = await manager.start({ command: 'sleep' }, 'user-1');
    await expect(manager.delete(handle.id)).rejects.toThrow('running');
    await rm(dir, { recursive: true, force: true });
  });
});

// ── shutdown ──────────────────────────────────────────────────────────────────

describe('ProcessManager.shutdown', () => {
  it('kills all running processes and clears the live map', async () => {
    const { manager, child, dir } = await makeManager();
    await manager.start({ command: 'sleep' }, 'user-1');

    await manager.shutdown();

    expect(child.killed).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });
});

// ── PTY mode ──────────────────────────────────────────────────────────────────

describe('ProcessManager PTY mode', () => {
  it('start with tty:true uses ptySpawn and emits combined output', async () => {
    const { manager, ptyChild, dir } = await makePtyManager();
    const handle = await manager.start(
      { command: 'bash', args: [], cwd: dir, tty: true },
      'user-1',
    );
    expect(handle.tty).toBe(true);
    expect(handle.pid).toBe(8888);

    const received: Buffer[] = [];
    manager.subscribe(handle.id, 'output', (evt: any) => received.push(evt.data));

    (ptyChild as any).emit('data', 'hello pty');
    expect(received).toHaveLength(1);
    expect(received[0].toString()).toBe('hello pty');

    await rm(dir, { recursive: true, force: true });
  });

  it('stop kills PTY once (not double)', async () => {
    const { manager, ptyChild, dir } = await makePtyManager();
    const handle = await manager.start(
      { command: 'bash', args: [], cwd: dir, tty: true },
      'user-1',
    );

    let killCount = 0;
    const origKill = ptyChild.kill.bind(ptyChild);
    ptyChild.kill = (signal?: string) => {
      killCount++;
      origKill(signal);
    };

    await manager.stop(handle.id);
    expect(killCount).toBe(1); // not 2 (the bug would call kill twice)
    await rm(dir, { recursive: true, force: true });
  });
});
