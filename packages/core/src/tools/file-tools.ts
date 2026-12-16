import type {
  JSONSchema,
  ToolResult,
  WorkspaceSession,
  WorkspaceStat,
} from '@legion-collective/types';
import type { Tool, ToolContext } from './Tool.js';
import { isGuardedConfigured } from './workspace-path.js';
import {
  type WriteRequest,
  compareEntries,
  conditionalWrite,
  createWrite,
  exactByteLimit,
  exactRead,
  guardedDelete,
  guardedListing,
  guardedMkdir,
  guardedRename,
} from './guarded-file-tools.js';
import { WorkspaceConflictError, hasWorkspaceErrorCode } from '../workspace/errors.js';
import { sessionFor } from './session.js';

const legacyMutationRefused: ToolResult = {
  status: 'error',
  error: 'Legacy file mutations are not available for this workspace.',
};

const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_LINE_LENGTH = 2000;

const workspaceParam = {
  type: 'string',
  description: 'Workspace instance or definition id; defaults to the participant workspace.',
};

function splitPhysicalLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function clampLine(line: string): string {
  if (line.length <= MAX_LINE_LENGTH) return line;
  return `${line.slice(0, MAX_LINE_LENGTH)}... (line truncated to ${MAX_LINE_LENGTH} chars)`;
}

function isBinary(text: string): boolean {
  return text.includes('\u0000');
}

function fileError(path: string, err: unknown, verb: 'read' | 'edit'): ToolResult {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return { status: 'error', error: `File not found: ${path}` };
  if (code === 'EISDIR') {
    return {
      status: 'error',
      error:
        verb === 'read'
          ? `Path is a directory, use file_list: ${path}`
          : `Path is a directory: ${path}`,
    };
  }
  return { status: 'error', error: err instanceof Error ? err.message : String(err) };
}

/** Surface a workspace resolver failure as a structured tool error. */
function resolverError(err: unknown): ToolResult {
  const error = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  return {
    status: 'error',
    error,
    ...(typeof code === 'string' ? { data: { code } } : {}),
  };
}

async function resolveSession(
  context: ToolContext,
  workspace?: string,
): Promise<{ session: WorkspaceSession } | { error: ToolResult }> {
  try {
    return { session: await sessionFor(context, workspace) };
  } catch (err) {
    return { error: resolverError(err) };
  }
}

function countOccurrences(text: string, search: string): number {
  if (typeof search !== 'string' || !Number.isSafeInteger(search.length) || search.length <= 0) {
    return 0;
  }
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(search, index)) !== -1) {
    count += 1;
    index += search.length;
  }
  return count;
}

async function plainListing(
  session: WorkspaceSession,
  path: string,
  guarded = false,
): Promise<ToolResult> {
  const entries = (await session.fs.list(path)).slice().sort(compareEntries);
  if (guarded) {
    return {
      status: 'success',
      data: {
        path,
        entries: entries.map((entry) => {
          const entryPath = path === '.' ? entry.name : `${path}/${entry.name}`;
          return {
            ...entry,
            path: entryPath,
            ...(entry.type !== 'other' ? { deleteToken: entryPath } : {}),
          };
        }),
        rootId: session.instanceId,
      },
      content: `Read directory ${path}, ${entries.length} entries`,
    };
  }
  const listing = entries.map((entry) =>
    entry.type === 'directory' ? `${entry.name}/` : entry.name,
  );
  return {
    status: 'success',
    data: { path, entries },
    content: [`Read directory ${path}, ${entries.length} entries`, ...listing].join('\n'),
  };
}

function changedWorkspace(session: WorkspaceSession, rootId?: string): ToolResult | undefined {
  if (rootId === undefined || rootId === session.instanceId) return;
  return {
    status: 'error',
    error: 'The workspace changed. Refresh Files.',
    data: { code: 'workspace_changed' },
  };
}

function unsupportedPlainText(path: string): ToolResult {
  return {
    status: 'error',
    error: `Cannot open text file (UTF-8, max 1 MiB): ${path}`,
    data: { code: 'unsupported' },
  };
}

