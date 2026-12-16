import { EventEmitter } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { IPty, IBasePtyForkOptions } from 'node-pty';
import type { Storage } from '../storage/Storage.js';
import { withKeyedLock } from '../storage/keyed-lock.js';
import { WorkspaceConflictError } from '../workspace/errors.js';
import { createId, nowIso } from '../util/ids.js';
import { readMeta, writeMeta, listProcessIds } from './process-storage.js';
import { RingBuffer } from './RingBuffer.js';
import type { ProcessEntry } from './ProcessEntry.js';
import type {
  ProcessBackend,
  ProcessBackendContext,
  ProcessBackendStarter,
  ProcessExitInfo,
} from './ProcessBackend.js';
import type {
  ProcessMeta,
  ProcessHandle,
  ProcessListFilter,
  SpawnConfig,
  ExecuteResult,
} from '@legion-collective/types';

// native dep — may require build tools (node-gyp)
let nodePty: typeof import('node-pty') | null = null;
try {
  nodePty = await import('node-pty');
} catch {
  // PTY mode unavailable; tty:true will throw at runtime
}

/** Grace period for pipe-mode stdio to flush after the child exits. */
const STDIO_DRAIN_GRACE_MS = 100;

export interface ProcessManagerDeps {
  storage: Storage;
  workspaceRoot: string;
  /** Injectable for testing — defaults to node:child_process.spawn */
  spawn?: (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;
  /** Injectable for testing — defaults to node-pty.spawn */
  ptySpawn?: (cmd: string, args: string[] | string, opts: IBasePtyForkOptions) => IPty;
}

export class ProcessManager {
  private readonly storage: Storage; // scoped to 'processes'
  private readonly workspaceRoot: string;
  private readonly spawnFn: (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;
  private readonly ptySpawnFn: NonNullable<ProcessManagerDeps['ptySpawn']>;
  private readonly live = new Map<string, ProcessEntry>();
  private readonly workspaceLocks = new Map<string, Promise<void>>();
  private readonly removedWorkspaces = new Set<string>();

  constructor(deps: ProcessManagerDeps) {
    this.storage = deps.storage.scope('processes');
    this.workspaceRoot = deps.workspaceRoot;
    this.spawnFn = deps.spawn ?? nodeSpawn;
    this.ptySpawnFn =
      deps.ptySpawn ??
      ((cmd, args, opts) => {
        if (!nodePty) throw new Error('PTY mode unavailable: node-pty failed to load');
        return nodePty.spawn(cmd, args, opts);
      });
  }

  async reconcileOnStartup(): Promise<void> {
    const ids = await listProcessIds(this.storage);
    await Promise.all(
      ids.map(async (id) => {
        const meta = await readMeta(this.storage, id);
        if (!meta || meta.status !== 'running') return;
        await writeMeta(this.storage, {
          ...meta,
          status: 'abandoned',
          exitedAt: nowIso(),
          exitCode: null,
          abandonedReason: 'parent_unclean_shutdown',
        });
      }),
    );
  }

  private toHandle(meta: ProcessMeta): ProcessHandle {
    return {
      id: meta.id,
      name: meta.name,
      command: meta.command,
      args: meta.args,
      cwd: meta.cwd,
      tty: meta.tty,
      shell: meta.shell,
      startedAt: meta.startedAt,
      startedByParticipantId: meta.startedByParticipantId,
      pid: meta.pid,
      status: meta.status,
      exitCode: meta.exitCode,
      exitedAt: meta.exitedAt,
      workspaceId: meta.workspaceId,
    };
  }

  get(id: string): ProcessHandle | undefined {
    const entry = this.live.get(id);
    return entry ? this.toHandle(entry.meta) : undefined;
  }

  async inspect(id: string): Promise<ProcessHandle | undefined> {
    const live = this.get(id);
    if (live) return live;
    const persisted = await readMeta(this.storage, id);
    return persisted ? this.toHandle(persisted) : undefined;
  }

  async start(
    config: SpawnConfig,
    startedByParticipantId: string,
    onOutput?: (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer) => void,
  ): Promise<ProcessHandle> {
    const workspaceId = config.workspaceId;
    if (!workspaceId) return this.startProcess(config, startedByParticipantId, onOutput);
    return withKeyedLock(this.workspaceLocks, workspaceId, () => {
      if (this.removedWorkspaces.has(workspaceId))
        throw new WorkspaceConflictError('Workspace was removed');
      return this.startProcess(config, startedByParticipantId, onOutput);
    });
  }

  private async startProcess(
    config: SpawnConfig,
    startedByParticipantId: string,
    onOutput?: (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer) => void,
  ): Promise<ProcessHandle> {
    const id = createId('proc');
    const cwd = config.cwd ?? this.workspaceRoot;
    const args = config.args ?? [];
    const env = config.env ? { ...process.env, ...config.env } : { ...process.env };
    const tty = config.tty ?? false;
    const shell = config.shell ?? false;
    const cols = config.cols ?? 80;
    const rows = config.rows ?? 24;

    // Create storage dir
    await mkdir(join(this.workspaceRoot, '.legion', 'processes', id), { recursive: true });

    const meta: ProcessMeta = {
      id,
      name: config.name,
      command: config.command,
      args,
      cwd,
      tty,
      shell,
      startedAt: nowIso(),
      startedByParticipantId,
      pid: 0,
      status: 'starting',
      exitCode: null,
      exitedAt: null,
      workspaceId: config.workspaceId,
    };

    // Persist initial meta (status: starting)
    await writeMeta(this.storage, meta);

    const emitter = new EventEmitter();
    // Prevent Node's EventEmitter from throwing when 'error' is emitted with
    // no external subscriber (we use 'error' as a notification channel here).
    emitter.on('error', () => undefined);
    const ringBuffer = new RingBuffer();

    // Open log stream
    const logPath = join(this.workspaceRoot, '.legion', 'processes', id, 'output.log');
    const logStream = createWriteStream(logPath, { flags: 'a' });

    const entry: ProcessEntry = {
      meta,
      child: null,
      backend: null,
      emitter,
      ringBuffer,
      logStream,
      logByteCount: 0,
    };

    // Spawn
    let child: ChildProcess | IPty;
    try {
      if (tty) {
        const term = config.env?.TERM || 'xterm-256color';
        const windows = process.platform === 'win32';
        const executable = shell
          ? windows
            ? env.ComSpec || 'cmd.exe'
            : '/bin/sh'
          : config.command;
        let terminalArgs: string[] | string = args;
        if (shell) {
          const commandLine = [config.command, ...args].join(' ');
          // cmd needs a raw command line, not node-pty's Windows argument escaping.
          terminalArgs = windows ? `/d /s /c "${commandLine}"` : ['-c', commandLine];
        }
        child = this.ptySpawnFn(executable, terminalArgs, {
          cwd,
          name: term,
          env: { ...env, TERM: term },
          cols,
          rows,
        });
      } else {
        child = this.spawnFn(config.command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd,
          env,
          shell,
        });
      }
    } catch (err) {
      await writeMeta(this.storage, { ...meta, status: 'abandoned', exitedAt: nowIso() });
      logStream.end();
      throw err;
    }

    entry.child = child;
    meta.pid = (child as ChildProcess).pid ?? (child as IPty).pid ?? 0;

    // Attach output handlers
    this.attachOutputHandlers(entry, tty, onOutput);

    // Attach exit handler
    this.attachExitHandler(entry);

    // Deferred rejection — used to fail start() if the spawn emits 'error'
    // (e.g. ENOENT) before start() resolves.
    let rejectStart: ((err: Error) => void) | null = null;
    const startError = new Promise<never>((_, reject) => {
      rejectStart = reject;
    });
    startError.catch(() => undefined); // avoid unhandled rejection warning

    // Attach error handler (pipe mode ENOENT etc.)
    if (!tty) {
      (child as ChildProcess).on('error', (err) => {
        // Reject start() synchronously so the caller sees the spawn failure.
        rejectStart?.(err as Error);
        // Best-effort async cleanup (does not block start rejection).
        entry.meta.status = 'abandoned';
        entry.meta.exitedAt = nowIso();
        writeMeta(this.storage, entry.meta).catch(() => undefined);
        logStream.end();
        entry.logStream = null;
        entry.child = null;
        this.live.delete(id);
        emitter.emit('error', { id, error: String(err) });
      });
    }

    // Update meta to running, add to live map
    meta.status = 'running';
    await Promise.race([writeMeta(this.storage, meta), startError]);
    emitter.emit('started', { id, pid: meta.pid, startedAt: meta.startedAt });
    this.live.set(id, entry);

    return this.toHandle(meta);
  }

