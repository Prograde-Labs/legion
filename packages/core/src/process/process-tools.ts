import { isAbsolute, resolve } from 'node:path';
import type { SpawnConfig, ToolResult, WorkspaceSession } from '@legion-collective/types';
import type { Tool, ToolContext } from '../tools/Tool.js';
import { sessionFor } from '../tools/session.js';
import { WorkspaceNotFoundError } from '../workspace/errors.js';
import type { ProcessManager } from './ProcessManager.js';

function pm(ctx: ToolContext): ProcessManager {
  return ctx.processManager as ProcessManager;
}

function ok(data: unknown): ToolResult {
  return { status: 'success', data };
}

/** Structured tool error; preserves a workspace error code when the cause has one. */
function err(error: unknown): ToolResult {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    status: 'error',
    error: String(error),
    ...(typeof code === 'string' ? { data: { code } } : {}),
  };
}

/** A workspace whose provider lacks the capability this tool needs. */
function capabilityError(message: string): ToolResult {
  return { status: 'error', error: message, data: { code: 'workspace_capability' } };
}

function resolveCwd(ctx: ToolContext, cwd: string | undefined): string {
  if (!cwd) return ctx.workspaceRoot;
  return isAbsolute(cwd) ? cwd : resolve(ctx.workspaceRoot, cwd);
}

/**
 * Legacy hosts (and their tests) have no workspace resolver or eager session
 * and pass no workspace id. Those calls keep using the ProcessManager directly
 * so cwd and listing semantics stay exactly as they were before workspaces.
 */
function isLegacyProcessCall(ctx: ToolContext, workspace?: string): boolean {
  return !ctx.resolveWorkspace && !ctx.workspace && workspace === undefined;
}

/**
 * Resolve the session for a process call. On hosts without a resolver the
 * eagerly opened session is authoritative: a matching or omitted workspace id
 * uses it, and any other id is inaccessible. With a resolver, the resolver
 * enforces access control.
 */
async function processSession(ctx: ToolContext, workspace?: string): Promise<WorkspaceSession> {
  if (!ctx.resolveWorkspace && ctx.workspace) {
    if (workspace === undefined || workspace === ctx.workspace.instanceId) return ctx.workspace;
    throw new WorkspaceNotFoundError(workspace);
  }
  return sessionFor(ctx, workspace);
}

const workspaceParam = {
  type: 'string',
  description: 'Workspace instance or definition id; defaults to the participant workspace.',
};

const spawnInputSchema = {
  type: 'object',
  properties: {
    command: { type: 'string', description: 'Executable path or name' },
    args: { type: 'array', items: { type: 'string' }, default: [] },
    cwd: {
      type: 'string',
      description:
        'Working directory; defaults to the participant workspace root. ' +
        'Relative paths resolve against it.',
    },
    env: { type: 'object', additionalProperties: { type: 'string' }, default: {} },
    tty: { type: 'boolean', default: false, description: 'Allocate a PTY (pseudo-terminal)' },
    shell: { type: 'boolean', default: false, description: 'Wrap command in /bin/sh -c' },
    name: { type: 'string', description: 'Optional display name' },
    cols: { type: 'number', default: 80, description: 'PTY columns (tty mode only)' },
    rows: { type: 'number', default: 24, description: 'PTY rows (tty mode only)' },
    workspace: workspaceParam,
  },
  required: ['command'],
};

export const executeCommandTool: Tool = {
  name: 'execute_command',
  description:
    'Run a shell command synchronously and return its stdout, stderr, and exit code. Blocks until the command exits or timeoutMs is reached.',
  parameters: {
    ...spawnInputSchema,
    properties: {
      ...spawnInputSchema.properties,
      timeoutMs: {
        type: 'number',
        default: 60000,
        description: 'Milliseconds before SIGTERM is sent; 0 = no timeout',
      },
    },
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const a = args as any;
      if (isLegacyProcessCall(ctx, a.workspace)) {
        const result = await pm(ctx).execute(
          {
            command: a.command,
            args: a.args,
            cwd: resolveCwd(ctx, a.cwd),
            env: a.env,
            tty: a.tty,
            shell: a.shell,
            name: a.name,
            cols: a.cols,
            rows: a.rows,
          },
          ctx.participant.id,
          { timeoutMs: a.timeoutMs },
        );
        return ok(result);
      }
      const session = await processSession(ctx, a.workspace);
      if (!session.exec) {
        return capabilityError('This workspace does not support command execution.');
      }
      const result = await session.exec.exec(a.command, {
        args: a.args,
        cwd: a.cwd,
        env: a.env,
        tty: a.tty,
        shell: a.shell,
        name: a.name,
        cols: a.cols,
        rows: a.rows,
        timeoutMs: a.timeoutMs,
        participantId: ctx.participant.id,
      });
      return ok(result);
    } catch (e) {
      return err(e);
    }
  },
};