async function plainExactRead(session: WorkspaceSession, path: string): Promise<ToolResult> {
  let file: Awaited<ReturnType<WorkspaceSession['fs']['read']>>;
  try {
    file = await session.fs.read(path, { maxBytes: exactByteLimit, revision: true });
  } catch (err) {
    return fileError(path, err, 'read');
  }
  const { data } = file;
  if (file.totalBytes > exactByteLimit || data.length > exactByteLimit)
    return unsupportedPlainText(path);
  let text = data.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(data)) return unsupportedPlainText(path);
  const bom = text.startsWith('\ufeff');
  if (bom) text = text.slice(1);
  if (isBinary(text)) return { status: 'error', error: `Cannot read binary file: ${path}` };
  const revision = file.revision ?? 'plain';
  return {
    status: 'success',
    data: {
      path,
      text,
      revision,
      bom,
      eol: text.includes('\r\n') ? 'crlf' : 'lf',
      rootId: session.instanceId,
    },
  };
}

async function plainConditionalWrite(
  session: WorkspaceSession,
  path: string,
  content: string,
  revision: string,
): Promise<ToolResult> {
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > exactByteLimit || bytes.toString('utf8') !== content) {
    return unsupportedPlainText(path);
  }
  if (session.fs.conditionalWrite && revision === 'plain') {
    throw new WorkspaceConflictError('Read the file again before saving.');
  }
  const result = session.fs.conditionalWrite
    ? await session.fs.conditionalWrite(path, content, revision)
    : await session.fs.write(path, content);
  return {
    status: 'success',
    data: { path, created: false, revision: result.revision ?? 'plain' },
    content: `Wrote file successfully: ${path}`,
  };
}

async function plainCreate(
  session: WorkspaceSession,
  path: string,
  content: string,
): Promise<ToolResult> {
  try {
    await session.fs.stat(path);
    return {
      status: 'error',
      error: `File already exists: ${path}`,
      data: { code: 'collision' },
    };
  } catch {
    // Missing is expected.
  }
  try {
    const result = await session.fs.write(path, content);
    return {
      status: 'success',
      data: { path, created: result.created },
      content: `Created file successfully: ${path}`,
    };
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}

const pathParam: JSONSchema = {
  type: 'object',
  properties: { path: { type: 'string' }, workspace: workspaceParam },
  required: ['path'],
};

export const fileReadTool: Tool = {
  name: 'file_read',
  description:
    'Read a UTF-8 text file relative to the participant workspace root; absolute paths inside it are accepted. ' +
    'Returns numbered lines and supports paging with offset and limit. ' +
    "Use mode 'exact' in an enrolled guarded workspace for a bounded, lossless UTF-8 read that returns a revision token.",
  parameters: {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['exact'] },
      rootId: { type: 'string' },
      path: {
        type: 'string',
        description:
          'File to read, relative to the participant workspace root or absolute inside it',
      },
      offset: {
        type: 'integer',
        minimum: 1,
        description: 'The 1-based line to start reading from (default: 1)',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_READ_LINES,
        description: `Maximum number of lines to return (default and cap: ${MAX_READ_LINES})`,
      },
      workspace: workspaceParam,
    },
    required: ['path'],
  },
  async execute(args, context): Promise<ToolResult> {
    const request = args as { path: string; mode?: string; rootId?: string; workspace?: string };
    const resolved = await resolveSession(context, request.workspace);
    if ('error' in resolved) return resolved.error;
    const session = resolved.session;
    if (request.mode === 'exact' && isGuardedConfigured(session.rootPath)) {
      return exactRead(request.path, request.rootId, {
        ...context,
        workspaceRoot: session.rootPath,
      });
    }
    const {
      path,
      offset = 1,
      limit = MAX_READ_LINES,
    } = args as {
      path: string;
      offset?: number;
      limit?: number;
    };
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset)) {
      return { status: 'error', error: 'offset must be a positive integer' };
    }
    if (offset < 1) return { status: 'error', error: 'offset must be at least 1' };
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit)) {
      return { status: 'error', error: 'limit must be a positive integer' };
    }
    if (limit < 1) return { status: 'error', error: 'limit must be at least 1' };

    if (request.mode === 'exact')
      return changedWorkspace(session, request.rootId) ?? plainExactRead(session, path);

    let stats: WorkspaceStat;
    try {
      stats = await session.fs.stat(path);
    } catch (err) {
      return fileError(path, err, 'read');
    }
    if (stats.type === 'directory') {
      return { status: 'error', error: `Path is a directory, use file_list: ${path}` };
    }
    if (stats.type !== 'file') {
      return { status: 'error', error: `Path is not a regular file: ${path}` };
    }

    let text: string;
    try {
      text = (await session.fs.read(path)).data.toString('utf8');
    } catch (err) {
      return fileError(path, err, 'read');
    }
    if (isBinary(text)) return { status: 'error', error: `Cannot read binary file: ${path}` };

    const lines = splitPhysicalLines(text);
    const total = lines.length;
    const start = offset - 1;
    const pageLimit = Math.min(limit, MAX_READ_LINES);
    const selected: string[] = [];
    let bytes = 0;
    let next: number | undefined;

    for (let i = start; i < total && selected.length < pageLimit; i++) {
      const line = clampLine(lines[i]);
      const rendered = `${i + 1}: ${line}`;
      const add = Buffer.byteLength(rendered, 'utf8') + (selected.length > 0 ? 1 : 0);
      const headerBytes = Buffer.byteLength(
        `Read file ${path}, lines ${start + 1}-${start + selected.length + 1}`,
        'utf8',
      );
      const markerBytes = Buffer.byteLength(
        `\n[Output truncated. Continue reading with offset: ${i + 2}]`,
        'utf8',
      );
      if (selected.length > 0 && headerBytes + 1 + bytes + add + markerBytes > MAX_READ_BYTES) {
        next = i + 1;
        break;
      }
      selected.push(line);
      bytes += add;
    }
    if (next === undefined && selected.length === pageLimit && start + selected.length < total) {
      next = start + selected.length + 1;
    }

    const header =
      total === 0
        ? `Read file ${path}, 0 lines`
        : selected.length === 0
          ? `Read file ${path}, 0 lines (offset ${offset} is past the end; the file has ${total} lines)`
          : `Read file ${path}, lines ${start + 1}-${start + selected.length}`;
    const numbered = selected.map((line, i) => `${start + i + 1}: ${line}`);
    const body = [header, ...numbered].join('\n');
    const content =
      next === undefined
        ? body
        : `${body}\n[Output truncated. Continue reading with offset: ${next}]`;

    return {
      status: 'success',
      data: {
        path,
        offset,
        lineCount: selected.length,
        ...(next !== undefined ? { next } : {}),
        content: selected.join('\n'),
      },
      content,
    };
  },
};