  async startBackend(
    config: SpawnConfig,
    startedByParticipantId: string,
    starter: ProcessBackendStarter,
    onOutput?: (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer) => void,
  ): Promise<ProcessHandle> {
    const workspaceId = config.workspaceId;
    if (!workspaceId)
      return this.startBackendProcess(config, startedByParticipantId, starter, onOutput);
    return withKeyedLock(this.workspaceLocks, workspaceId, () => {
      if (this.removedWorkspaces.has(workspaceId))
        throw new WorkspaceConflictError('Workspace was removed');
      return this.startBackendProcess(config, startedByParticipantId, starter, onOutput);
    });
  }

  private async startBackendProcess(
    config: SpawnConfig,
    startedByParticipantId: string,
    starter: ProcessBackendStarter,
    onOutput?: (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer) => void,
  ): Promise<ProcessHandle> {
    const id = createId('proc');
    const cwd = config.cwd ?? this.workspaceRoot;
    const args = config.args ?? [];
    const tty = config.tty ?? false;
    await mkdir(join(this.workspaceRoot, '.legion', 'processes', id), { recursive: true });
    const meta: ProcessMeta = {
      id,
      name: config.name,
      command: config.command,
      args,
      cwd,
      tty,
      shell: config.shell ?? false,
      startedAt: nowIso(),
      startedByParticipantId,
      pid: 0,
      status: 'starting',
      exitCode: null,
      exitedAt: null,
      workspaceId: config.workspaceId,
    };
    await writeMeta(this.storage, meta);
    const emitter = new EventEmitter();
    emitter.on('error', () => undefined);
    const ringBuffer = new RingBuffer();
    const logStream = createWriteStream(
      join(this.workspaceRoot, '.legion', 'processes', id, 'output.log'),
      { flags: 'a' },
    );
    const entry: ProcessEntry = {
      meta,
      child: null,
      backend: null,
      emitter,
      ringBuffer,
      logStream,
      logByteCount: 0,
    };
    let started = false;
    let finalized = false;
    const pending: { exit: ProcessExitInfo | null; error: unknown } = { exit: null, error: null };
    const finalize = async (status: 'exited' | 'killed' | 'abandoned', info: ProcessExitInfo) => {
      if (finalized) return;
      finalized = true;
      await this.finishEntry(entry, status, info.exitCode, info.signal ?? null);
    };
    const context: ProcessBackendContext = {
      output: (stream, chunk) => this.writeChunk(entry, tty ? 'combined' : stream, chunk, onOutput),
      exited: (info) => {
        if (!started) {
          pending.exit = info;
          return;
        }
        void finalize(info.signal ? 'killed' : 'exited', info);
      },
      error: (error) => {
        if (!started) {
          pending.error = error;
          return;
        }
        emitter.emit('error', { id, error: String(error) });
        void finalize('abandoned', { exitCode: null });
      },
    };
    let backend: ProcessBackend;
    try {
      backend = await starter(context);
    } catch (error) {
      finalized = true;
      await this.finishEntry(entry, 'abandoned', null, null).catch(() => undefined);
      emitter.emit('error', { id, error: String(error) });
      throw error;
    }
    entry.backend = backend;
    meta.pid = backend.pid;
    meta.status = 'running';
    await writeMeta(this.storage, meta);
    this.live.set(id, entry);
    started = true;
    emitter.emit('started', { id, pid: meta.pid, startedAt: meta.startedAt });
    if (pending.error !== null) {
      emitter.emit('error', { id, error: String(pending.error) });
      await finalize('abandoned', { exitCode: null });
    } else if (pending.exit) {
      await finalize(pending.exit.signal ? 'killed' : 'exited', pending.exit);
    }
    return this.toHandle(meta);
  }