export const startProcessTool: Tool = {
  name: 'start_process',
  description:
    'Start a long-running process asynchronously. Returns immediately with a process handle. Use read_process_output, write_process_input, and stop_process to interact with it.',
  parameters: spawnInputSchema,
  async execute(argsRaw: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const { workspace, ...args } = argsRaw as Record<string, unknown> & { workspace?: string };
      if (isLegacyProcessCall(ctx, workspace)) {
        const handle = await pm(ctx).start(
          { ...args, cwd: resolveCwd(ctx, args.cwd as string | undefined) } as SpawnConfig,
          ctx.participant.id,
        );
        return ok(handle);
      }
      const session = await processSession(ctx, workspace);
      if (!session.exec?.start) {
        return capabilityError('This workspace does not support long-running processes.');
      }
      const handle = await session.exec.start(args.command as string, {
        args: args.args as string[] | undefined,
        cwd: args.cwd as string | undefined,
        env: args.env as Record<string, string> | undefined,
        tty: args.tty as boolean | undefined,
        shell: args.shell as boolean | undefined,
        name: args.name as string | undefined,
        cols: args.cols as number | undefined,
        rows: args.rows as number | undefined,
        participantId: ctx.participant.id,
      });
      return ok(handle);
    } catch (e) {
      return err(e);
    }
  },
};

export const listProcessesTool: Tool = {
  name: 'list_processes',
  description: 'List processes (running and historical). Sorted by startedAt descending.',
  parameters: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['running', 'exited', 'killed', 'abandoned', 'all'],
        default: 'all',
      },
      limit: { type: 'number', default: 100 },
      offset: { type: 'number', default: 0 },
      workspace: workspaceParam,
    },
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const a = args as any;
      if (isLegacyProcessCall(ctx, a.workspace)) {
        const handles = await pm(ctx).list({
          status: a.status,
          limit: a.limit,
          offset: a.offset,
        });
        return ok(handles);
      }
      const session = await processSession(ctx, a.workspace);
      let handles = session.exec?.list
        ? await session.exec.list()
        : (await pm(ctx).list()).filter((handle) => handle.workspaceId === session.instanceId);
      if (a.status && a.status !== 'all') {
        handles = handles.filter((handle) => handle.status === a.status);
      }
      const offset = a.offset ?? 0;
      const limit = a.limit ?? 100;
      return ok(handles.slice(offset, offset + limit));
    } catch (e) {
      return err(e);
    }
  },
};

export const getProcessTool: Tool = {
  name: 'get_process',
  description: 'Get the current state of a single process by id.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const a = args as any;
      const handle = await pm(ctx).inspect(a.id);
      if (!handle) return err(`Process ${a.id} not found`);
      if (handle.workspaceId) await processSession(ctx, handle.workspaceId);
      return ok(handle);
    } catch (e) {
      return err(e);
    }
  },
};

export const readProcessOutputTool: Tool = {
  name: 'read_process_output',
  description:
    'Read captured output from a process. Omit `from` to get the ring buffer tail (fast). Provide `from` (byte offset) to read historical output from the log file.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      bytes: { type: 'number', default: 8192, description: 'Max bytes to return (cap: 1 MiB)' },
      from: { type: 'number', description: 'Byte offset in output.log; omit for ring buffer tail' },
      decode: { type: 'string', enum: ['utf8', 'base64'], default: 'utf8' },
    },
    required: ['id'],
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const a = args as any;
      const handle = await pm(ctx).inspect(a.id);
      if (!handle) return err(`Process ${a.id} not found`);
      const session = await processSession(ctx, handle.workspaceId);
      if (!session.exec?.readOutput) {
        return capabilityError('This workspace does not expose process output.');
      }
      const result = await session.exec.readOutput(a.id, { bytes: a.bytes, from: a.from });
      const decode = a.decode ?? 'utf8';
      return ok({
        data: decode === 'base64' ? result.data.toString('base64') : result.data.toString('utf8'),
        totalBytes: result.totalBytes,
        from: result.from,
      });
    } catch (e) {
      return err(e);
    }
  },
};