export const fileWriteTool: Tool = {
  name: 'file_write',
  description:
    'Write a UTF-8 text file relative to the participant workspace root, creating parents; absolute paths inside it are accepted. ' +
    'Use guarded create mode to create a new file without replacing an existing entry, or conditional mode to save against an observed revision. ' +
    'Prefer file_edit for partial changes outside guarded roots.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      content: { type: 'string' },
      mode: { type: 'string', enum: ['conditional', 'create'] },
      rootId: { type: 'string' },
      revision: { type: 'string' },
      workspace: workspaceParam,
    },
    required: ['path', 'content'],
  },
  async execute(args, context): Promise<ToolResult> {
    const request = args as WriteRequest & { workspace?: string };
    const resolved = await resolveSession(context, request.workspace);
    if ('error' in resolved) return resolved.error;
    const session = resolved.session;
    if (request.mode === 'conditional') {
      if (isGuardedConfigured(session.rootPath)) {
        return conditionalWrite(request, { ...context, workspaceRoot: session.rootPath });
      }
      const changed = changedWorkspace(session, request.rootId);
      if (changed) return changed;
      try {
        return await plainConditionalWrite(
          session,
          request.path,
          request.content,
          request.revision ?? 'plain',
        );
      } catch (err) {
        return {
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          ...(hasWorkspaceErrorCode(err, 'conflict') ? { data: { code: 'conflict' } } : {}),
        };
      }
    }
    if (request.mode === 'create') {
      if (isGuardedConfigured(session.rootPath)) {
        return createWrite(request, { ...context, workspaceRoot: session.rootPath });
      }
      return (
        changedWorkspace(session, request.rootId) ??
        plainCreate(session, request.path, request.content)
      );
    }
    if (isGuardedConfigured(session.rootPath)) return legacyMutationRefused;
    const { path, content } = request;
    try {
      const result = await session.fs.write(path, content);
      return {
        status: 'success',
        data: { path, created: result.created },
        content: `${result.created ? 'Created file successfully' : 'Wrote file successfully'}: ${path}`,
      };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const fileEditTool: Tool = {
  name: 'file_edit',
  description:
    'Edit a UTF-8 text file by replacing an exact string. Prefer this over file_write for partial changes. ' +
    'oldString must match exactly (including whitespace and indentation) and must be unique unless replaceAll is true. ' +
    'When copying text from file_read output, omit the leading line-number prefixes.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'File to edit, relative to the participant workspace root or absolute inside it',
      },
      oldString: { type: 'string', description: 'Exact text to find and replace' },
      newString: { type: 'string', description: 'Replacement text; must differ from oldString' },
      replaceAll: {
        type: 'boolean',
        default: false,
        description: 'Replace every occurrence. When false, oldString must match exactly once.',
      },
      workspace: workspaceParam,
    },
    required: ['path', 'oldString', 'newString'],
  },
  async execute(args, context): Promise<ToolResult> {
    const {
      path,
      oldString,
      newString,
      replaceAll = false,
      workspace,
    } = args as {
      path: unknown;
      oldString: unknown;
      newString: unknown;
      replaceAll?: unknown;
      workspace?: string;
    };
    if (typeof path !== 'string') return { status: 'error', error: 'path must be a string' };
    if (typeof oldString !== 'string') {
      return { status: 'error', error: 'oldString must be a string' };
    }
    if (typeof newString !== 'string') {
      return { status: 'error', error: 'newString must be a string' };
    }
    if (typeof replaceAll !== 'boolean') {
      return { status: 'error', error: 'replaceAll must be a boolean' };
    }
    if (oldString.length === 0) {
      return {
        status: 'error',
        error: 'oldString must not be empty. Use file_write to create or overwrite a file.',
      };
    }
    if (oldString === newString) {
      return {
        status: 'error',
        error: 'No changes to apply: oldString and newString are identical.',
      };
    }

    const resolved = await resolveSession(context, workspace);
    if ('error' in resolved) return resolved.error;
    const session = resolved.session;
    if (isGuardedConfigured(session.rootPath)) return legacyMutationRefused;

    const stats = await session.fs.stat(path).catch((err: unknown) => {
      return err instanceof Error ? err : new Error(String(err));
    });
    if (stats instanceof Error) return fileError(path, stats, 'edit');
    if (stats.type === 'directory') {
      return { status: 'error', error: `Path is a directory: ${path}` };
    }
    if (stats.type !== 'file') {
      return { status: 'error', error: `Path is not a regular file: ${path}` };
    }

    let buffer: Buffer;
    try {
      buffer = (await session.fs.read(path)).data;
    } catch (err) {
      return fileError(path, err, 'edit');
    }
    const text = buffer.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(buffer)) {
      return { status: 'error', error: `File is not valid UTF-8: ${path}` };
    }
    if (isBinary(text)) return { status: 'error', error: `Cannot edit binary file: ${path}` };

    const matches = countOccurrences(text, oldString);
    if (matches === 0) {
      return {
        status: 'error',
        error: `Could not find oldString in ${path}. It must match exactly, including whitespace and indentation.`,
      };
    }
    if (matches > 1 && !replaceAll) {
      return {
        status: 'error',
        error: `Found ${matches} matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true.`,
      };
    }

    const updated = replaceAll
      ? text.split(oldString).join(newString)
      : text.replace(oldString, () => newString);
    try {
      await session.fs.write(path, updated);
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }

    const replacements = replaceAll ? matches : 1;
    return {
      status: 'success',
      data: { path, replacements },
      content: `Edited ${path} (${replacements} replacement${replacements === 1 ? '' : 's'})`,
    };
  },
};