  private writeChunk(
    entry: ProcessEntry,
    stream: 'stdout' | 'stderr' | 'combined',
    chunk: Buffer,
    onOutput?: (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer) => void,
  ): void {
    if (!entry.logStream) return;
    const offset = entry.logByteCount;
    entry.ringBuffer.push(chunk);
    entry.logStream.write(chunk, (err) => {
      if (err) entry.emitter.emit('error', { id: entry.meta.id, error: String(err) });
    });
    entry.logByteCount += chunk.length;
    entry.emitter.emit('output', {
      id: entry.meta.id,
      stream,
      data: chunk,
      offset,
      timestamp: nowIso(),
    });
    onOutput?.(stream, chunk);
  }

  private async finishEntry(
    entry: ProcessEntry,
    status: 'exited' | 'killed' | 'abandoned',
    exitCode: number | null,
    signal: string | null,
  ): Promise<void> {
    const meta = entry.meta;
    if (meta.exitedAt) return;
    const durationMs = Date.now() - new Date(meta.startedAt).getTime();
    meta.status = status;
    meta.exitCode = exitCode;
    meta.exitedAt = nowIso();
    const logStream = entry.logStream;
    entry.logStream = null;
    if (logStream) {
      await new Promise<void>((resolve) => {
        logStream.once('error', () => resolve());
        logStream.end(() => resolve());
      });
    }
    entry.child = null;
    entry.backend = null;
    await writeMeta(this.storage, meta).catch(() => undefined);
    entry.emitter.emit('exited', { id: meta.id, exitCode, signal, durationMs });
  }

