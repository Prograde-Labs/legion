import { processTools } from './process-tools.js';
import type { ToolContext } from '../tools/Tool.js';
import type { ProcessHandle, ExecuteResult } from '@legion-collective/types';

const HANDLE: ProcessHandle = {
  id: 'proc-test',
  command: 'echo',
  args: [],
  cwd: '/tmp',
  tty: false,
  shell: false,
  startedAt: '2026-01-01T00:00:00.000Z',
  startedByParticipantId: 'user-1',
  pid: 1234,
  status: 'running',
  exitCode: null,
  exitedAt: null,
};

function makeCtx(overrides: Partial<ReturnType<typeof makeMockPm>> = {}): ToolContext {
  const pm = makeMockPm(overrides);
  return {
    participant: { id: 'user-1', type: 'user' } as any,
    conversationId: 'conv-1',
    conversation: {} as any,
    collective: {} as any,
    communicationDepth: 0,
    toolRegistry: {} as any,
    config: {} as any,
    eventBus: {} as any,
    storage: {} as any,
    workspaceRoot: '/tmp',
    processManager: pm,
  } as unknown as ToolContext;
}

function makeMockPm(overrides: Record<string, any> = {}) {
  return {
    start: vi.fn().mockResolvedValue(HANDLE),
    execute: vi.fn().mockResolvedValue({
      processId: 'proc-test',
      exitCode: 0,
      stdout: 'hello',
      stderr: '',
      durationMs: 100,
      timedOut: false,
    } satisfies ExecuteResult),
    list: vi.fn().mockResolvedValue([HANDLE]),
    get: vi.fn().mockReturnValue(HANDLE),
    inspect: vi.fn().mockResolvedValue(HANDLE),
    readOutput: vi.fn().mockResolvedValue({ data: Buffer.from('hi'), totalBytes: 2, from: 0 }),
    writeInput: vi.fn().mockResolvedValue(undefined),
    resize: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function getTool(name: string) {
  const t = processTools.find((t) => t.name === name);
  if (!t) throw new Error(`Tool ${name} not found`);
  return t;
}

describe('process tools', () => {
  it('exports 8 tools', () => {
    expect(processTools).toHaveLength(8);
    const names = processTools.map((t) => t.name);
    expect(names).toContain('execute_command');
    expect(names).toContain('start_process');
    expect(names).toContain('list_processes');
    expect(names).toContain('get_process');
    expect(names).toContain('read_process_output');
    expect(names).toContain('write_process_input');
    expect(names).toContain('stop_process');
    expect(names).toContain('delete_process');
  });

  describe('execute_command', () => {
    it('calls pm.execute and returns result', async () => {
      const ctx = makeCtx();
      const tool = getTool('execute_command');
      const result = await tool.execute({ command: 'echo', args: ['hi'] }, ctx);
      expect((result as any).status).toBe('success');
      expect((result as any).data.stdout).toBe('hello');
    });

    it('returns error result on failure', async () => {
      const ctx = makeCtx({ execute: vi.fn().mockRejectedValue(new Error('ENOENT')) });
      const result = await getTool('execute_command').execute({ command: 'nope' }, ctx);
      expect((result as any).status).toBe('error');
    });

    it('defaults cwd to the participant workspace root', async () => {
      const ctx = makeCtx();
      ctx.workspaceRoot = '/work/root';
      await getTool('execute_command').execute({ command: 'pwd' }, ctx);
      const pm = (ctx as any).processManager;
      expect(pm.execute.mock.calls[0][0].cwd).toBe('/work/root');
    });

    it('resolves a relative cwd against the participant workspace root', async () => {
      const ctx = makeCtx();
      ctx.workspaceRoot = '/work/root';
      await getTool('execute_command').execute({ command: 'pwd', cwd: 'sub' }, ctx);
      const pm = (ctx as any).processManager;
      expect(pm.execute.mock.calls[0][0].cwd).toBe('/work/root/sub');
    });

    it('uses an absolute cwd as-is', async () => {
      const ctx = makeCtx();
      ctx.workspaceRoot = '/work/root';
      await getTool('execute_command').execute({ command: 'pwd', cwd: '/other' }, ctx);
      const pm = (ctx as any).processManager;
      expect(pm.execute.mock.calls[0][0].cwd).toBe('/other');
    });
  });

  describe('start_process', () => {
    it('calls pm.start and returns handle', async () => {
      const ctx = makeCtx();
      const result = await getTool('start_process').execute(
        { command: 'sleep', args: ['10'] },
        ctx,
      );
      expect((result as any).status).toBe('success');
      expect((result as any).data.id).toBe('proc-test');
    });

    it('defaults cwd to the participant workspace root', async () => {
      const ctx = makeCtx();
      ctx.workspaceRoot = '/work/root';
      await getTool('start_process').execute({ command: 'sleep', args: ['1'] }, ctx);
      const pm = (ctx as any).processManager;
      expect(pm.start.mock.calls[0][0].cwd).toBe('/work/root');
    });

    it('resolves a relative cwd against the participant workspace root', async () => {
      const ctx = makeCtx();
      ctx.workspaceRoot = '/work/root';
      await getTool('start_process').execute({ command: 'sleep', cwd: 'sub' }, ctx);
      const pm = (ctx as any).processManager;
      expect(pm.start.mock.calls[0][0].cwd).toBe('/work/root/sub');
    });
  });

  describe('list_processes', () => {
    it('returns array of handles filtered by status', async () => {
      const ctx = makeCtx();
      const pm = (ctx as any).processManager;
      const result = await getTool('list_processes').execute(
        { status: 'running', limit: 10, offset: 5 },
        ctx,
      );
      expect(pm.list).toHaveBeenCalledWith({ status: 'running', limit: 10, offset: 5 });
      expect((result as any).status).toBe('success');
      expect(Array.isArray((result as any).data)).toBe(true);
      expect((result as any).data).toHaveLength(1);
      expect((result as any).data[0].id).toBe('proc-test');
    });
  });

  describe('get_process', () => {
    it('returns handle for known id', async () => {
      const ctx = makeCtx();
      const pm = (ctx as any).processManager;
      const result = await getTool('get_process').execute({ id: 'proc-test' }, ctx);
      expect(pm.inspect).toHaveBeenCalledWith('proc-test');
      expect((result as any).status).toBe('success');
      expect((result as any).data.id).toBe('proc-test');
    });

    it('returns error for unknown id', async () => {
      const ctx = makeCtx({ inspect: vi.fn().mockResolvedValue(undefined) });
      const result = await getTool('get_process').execute({ id: 'proc-unknown' }, ctx);
      expect((result as any).status).toBe('error');
    });
  });

  describe('delete_process', () => {
    it('refuses running process', async () => {
      const ctx = makeCtx({
        delete: vi.fn().mockRejectedValue(new Error('Cannot delete running process')),
      });
      const result = await getTool('delete_process').execute({ id: 'proc-test' }, ctx);
      expect((result as any).status).toBe('error');
    });

    it('deletes dead process and returns ok with id', async () => {
      const ctx = makeCtx();
      const pm = (ctx as any).processManager;
      const result = await getTool('delete_process').execute({ id: 'proc-dead' }, ctx);
      expect(pm.delete).toHaveBeenCalledWith('proc-dead');
      expect((result as any).status).toBe('success');
      expect((result as any).data).toEqual({ ok: true, id: 'proc-dead' });
    });
  });

  describe('write_process_input', () => {
    it('handles a dimensions-only request without writing to stdin', async () => {
      const ctx = makeCtx();
      const pm = (ctx as any).processManager;
      const result = await getTool('write_process_input').execute(
        { id: 'proc-test', resize: { cols: 120, rows: 40 } },
        ctx,
      );
      expect(result).toEqual({ status: 'success', data: { ok: true } });
      expect(pm.resize).toHaveBeenCalledWith('proc-test', 120, 40);
      expect(pm.writeInput).not.toHaveBeenCalled();
    });

    it.each([{ data: 'x' }, { eof: 'true' }])(
      'rejects invalid resize requests (%j)',
      async (extra) => {
        const ctx = makeCtx();
        const pm = (ctx as any).processManager;
        const result = await getTool('write_process_input').execute(
          { id: 'proc-test', ...extra, resize: { cols: 120, rows: 40 } },
          ctx,
        );
        expect(result.status).toBe('error');
        expect(pm.resize).not.toHaveBeenCalled();
        expect(pm.writeInput).not.toHaveBeenCalled();
      },
    );

    it('calls pm.writeInput with id, data, and eof default undefined', async () => {
      const ctx = makeCtx();
      const pm = (ctx as any).processManager;
      await getTool('write_process_input').execute({ id: 'proc-test', data: 'hello\n' }, ctx);
      expect(pm.writeInput).toHaveBeenCalledWith('proc-test', 'hello\n', undefined);
      // Note: eof default is applied by ProcessManager, not the tool — the tool passes through.
    });

    it('passes eof:true through', async () => {
      const ctx = makeCtx();
      const pm = (ctx as any).processManager;
      await getTool('write_process_input').execute({ id: 'proc-test', data: '', eof: true }, ctx);
      expect(pm.writeInput).toHaveBeenCalledWith('proc-test', '', true);
    });

    it('accepts EOF without requiring input data', async () => {
      const ctx = makeCtx();
      const pm = (ctx as any).processManager;
      const result = await getTool('write_process_input').execute(
        { id: 'proc-test', eof: true },
        ctx,
      );
      expect(result.status).toBe('success');
      expect(pm.writeInput).toHaveBeenCalledWith('proc-test', '', true);
    });

    it('returns ok:true on success', async () => {
      const ctx = makeCtx();
      const result = await getTool('write_process_input').execute(
        { id: 'proc-test', data: 'x' },
        ctx,
      );
      expect((result as any).status).toBe('success');
      expect((result as any).data).toEqual({ ok: true });
    });

    it('returns error on writeInput failure', async () => {
      const ctx = makeCtx({
        writeInput: vi.fn().mockRejectedValue(new Error('Process not running')),
      });
      const result = await getTool('write_process_input').execute({ id: 'proc-x', data: 'x' }, ctx);
      expect((result as any).status).toBe('error');
    });
  });

  describe('stop_process', () => {
    it('calls pm.stop with id, signal, graceMs and returns handle', async () => {
      const ctx = makeCtx();
      const pm = (ctx as any).processManager;
      const result = await getTool('stop_process').execute(
        { id: 'proc-test', signal: 'SIGKILL', graceMs: 1000 },
        ctx,
      );
      expect(pm.stop).toHaveBeenCalledWith('proc-test', { signal: 'SIGKILL', graceMs: 1000 });
      expect((result as any).status).toBe('success');
      expect((result as any).data.id).toBe('proc-test');
    });

    it('uses SIGTERM and 5000 defaults when omitted', async () => {
      const ctx = makeCtx();
      const pm = (ctx as any).processManager;
      await getTool('stop_process').execute({ id: 'proc-test' }, ctx);
      expect(pm.stop).toHaveBeenCalledWith('proc-test', { signal: undefined, graceMs: undefined });
      // Note: defaults are applied by ProcessManager, not the tool — the tool passes through.
      // This verifies the tool doesn't inject defaults itself.
    });

    it('returns error when stop fails', async () => {
      const ctx = makeCtx({ stop: vi.fn().mockRejectedValue(new Error('Not running')) });
      const result = await getTool('stop_process').execute({ id: 'proc-x' }, ctx);
      expect((result as any).status).toBe('error');
    });
  });

  describe('read_process_output', () => {
    it('returns utf8 decoded data by default', async () => {
      const ctx = makeCtx();
      const result = await getTool('read_process_output').execute({ id: 'proc-test' }, ctx);
      expect((result as any).status).toBe('success');
      expect((result as any).data.data).toBe('hi');
    });

    it('returns base64 when decode:base64', async () => {
      const ctx = makeCtx();
      const result = await getTool('read_process_output').execute(
        { id: 'proc-test', decode: 'base64' },
        ctx,
      );
      expect((result as any).data.data).toBe(Buffer.from('hi').toString('base64'));
    });
  });
});