export const writeProcessInputTool: Tool = {
  name: 'write_process_input',
  description:
    'Write data to a running process stdin or PTY. Pass resize instead of data to resize a PTY.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      data: { type: 'string' },
      eof: { type: 'boolean', description: 'Send EOF / close stdin' },
      resize: {
        type: 'object',
        properties: {
          cols: { type: 'integer', minimum: 1, maximum: 1000 },
          rows: { type: 'integer', minimum: 1, maximum: 1000 },
        },
        required: ['cols', 'rows'],
      },
    },
    required: ['id'],
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const a = args as {
        id: string;
        data?: string;
        eof?: boolean;
        resize?: { cols: number; rows: number };
      };
      if (a.eof !== undefined && typeof a.eof !== 'boolean') return err('EOF must be a boolean');
      if (a.resize !== undefined) {
        if (!a.resize || a.data !== undefined || a.eof === true) {
          return err('Provide terminal dimensions or input, not both');
        }
        const handle = await pm(ctx).inspect(a.id);
        if (!handle) return err(`Process ${a.id} not found`);
        if (handle.workspaceId) await processSession(ctx, handle.workspaceId);
        pm(ctx).resize(a.id, a.resize.cols, a.resize.rows);
      } else {
        const data = a.data ?? (a.eof === true ? '' : undefined);
        if (typeof data !== 'string') return err('Provide input data, EOF, or terminal dimensions');
        const handle = await pm(ctx).inspect(a.id);
        if (!handle) return err(`Process ${a.id} not found`);
        const session = await processSession(ctx, handle.workspaceId);
        if (!session.exec?.writeInput) {
          return capabilityError('This workspace does not accept process input.');
        }
        await session.exec.writeInput(a.id, data, a.eof);
      }
      return ok({ ok: true });
    } catch (e) {
      return err(e);
    }
  },
};

export const stopProcessTool: Tool = {
  name: 'stop_process',
  description:
    'Stop a running process. Sends SIGTERM by default, waits graceMs, then escalates to SIGKILL.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      signal: { type: 'string', enum: ['SIGTERM', 'SIGKILL'], default: 'SIGTERM' },
      graceMs: { type: 'number', default: 5000 },
    },
    required: ['id'],
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const a = args as any;
      const handle = await pm(ctx).inspect(a.id);
      if (!handle) return err(`Process ${a.id} not found`);
      const session = await processSession(ctx, handle.workspaceId);
      if (!session.exec?.stop) return capabilityError('This workspace cannot stop processes.');
      await session.exec.stop(a.id, { signal: a.signal, graceMs: a.graceMs });
      return ok(pm(ctx).get(a.id) ?? (await pm(ctx).inspect(a.id)));
    } catch (e) {
      return err(e);
    }
  },
};

export const deleteProcessTool: Tool = {
  name: 'delete_process',
  description:
    'Delete the record of a dead process (meta.json, output.log, and directory). Refuses if the process is still running — call stop_process first.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const a = args as any;
      const handle = await pm(ctx).inspect(a.id);
      if (!handle) return err(`Process ${a.id} not found`);
      const session = await processSession(ctx, handle.workspaceId);
      if (session.exec?.delete) await session.exec.delete(a.id);
      else await pm(ctx).delete(a.id);
      return ok({ ok: true, id: a.id });
    } catch (e) {
      return err(e);
    }
  },
};

export const processTools: Tool[] = [
  executeCommandTool,
  startProcessTool,
  listProcessesTool,
  getProcessTool,
  readProcessOutputTool,
  writeProcessInputTool,
  stopProcessTool,
  deleteProcessTool,
];