  private attachOutputHandlers(
    entry: ProcessEntry,
    tty: boolean,
    onOutput?: (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer) => void,
  ): void {
    const onChunk = (stream: 'stdout' | 'stderr' | 'combined', chunk: Buffer): void => {
      this.writeChunk(entry, stream, chunk, onOutput);
    };

    if (tty) {
      const pty = entry.child as IPty;
      pty.onData((data: string) => onChunk('combined', Buffer.from(data)));
    } else {
      const cp = entry.child as ChildProcess;
      cp.stdout?.on('data', (chunk: Buffer) => onChunk('stdout', chunk));
      cp.stderr?.on('data', (chunk: Buffer) => onChunk('stderr', chunk));
    }
  }

  private attachExitHandler(entry: ProcessEntry): void {
    const { meta } = entry;

    const onExit = async (
      code: number | null,
      signal: NodeJS.Signals | number | null,
    ): Promise<void> => {
      await this.drainStdio(entry.child, meta.tty);
      const status = signal !== null ? 'killed' : 'exited';
      await this.finishEntry(entry, status, code ?? null, signal === null ? null : String(signal));
    };

    if (meta.tty) {
      (entry.child as IPty).onExit(({ exitCode, signal }) =>
        onExit(exitCode ?? null, signal || null),
      );
    } else {
      (entry.child as ChildProcess).on('exit', (code, signal) => onExit(code, signal));
    }
  }

  private killChild(child: ChildProcess | IPty, signal: 'SIGTERM' | 'SIGKILL', tty: boolean): void {
    if (tty) {
      (child as IPty).kill(signal);
    } else {
      (child as ChildProcess).kill!(signal);
    }
  }