export const fileListTool: Tool = {
  name: 'file_list',
  description:
    'List entries of a directory relative to the participant workspace root; absolute paths inside it are accepted. ' +
    "Use mode 'guarded' in an enrolled workspace to receive an opaque rootId and per-entry delete tokens.",
  parameters: {
    ...pathParam,
    properties: {
      path: { type: 'string' },
      mode: { type: 'string', enum: ['guarded'] },
      rootId: { type: 'string' },
      watchedPath: { type: 'string' },
      baseline: { type: 'string' },
      workspace: workspaceParam,
    },
  },
  async execute(args, context): Promise<ToolResult> {
    const { path, mode, rootId, watchedPath, baseline, workspace } = args as {
      path: string;
      mode?: string;
      rootId?: string;
      watchedPath?: string;
      baseline?: string;
      workspace?: string;
    };
    const resolved = await resolveSession(context, workspace);
    if ('error' in resolved) return resolved.error;
    const session = resolved.session;
    if (mode === 'guarded' && isGuardedConfigured(session.rootPath)) {
      return guardedListing(
        path,
        rootId,
        session.rootPath,
        context.participant.id,
        watchedPath,
        baseline,
      );
    }
    try {
      return (
        changedWorkspace(session, rootId) ?? (await plainListing(session, path, mode === 'guarded'))
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { status: 'error', error: `Directory not found: ${path}` };
      if (code === 'ENOTDIR') return { status: 'error', error: `Path is not a directory: ${path}` };
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

interface MutationRequest {
  path: string;
  rootId?: string;
}
const mutationPathParam: JSONSchema = {
  ...pathParam,
  properties: { path: { type: 'string' }, rootId: { type: 'string' }, workspace: workspaceParam },
};

export const fileMkdirTool: Tool = {
  name: 'file_mkdir',
  description:
    'Create one directory in an enrolled guarded workspace. Its parent must already exist.',
  parameters: mutationPathParam,
  async execute(args, context): Promise<ToolResult> {
    const { path, rootId, workspace } = args as MutationRequest & { workspace?: string };
    const resolved = await resolveSession(context, workspace);
    if ('error' in resolved) return resolved.error;
    const session = resolved.session;
    if (isGuardedConfigured(session.rootPath)) {
      return guardedMkdir(path, rootId, { ...context, workspaceRoot: session.rootPath });
    }
    const changed = changedWorkspace(session, rootId);
    if (changed) return changed;
    try {
      await session.fs.mkdir(path);
      return { status: 'success', data: { path }, content: `Created directory: ${path}` };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const fileRenameTool: Tool = {
  name: 'file_rename',
  description:
    'Move one file or directory within an enrolled workspace without overwriting the destination. A directory move relocates its subtree.',
  parameters: {
    ...mutationPathParam,
    properties: {
      path: { type: 'string' },
      destination: { type: 'string' },
      rootId: { type: 'string' },
      workspace: workspaceParam,
    },
    required: ['path', 'destination'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { path, destination, rootId, workspace } = args as MutationRequest & {
      destination: string;
      workspace?: string;
    };
    const resolved = await resolveSession(context, workspace);
    if ('error' in resolved) return resolved.error;
    const session = resolved.session;
    if (isGuardedConfigured(session.rootPath)) {
      return guardedRename(path, destination, rootId, {
        ...context,
        workspaceRoot: session.rootPath,
      });
    }
    const changed = changedWorkspace(session, rootId);
    if (changed) return changed;
    try {
      await session.fs.stat(destination);
      return {
        status: 'error',
        error: `The destination already exists: ${destination}`,
        data: { code: 'collision' },
      };
    } catch {
      // Missing destination is expected.
    }
    try {
      await session.fs.rename(path, destination);
      return {
        status: 'success',
        data: { moved: true },
        content: `Moved ${path} to ${destination}`,
      };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const fileDeleteTool: Tool = {
  name: 'file_delete',
  description:
    'Delete a regular file or an empty directory in an enrolled workspace. Requires the deleteToken from a guarded listing by the same caller.',
  parameters: {
    ...mutationPathParam,
    properties: {
      path: { type: 'string' },
      rootId: { type: 'string' },
      deleteToken: { type: 'string' },
      workspace: workspaceParam,
    },
    required: ['path'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { path, rootId, deleteToken, workspace } = args as MutationRequest & {
      deleteToken?: string;
      workspace?: string;
    };
    const resolved = await resolveSession(context, workspace);
    if ('error' in resolved) return resolved.error;
    const session = resolved.session;
    if (isGuardedConfigured(session.rootPath)) {
      return guardedDelete(path, rootId, deleteToken as string, {
        ...context,
        workspaceRoot: session.rootPath,
      });
    }
    const changed = changedWorkspace(session, rootId);
    if (changed) return changed;
    try {
      await session.fs.delete(path);
      return { status: 'success', data: { path }, content: `Deleted ${path}` };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const fileTools: Tool[] = [
  fileReadTool,
  fileWriteTool,
  fileEditTool,
  fileListTool,
  fileMkdirTool,
  fileRenameTool,
  fileDeleteTool,
];
