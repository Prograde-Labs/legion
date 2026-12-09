import type { BigIntStats, Stats } from 'node:fs';
import { constants } from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import {
  lstat,
  mkdir,
  open,
  readFile,
  stat,
  writeFile,
  readdir,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import type { JSONSchema, ToolResult } from '@legion-collective/types';
import type { Tool, ToolContext } from './Tool.js';
import {
  GuardedFileError,
  type GuardedRoot,
  guardedOperation,
  guardedPath,
  isGuardedConfigured,
  stageName,
  verifyStage,
} from './workspace-path.js';

const legacyMutationRefused: ToolResult = {
  status: 'error',
  error: 'Legacy file mutations are not available for this workspace.',
};

const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_LINE_LENGTH = 2000;

function resolveInWorkspace(context: ToolContext, path: string): string | null {
  const root = resolve(context.workspaceRoot);
  const resolved = isAbsolute(path) ? normalize(path) : normalize(join(root, path));
  const rel = relative(root, resolved);
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return resolved;
}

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

async function checkRegularFile(
  target: string,
  path: string,
  verb: 'read' | 'edit',
): Promise<ToolResult | null> {
  let stats: Stats;
  try {
    stats = await stat(target);
  } catch (err) {
    return fileError(path, err, verb);
  }
  if (stats.isDirectory()) {
    return {
      status: 'error',
      error:
        verb === 'read'
          ? `Path is a directory, use file_list: ${path}`
          : `Path is a directory: ${path}`,
    };
  }
  if (!stats.isFile()) return { status: 'error', error: `Path is not a regular file: ${path}` };
  return null;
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

const pathParam: JSONSchema = {
  type: 'object',
  properties: { path: { type: 'string' } },
  required: ['path'],
};

const exactByteLimit = 1024 * 1024;
const signingKey = randomBytes(32);
interface Observation {
  purpose: 'revision' | 'delete';
  root: string;
  caller: string;
  path: string;
  seq: number;
  fingerprint?: string;
}
interface Journal {
  seq: number;
  changes: { seq: number; paths: string[] }[];
}
const journals = new WeakMap<GuardedRoot, Journal>();
function journal(root: GuardedRoot): Journal {
  let value = journals.get(root);
  if (!value) {
    value = { seq: 0, changes: [] };
    journals.set(root, value);
  }
  return value;
}
function mac(payload: string) {
  return createHmac('sha256', signingKey).update(payload).digest();
}
function signObservation(
  root: GuardedRoot,
  caller: string,
  path: string,
  purpose: Observation['purpose'],
  fingerprint?: string,
): string {
  const payload = Buffer.from(
    JSON.stringify({
      purpose,
      root: root.id,
      caller,
      path,
      seq: journal(root).seq,
      fingerprint,
    } satisfies Observation),
  ).toString('base64url');
  return `${payload}.${mac(payload).toString('base64url')}`;
}

function observation(
  root: GuardedRoot,
  caller: string,
  path: string,
  purpose: Observation['purpose'],
  token: unknown,
): Observation | undefined {
  if (typeof token !== 'string' || token.length > 32768) return;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return;
  const given = Buffer.from(signature, 'base64url');
  const expected = mac(payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return;
  const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Observation;
  if (
    value.root === root.id &&
    value.caller === caller &&
    value.path === path &&
    value.purpose === purpose
  )
    return value;
  return undefined;
}
function isCurrent(root: GuardedRoot, value: Observation): boolean {
  const { seq, changes } = journal(root);
  return (
    value.seq <= seq &&
    value.seq >= (changes.length ? changes[0].seq - 1 : seq) &&
    !changes.some(
      (change) =>
        change.seq > value.seq &&
        change.paths.some((path) => path === value.path || value.path.startsWith(`${path}/`)),
    )
  );
}
function recordChange(root: GuardedRoot, ...paths: string[]) {
  const value = journal(root);
  value.changes.push({ seq: ++value.seq, paths });
  if (value.changes.length > 4096) value.changes.shift();
}
function revisionConflict() {
  return new GuardedFileError('conflict', 'The entry changed. Reload before continuing.');
}

function unsupportedText(): GuardedFileError {
  return new GuardedFileError(
    'unsupported',
    'Open a UTF-8 text file no larger than 1 MiB with consistent LF or CRLF line endings.',
  );
}
function textFormat(bytes: Buffer) {
  const decoded = bytes.toString('utf8');
  if (!Buffer.from(decoded).equals(bytes) || decoded.includes('\0')) throw unsupportedText();
  const bom = decoded.startsWith('\ufeff');
  const body = bom ? decoded.slice(1) : decoded;
  const crlf = body.includes('\r\n');
  const text = body.replaceAll('\r\n', '\n');
  if (
    body.startsWith('\ufeff') ||
    text.includes('\r') ||
    (crlf && body.replaceAll('\r\n', '').includes('\n'))
  )
    throw unsupportedText();
  return { bom, eol: crlf ? 'crlf' : 'lf', text };
}
async function boundedBytes(handle: FileHandle): Promise<Buffer> {
  const buffer = Buffer.alloc(exactByteLimit + 1);
  let used = 0;
  while (used < buffer.length) {
    const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
    if (!bytesRead) return buffer.subarray(0, used);
    used += bytesRead;
  }
  throw unsupportedText();
}
function fingerprint(stat: BigIntStats, bytes: Buffer): string {
  return createHmac('sha256', signingKey)
    .update([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'))
    .update('\0')
    .update(bytes)
    .digest('base64url');
}
async function checkedHandle(target: string, stat: BigIntStats, flags: number) {
  const handle = await open(target, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const checked = await handle.stat({ bigint: true });
    if (
      !checked.isFile() ||
      checked.nlink !== 1n ||
      checked.dev !== stat.dev ||
      checked.ino !== stat.ino
    ) {
      throw new GuardedFileError('conflict', 'The file changed. Reload before continuing.');
    }
    return { handle, checked };
  } catch (err) {
    await handle.close();
    throw err;
  }
}
async function exactRead(path: string, rootId: unknown, context: ToolContext): Promise<ToolResult> {
  const caller = context.participant.id;
  try {
    return await guardedOperation(context.workspaceRoot, rootId, async (root) => {
      const { target, stat } = await guardedPath(root, path, 'file');
      const { handle, checked } = await checkedHandle(target, stat!, constants.O_RDONLY);
      try {
        if (checked.size > BigInt(exactByteLimit)) throw unsupportedText();
        const bytes = await boundedBytes(handle);
        return {
          status: 'success',
          data: {
            path,
            rootId: root.id,
            ...textFormat(bytes),
            revision: signObservation(root, caller, path, 'revision', fingerprint(checked, bytes)),
          },
          content: 'Opened text file.',
        };
      } finally {
        await handle.close();
      }
    });
  } catch (err) {
    return guardedResultError('read', err);
  }
}

export const fileReadTool: Tool = {
  name: 'file_read',
  description:
    'Read a UTF-8 text file relative to the participant workspace root; absolute paths inside it are accepted. ' +
    'Returns numbered lines and supports paging with offset and limit.',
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
    },
    required: ['path'],
  },
  async execute(args, context): Promise<ToolResult> {
    const request = args as { path: string; mode?: string; rootId?: string };
    if (request.mode === 'exact') return exactRead(request.path, request.rootId, context);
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

    const target = resolveInWorkspace(context, path);
    if (!target) return { status: 'error', error: `Invalid path (outside workspace): ${path}` };

    const fileCheck = await checkRegularFile(target, path, 'read');
    if (fileCheck) return fileCheck;

    let text: string;
    try {
      text = await readFile(target, 'utf8');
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

const stageDisabled = new WeakSet<GuardedRoot>();
async function finishStagedBytes(handle: FileHandle, bytes: Buffer) {
  for (let offset = 0; offset < bytes.length;) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
    if (!bytesWritten) throw new Error('Stage write made no progress');
    offset += bytesWritten;
  }
}

async function stageMutation<T>(
  root: GuardedRoot,
  path: string,
  target: string,
  bytes: Buffer,
  original: BigIntStats | undefined,
  result: (stat: BigIntStats) => T,
): Promise<T> {
  if (stageDisabled.has(root))
    throw new GuardedFileError(
      'staging_unavailable',
      'Ask the administrator to verify workspace staging.',
    );
  const stageDir = await verifyStage(root);
  const temporary = join(stageDir, randomBytes(24).toString('hex'));
  const staged = await open(temporary, 'wx', 0o600);
  let published = false;
  try {
    await finishStagedBytes(staged, bytes);
    if (original) {
      try {
        if ((original.mode & 0o7000n) !== 0n) throw new Error('Special mode');
        const stagingStat = await staged.stat({ bigint: true });
        if (stagingStat.uid !== original.uid || stagingStat.gid !== original.gid)
          await staged.chown(Number(original.uid), Number(original.gid));
        await staged.chmod(Number(original.mode & 0o777n));
        const final = await staged.stat({ bigint: true });
        if (
          final.uid !== original.uid ||
          final.gid !== original.gid ||
          (final.mode & 0o7777n) !== (original.mode & 0o777n)
        )
          throw new Error('Different metadata');
      } catch {
        throw new GuardedFileError(
          'metadata_not_preservable',
          'The original was not replaced. Copy your draft or save it to a new file if permitted.',
        );
      }
    } else {
      await staged.chmod(0o600);
    }
    await rename(temporary, target);
    published = true;
    recordChange(root, path);
    const response = result(await staged.stat({ bigint: true }));
    await staged.close();
    return response;
  } catch (err) {
    await staged.close().catch(() => undefined);
    if (published) {
      console.error('guarded_files_failure', {
        operation: 'write',
        phase: 'postcommit',
        code: 'UNKNOWN',
      });
      throw new GuardedFileError(
        'outcome_unknown',
        'The write may have completed. Do not retry without checking Files.',
      );
    }
    try {
      await unlink(temporary);
    } catch {
      stageDisabled.add(root);
      console.error('guarded_files_failure', {
        operation: 'write',
        phase: 'cleanup',
        code: 'UNKNOWN',
      });
    }
    throw err;
  }
}

interface WriteRequest {
  path: string;
  content: string;
  mode?: string;
  rootId?: string;
  revision?: string;
}
function serializedText(content: unknown): Buffer {
  if (typeof content !== 'string' || Buffer.byteLength(content) > exactByteLimit)
    throw unsupportedText();
  const bytes = Buffer.from(content);
  if (bytes.toString('utf8') !== content) throw unsupportedText();
  textFormat(bytes);
  return bytes;
}
async function createWrite(
  { path, content, rootId }: WriteRequest,
  context: ToolContext,
): Promise<ToolResult> {
  try {
    return await guardedOperation(context.workspaceRoot, rootId, async (root) => {
      const bytes = serializedText(content);
      const { target } = await guardedPath(root, path, 'new');
      return stageMutation<ToolResult>(root, path, target, bytes, undefined, () => ({
        status: 'success',
        data: { path, created: true },
        content: 'Created text file.',
      }));
    });
  } catch (err) {
    return guardedResultError('create', err);
  }
}

async function conditionalWrite(
  { path, content, rootId, revision }: WriteRequest,
  context: ToolContext,
): Promise<ToolResult> {
  const caller = context.participant.id;
  try {
    return await guardedOperation(context.workspaceRoot, rootId, async (root) => {
      const token = observation(root, caller, path, 'revision', revision);
      if (!token || !isCurrent(root, token)) throw revisionConflict();
      const bytes = serializedText(content);
      const { target, stat } = await guardedPath(root, path, 'file').catch((err: unknown) => {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (
          code === 'ENOENT' ||
          code === 'ENOTDIR' ||
          code === 'unsupported' ||
          code === 'invalid_path' ||
          code === 'not_directory'
        )
          throw revisionConflict();
        throw err;
      });
      const { handle, checked } = await checkedHandle(target, stat!, constants.O_RDWR);
      try {
        const old = await boundedBytes(handle).catch((err: unknown) => {
          if (err instanceof GuardedFileError && err.code === 'unsupported')
            throw revisionConflict();
          throw err;
        });
        if (fingerprint(checked, old) !== token.fingerprint) throw revisionConflict();
      } finally {
        await handle.close();
      }
      return stageMutation<ToolResult>(root, path, target, bytes, checked, (saved) => ({
        status: 'success',
        data: {
          path,
          created: false,
          revision: signObservation(root, caller, path, 'revision', fingerprint(saved, bytes)),
        },
        content: 'Saved text file.',
      }));
    });
  } catch (err) {
    return guardedResultError('write', err);
  }
}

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
    },
    required: ['path', 'content'],
  },
  async execute(args, context): Promise<ToolResult> {
    const request = args as WriteRequest;
    if (request.mode === 'conditional') return conditionalWrite(request, context);
    if (request.mode === 'create') return createWrite(request, context);
    if (isGuardedConfigured(context.workspaceRoot)) return legacyMutationRefused;
    const { path, content } = request;
    const target = resolveInWorkspace(context, path);
    if (!target) return { status: 'error', error: `Invalid path (outside workspace): ${path}` };

    let created = true;
    try {
      await stat(target);
      created = false;
    } catch {
      created = true;
    }

    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
      return {
        status: 'success',
        data: { path, created },
        content: `${created ? 'Created file successfully' : 'Wrote file successfully'}: ${path}`,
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
    },
    required: ['path', 'oldString', 'newString'],
  },
  async execute(args, context): Promise<ToolResult> {
    if (isGuardedConfigured(context.workspaceRoot)) return legacyMutationRefused;
    const {
      path,
      oldString,
      newString,
      replaceAll = false,
    } = args as {
      path: unknown;
      oldString: unknown;
      newString: unknown;
      replaceAll?: unknown;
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

    const target = resolveInWorkspace(context, path);
    if (!target) return { status: 'error', error: `Invalid path (outside workspace): ${path}` };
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

    const fileCheck = await checkRegularFile(target, path, 'edit');
    if (fileCheck) return fileCheck;

    let buffer: Buffer;
    try {
      buffer = await readFile(target);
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
      await writeFile(target, updated, 'utf8');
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

type Entry = {
  name: string;
  type: 'file' | 'directory' | 'other';
  path?: string;
  deleteToken?: string;
};
const order: Record<Entry['type'], number> = { directory: 0, file: 1, other: 2 };
const compareEntries = (a: Entry, b: Entry) =>
  order[a.type] - order[b.type] || a.name.localeCompare(b.name);

function guardedResultError(operation: string, err: unknown): ToolResult {
  if (err instanceof GuardedFileError) {
    return { status: 'error', data: { code: err.code }, error: err.message };
  }
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return {
      status: 'error',
      data: { code: 'missing' },
      error: 'The requested entry no longer exists.',
    };
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return { status: 'error', data: { code: 'permission' }, error: 'Permission denied.' };
  }
  console.error('guarded_files_failure', { operation, phase: 'precommit', code: 'UNKNOWN' });
  return { status: 'error', data: { code: 'unexpected' }, error: 'The file operation failed.' };
}

async function guardedListing(
  path: string,
  rootId: unknown,
  workspaceRoot: string,
  caller: string,
  watchedPath?: string,
  baseline?: string,
): Promise<ToolResult> {
  try {
    return await guardedOperation(workspaceRoot, rootId, async (root) => {
      const { target } = await guardedPath(root, path, 'directory', true);
      const dirents = await readdir(target, { withFileTypes: true, encoding: 'buffer' });
      const entries: Entry[] = [];
      for (const dirent of dirents) {
        const name = dirent.name.toString('utf8');
        const type = dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : 'other';
        const entry: Entry = { name, type };
        if (
          type !== 'other' &&
          !(path === '.' && name === stageName) &&
          Buffer.from(name).equals(dirent.name)
        ) {
          const stat = await lstat(join(target, name), { bigint: true });
          if (
            stat.dev === root.stat.dev &&
            (stat.isDirectory() || (stat.isFile() && stat.nlink === 1n))
          ) {
            entry.path = path === '.' ? name : `${path}/${name}`;
            entry.deleteToken = signObservation(root, caller, entry.path, 'delete');
          }
        }
        entries.push(entry);
      }
      const watched =
        typeof watchedPath === 'string' &&
        (path === '.'
          ? !watchedPath.includes('/')
          : watchedPath.slice(0, watchedPath.lastIndexOf('/')) === path)
          ? observation(root, caller, watchedPath, 'revision', baseline)
          : undefined;
      const baselineCurrent = watched ? isCurrent(root, watched) : undefined;
      return {
        status: 'success',
        data: {
          path,
          entries: entries.sort(compareEntries),
          rootId: root.id,
          ...(baselineCurrent !== undefined ? { baselineCurrent } : {}),
        },
        content: `Read directory, ${entries.length} entries`,
      };
    });
  } catch (err) {
    return guardedResultError('list', err);
  }
}

export const fileListTool: Tool = {
  name: 'file_list',
  description:
    'List entries of a directory relative to the participant workspace root; absolute paths inside it are accepted.',
  parameters: {
    ...pathParam,
    properties: {
      path: { type: 'string' },
      mode: { type: 'string', enum: ['guarded'] },
      rootId: { type: 'string' },
      watchedPath: { type: 'string' },
      baseline: { type: 'string' },
    },
  },
  async execute(args, context): Promise<ToolResult> {
    const { path, mode, rootId, watchedPath, baseline } = args as {
      path: string;
      mode?: string;
      rootId?: string;
      watchedPath?: string;
      baseline?: string;
    };
    if (mode === 'guarded')
      return guardedListing(
        path,
        rootId,
        context.workspaceRoot,
        context.participant.id,
        watchedPath,
        baseline,
      );
    const target = resolveInWorkspace(context, path);
    if (!target) return { status: 'error', error: `Invalid path (outside workspace): ${path}` };

    let dirents;
    try {
      dirents = await readdir(target, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { status: 'error', error: `Directory not found: ${path}` };
      if (code === 'ENOTDIR') return { status: 'error', error: `Path is not a directory: ${path}` };
      return { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }

    const entries = dirents
      .map((dirent): Entry => ({
        name: dirent.name,
        type: dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : 'other',
      }))
      .sort(compareEntries);

    const listing = entries.map((entry) =>
      entry.type === 'directory' ? `${entry.name}/` : entry.name,
    );
    const content = [`Read directory ${path}, ${entries.length} entries`, ...listing].join('\n');

    return { status: 'success', data: { path, entries }, content };
  },
};

interface MutationRequest {
  path: string;
  rootId?: string;
}
const mutationPathParam: JSONSchema = {
  ...pathParam,
  properties: { path: { type: 'string' }, rootId: { type: 'string' } },
};

export const fileMkdirTool: Tool = {
  name: 'file_mkdir',
  description:
    'Create one directory in an enrolled guarded workspace. Its parent must already exist.',
  parameters: mutationPathParam,
  async execute(args, context): Promise<ToolResult> {
    const { path, rootId } = args as MutationRequest;
    try {
      return await guardedOperation(context.workspaceRoot, rootId, async (root) => {
        const { target } = await guardedPath(root, path, 'new');
        await mkdir(target, { mode: 0o700 });
        recordChange(root, path);
        return { status: 'success', data: { path }, content: 'Created directory.' };
      });
    } catch (err) {
      return guardedResultError('mkdir', err);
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
    },
    required: ['path', 'destination'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { path, destination, rootId } = args as MutationRequest & { destination: string };
    try {
      return await guardedOperation(context.workspaceRoot, rootId, async (root) => {
        const source = await guardedPath(root, path, 'entry');
        if (path === destination)
          return {
            status: 'success',
            data: { path, destination, moved: false },
            content: 'No move was needed.',
          };
        const output = await guardedPath(root, destination, 'new').catch((err: unknown) => {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (
            code === 'ENOENT' ||
            code === 'ENOTDIR' ||
            code === 'invalid_path' ||
            code === 'not_directory'
          )
            throw new GuardedFileError(
              'invalid_destination',
              'Choose a destination inside an existing workspace folder.',
            );
          throw err;
        });
        if (source.stat?.isDirectory() && destination.startsWith(`${path}/`))
          throw new GuardedFileError('invalid_destination', 'Cannot move a folder into itself.');
        await rename(source.target, output.target);
        recordChange(root, path, destination);
        return {
          status: 'success',
          data: { path, destination, moved: true },
          content: 'Moved entry.',
        };
      });
    } catch (err) {
      return guardedResultError('rename', err);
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
    },
    required: ['path', 'deleteToken'],
  },
  async execute(args, context): Promise<ToolResult> {
    const { path, rootId, deleteToken } = args as MutationRequest & { deleteToken: string };
    const caller = context.participant.id;
    try {
      return await guardedOperation(context.workspaceRoot, rootId, async (root) => {
        const token = observation(root, caller, path, 'delete', deleteToken);
        if (!token || !isCurrent(root, token)) throw revisionConflict();
        const source = await guardedPath(root, path, 'entry').catch((err: unknown) => {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (
            code === 'ENOENT' ||
            code === 'ENOTDIR' ||
            code === 'unsupported' ||
            code === 'invalid_path' ||
            code === 'not_directory'
          )
            throw revisionConflict();
          throw err;
        });
        try {
          if (source.stat!.isDirectory()) await rmdir(source.target);
          else await unlink(source.target);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code === 'ENOTEMPTY' || code === 'EEXIST')
            throw new GuardedFileError('not_empty', 'Only empty folders can be deleted.');
          throw err;
        }
        recordChange(root, path);
        return { status: 'success', data: { path }, content: 'Deleted entry.' };
      });
    } catch (err) {
      return guardedResultError('delete', err);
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