  async stop(
    id: string,
    opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number },
  ): Promise<void> {
    const entry = this.live.get(id);
    if (!entry || entry.meta.status !== 'running') {
      throw new Error(`Process ${id} is not running`);
    }
    const signal = opts?.signal ?? 'SIGTERM';
    const graceMs = opts?.graceMs ?? 5000;

    if (entry.backend) {
      const exitPromise = new Promise<void>((resolve) =>
        entry.emitter.once('exited', () => resolve()),
      );
      try {
        await entry.backend.stop({ signal, graceMs });
      } catch (error) {
        if (entry.meta.exitedAt == null) throw error;
      }
      const result = await Promise.race([
        exitPromise.then(() => 'exited' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000)),
      ]);
      if (result === 'timeout' && entry.meta.exitedAt == null) {
        await this.finishEntry(entry, 'killed', null, signal);
      }
      return;
    }

    const child = entry.child!;
    const tty = entry.meta.tty;

    // Wait for exit event (canonical write path)
    const exitPromise = new Promise<void>((resolve) => {
      entry.emitter.once('exited', () => resolve());
    });

    if (signal === 'SIGKILL') {
      this.killChild(child, 'SIGKILL', tty);
      // Safety: don't hang forever if the child is already dead and won't emit 'exit'
      const result = await Promise.race([
        exitPromise.then(() => 'exited' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000)),
      ]);
      if (result === 'timeout') {
        entry.meta.status = 'killed';
        entry.meta.exitedAt = nowIso();
        await writeMeta(this.storage, entry.meta).catch(() => undefined);
        entry.logStream?.end();
        entry.logStream = null;
        entry.child = null;
        this.live.delete(id);
      }
      return;
    }

    // SIGTERM → grace → SIGKILL
    this.killChild(child, 'SIGTERM', tty);
    const grace = new Promise<'timeout'>((resolve) =>
      setTimeout(() => resolve('timeout'), graceMs),
    );
    const result = await Promise.race([exitPromise.then(() => 'exited' as const), grace]);
    if (result === 'timeout') {
      this.killChild(child, 'SIGKILL', tty);
      // Safety: don't hang forever if the child is already dead and won't emit 'exit'
      const killResult = await Promise.race([
        exitPromise.then(() => 'exited' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000)),
      ]);
      if (killResult === 'timeout') {
        entry.meta.status = 'killed';
        entry.meta.exitedAt = nowIso();
        await writeMeta(this.storage, entry.meta).catch(() => undefined);
        entry.logStream?.end();
        entry.logStream = null;
        entry.child = null;
        this.live.delete(id);
      }
    }
  }

  async writeInput(id: string, data: string, eof = false): Promise<void> {
    const entry = this.live.get(id);
    if (!entry || entry.meta.status !== 'running' || (!entry.child && !entry.backend)) {
      throw new Error(`Process ${id} is not running`);
    }
    if (entry.backend) {
      await entry.backend.writeInput(data, eof);
      return;
    }
    if (entry.meta.tty) {
      (entry.child as IPty).write(eof ? '\x04' : data);
    } else {
      const cp = entry.child as ChildProcess;
      if (!cp.stdin) throw new Error(`Process ${id} has no stdin`);
      if (eof) {
        cp.stdin.end();
      } else {
        await new Promise<void>((resolve, reject) => {
          cp.stdin!.write(Buffer.from(data), (err) => (err ? reject(err) : resolve()));
        });
      }
    }
  }

  resize(id: string, cols: number, rows: number): void | Promise<void> {
    const entry = this.live.get(id);
    if (!entry || entry.meta.status !== 'running' || (!entry.child && !entry.backend)) {
      throw new Error(`Process ${id} is not running`);
    }
    if (!entry.meta.tty) throw new Error(`Process ${id} has no interactive terminal`);
    if (![cols, rows].every((size) => Number.isInteger(size) && size >= 1 && size <= 1000)) {
      throw new Error('Terminal dimensions must be integers from 1 through 1000');
    }
    if (entry.backend) {
      if (!entry.backend.resize) throw new Error(`Process ${id} has no interactive terminal`);
      return Promise.resolve(entry.backend.resize(cols, rows)).then(() => undefined);
    }
    (entry.child as IPty).resize(cols, rows);
  }

  subscribe(
    id: string,
    event: 'output' | 'exited' | 'error',
    cb: (payload: unknown) => void,
  ): () => void {
    const entry = this.live.get(id);
    if (!entry) throw new Error(`Process ${id} not found`);
    entry.emitter.on(event, cb);
    return () => entry.emitter.off(event, cb);
  }

  async execute(
    config: SpawnConfig,
    startedByParticipantId: string,
    opts?: { timeoutMs?: number },
  ): Promise<ExecuteResult> {
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const startMs = Date.now();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    // Collect output from the moment the child is spawned: subscribing after
    // start() resolves can miss output from very fast commands.
    const handle = await this.start(config, startedByParticipantId, (stream, chunk) => {
      if (stream === 'stdout' || stream === 'combined') stdoutChunks.push(chunk);
      if (stream === 'stderr') stderrChunks.push(chunk);
    });
    const entry = this.live.get(handle.id)!;

    // Resolve on the child's 'exit' (as before), then wait a short bounded grace
    // for stdio to drain so the final chunk is not dropped. Waiting for 'close'
    // alone would block for the full timeout when a background child inherits
    // stdout/stderr and keeps the pipe open.
    const child = entry.child;
    const exitPromise = new Promise<{ exitCode: number | null }>((resolve) => {
      // The exit handler may already have run before we got here.
      if (entry.meta.exitedAt != null) {
        resolve({ exitCode: entry.meta.exitCode });
        return;
      }
      if (entry.meta.tty) {
        entry.emitter.once('exited', (evt: any) => resolve({ exitCode: evt.exitCode }));
        return;
      }
      if (!child) {
        resolve({ exitCode: entry.meta.exitCode });
        return;
      }
      const cp = child as ChildProcess;
      // A very fast child can exit before the listener is attached.
      if (cp.exitCode != null || cp.signalCode != null) {
        resolve({ exitCode: cp.exitCode ?? null });
        return;
      }
      cp.once('exit', (code) => resolve({ exitCode: code ?? null }));
    });

    let timedOut = false;
    let exitCode: number | null = null;

    if (timeoutMs === 0) {
      ({ exitCode } = await exitPromise);
    } else {
      const timeoutP = new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), timeoutMs),
      );
      const result = await Promise.race([
        exitPromise.then((r) => ({ ...r, _tag: 'exited' as const })),
        timeoutP,
      ]);
      if (result === 'timeout') {
        timedOut = true;
        let stopFailed = false;
        try {
          await this.stop(handle.id, { signal: 'SIGTERM', graceMs: 5000 });
        } catch {
          // Process may have exited between the race and stop — best effort.
          stopFailed = true;
        }
        // If it had already exited on its own, report its real result.
        if (stopFailed && entry.meta.exitedAt != null) {
          timedOut = false;
          exitCode = entry.meta.exitCode;
        }
      } else {
        exitCode = result.exitCode;
      }
    }

    // Bounded drain: capture output that arrives between 'exit' and 'close'
    // without waiting indefinitely for a pipe held open by a background child.
    await this.drainStdio(child, entry.meta.tty);

    return {
      processId: handle.id,
      exitCode,
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
      durationMs: Date.now() - startMs,
      timedOut,
    };
  }

  async executeBackend(
    config: SpawnConfig,
    startedByParticipantId: string,
    starter: ProcessBackendStarter,
    opts?: { timeoutMs?: number },
  ): Promise<ExecuteResult> {
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const startMs = Date.now();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const handle = await this.startBackend(
      config,
      startedByParticipantId,
      starter,
      (stream, chunk) => {
        if (stream === 'stdout' || stream === 'combined') stdoutChunks.push(chunk);
        if (stream === 'stderr') stderrChunks.push(chunk);
      },
    );
    const entry = this.live.get(handle.id)!;

    const exitPromise = new Promise<{ exitCode: number | null }>((resolve) => {
      if (entry.meta.exitedAt != null) {
        resolve({ exitCode: entry.meta.exitCode });
        return;
      }
      entry.emitter.once('exited', (evt: { exitCode: number | null }) =>
        resolve({ exitCode: evt.exitCode }),
      );
    });

    let timedOut = false;
    let exitCode: number | null = null;

    if (timeoutMs === 0) {
      ({ exitCode } = await exitPromise);
    } else {
      const timeoutP = new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), timeoutMs),
      );
      const result = await Promise.race([
        exitPromise.then((r) => ({ ...r, _tag: 'exited' as const })),
        timeoutP,
      ]);
      if (result === 'timeout') {
        timedOut = true;
        let stopFailed = false;
        try {
          await this.stop(handle.id, { signal: 'SIGTERM', graceMs: 5000 });
        } catch {
          // Process may have exited between the race and stop — best effort.
          stopFailed = true;
        }
        // If it had already exited on its own, report its real result.
        if (stopFailed && entry.meta.exitedAt != null) {
          timedOut = false;
          exitCode = entry.meta.exitCode;
        }
      } else {
        exitCode = result.exitCode;
      }
    }

    return {
      processId: handle.id,
      exitCode,
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
      durationMs: Date.now() - startMs,
      timedOut,
    };
  }

  /** Wait briefly for pipe-mode stdio to flush after exit. */
  private drainStdio(child: ChildProcess | IPty | null, tty: boolean): Promise<void> {
    if (!child || tty) return Promise.resolve();
    const cp = child as ChildProcess;
    // 'close' already fired (or nothing was piped): output is complete. A
    // missing stream is treated as ended.
    if ((cp.stdout?.readableEnded ?? true) && (cp.stderr?.readableEnded ?? true)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cp.off('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, STDIO_DRAIN_GRACE_MS);
      cp.once('close', finish);
    });
  }

  hasActiveWorkspaceProcesses(workspaceId: string): boolean {
    return [...this.live.values()].some(
      ({ meta }) =>
        meta.workspaceId === workspaceId &&
        (meta.status === 'starting' || meta.status === 'running'),
    );
  }

  async withWorkspaceRemoval(workspaceId: string, remove: () => Promise<void>): Promise<void> {
    return withKeyedLock(this.workspaceLocks, workspaceId, async () => {
      if (this.hasActiveWorkspaceProcesses(workspaceId)) {
        throw new WorkspaceConflictError('Stop running processes before removing this workspace');
      }
      await remove();
      this.removedWorkspaces.add(workspaceId);
    });
  }

  async list(filter?: ProcessListFilter & { workspaceId?: string }): Promise<ProcessHandle[]> {
    const ids = await listProcessIds(this.storage);
    const metas: ProcessMeta[] = [];

    await Promise.all(
      ids.map(async (id) => {
        // Live map is authoritative for running entries
        const liveEntry = this.live.get(id);
        if (liveEntry) {
          metas.push(liveEntry.meta);
        } else {
          const m = await readMeta(this.storage, id);
          if (m) metas.push(m);
        }
      }),
    );

    const status = filter?.status ?? 'all';
    const filtered = metas.filter(
      (meta) =>
        (status === 'all' || meta.status === status) &&
        (filter?.workspaceId === undefined ||
          meta.workspaceId === filter.workspaceId ||
          (!meta.workspaceId &&
            (filter.workspaceId === 'collective-local' ||
              filter.workspaceId.startsWith('legacy:')))),
    );
    filtered.sort((a, b) => b.startedAt.localeCompare(a.startedAt));

    const offset = filter?.offset ?? 0;
    const limit = filter?.limit ?? 100;
    return filtered.slice(offset, offset + limit).map((m) => this.toHandle(m));
  }

  async readOutput(
    id: string,
    opts?: { bytes?: number; from?: number },
  ): Promise<{ data: Buffer; totalBytes: number; from: number }> {
    const maxBytes = Math.min(opts?.bytes ?? 8192, 1024 * 1024);
    const entry = this.live.get(id);

    if (opts?.from !== undefined) {
      // Seek from log file
      const { createReadStream } = await import('node:fs');
      const logPath = join(this.workspaceRoot, '.legion', 'processes', id, 'output.log');
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(logPath, {
          start: opts.from!,
          end: opts.from! + maxBytes - 1,
        });
        stream.on('data', (c: Buffer | string) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
        );
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      const data = Buffer.concat(chunks);
      const totalBytes = entry?.logByteCount ?? data.length + (opts.from ?? 0);
      return { data, totalBytes, from: opts.from ?? 0 };
    }

    // Processes kept by this manager may still have queued writes, so prefer their ring.
    if (!entry) {
      if (!(await this.inspect(id))) throw new Error(`Process ${id} not found`);
      const logPath = join(this.workspaceRoot, '.legion', 'processes', id, 'output.log');
      try {
        const file = await open(logPath);
        try {
          const { size } = await file.stat();
          const from = Math.max(0, size - maxBytes);
          const data = Buffer.alloc(size - from);
          const { bytesRead } = await file.read(data, 0, data.length, from);
          return { data: data.subarray(0, bytesRead), totalBytes: size, from };
        } finally {
          await file.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return { data: Buffer.alloc(0), totalBytes: 0, from: 0 };
      }
    }
    const data = entry.ringBuffer.tail(maxBytes);
    return {
      data,
      totalBytes: entry.logByteCount,
      from: Math.max(0, entry.logByteCount - data.length),
    };
  }

  async delete(id: string): Promise<void> {
    const entry = this.live.get(id);
    if (entry && entry.meta.status === 'running') {
      throw new Error(`Cannot delete running process ${id}; call stop() first`);
    }
    // Check disk if not in live map
    if (!entry) {
      const meta = await readMeta(this.storage, id);
      if (meta?.status === 'running') {
        throw new Error(`Cannot delete running process ${id}; call stop() first`);
      }
    }
    const dir = join(this.workspaceRoot, '.legion', 'processes', id);
    await rm(dir, { recursive: true, force: true });
    await this.storage.delete(`${id}/meta.json`);
    this.live.delete(id);
  }

  async shutdown(graceMs = 3000): Promise<void> {
    const running = [...this.live.values()].filter((e) => e.meta.status === 'running');
    if (running.length === 0) return;

    // SIGTERM all
    for (const entry of running) {
      try {
        if (entry.backend) {
          void entry.backend.stop({ signal: 'SIGTERM', graceMs }).catch(() => undefined);
        } else {
          this.killChild(entry.child!, 'SIGTERM', entry.meta.tty);
        }
      } catch {
        // best-effort
      }
    }

    // Wait for group up to graceMs
    const exitPromises = running.map(
      (entry) =>
        new Promise<void>((resolve) => {
          entry.emitter.once('exited', () => resolve());
        }),
    );

    await Promise.race([
      Promise.allSettled(exitPromises),
      new Promise<void>((resolve) => setTimeout(resolve, graceMs)),
    ]);

    // SIGKILL stragglers; write meta directly for any still running
    for (const entry of running) {
      if (entry.meta.status === 'running') {
        if (entry.backend) {
          try {
            await entry.backend.stop({ signal: 'SIGKILL', graceMs: 0 });
          } catch {
            // best-effort
          }
          await this.finishEntry(entry, 'killed', null, 'SIGKILL').catch(() => undefined);
          continue;
        }
        try {
          this.killChild(entry.child!, 'SIGKILL', entry.meta.tty);
        } catch {
          // best-effort
        }
        entry.meta.status = 'killed';
        entry.meta.exitedAt = nowIso();
        entry.meta.exitCode = null;
        await writeMeta(this.storage, entry.meta).catch(() => undefined);
        entry.logStream?.end();
        entry.logStream = null;
      }
    }

    this.live.clear();
  }
}
