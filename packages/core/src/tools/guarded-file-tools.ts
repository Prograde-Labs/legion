import type { BigIntStats } from 'node:fs';
import { constants } from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolResult } from '@legion-collective/types';
import type { ToolContext } from './Tool.js';
import {
  GuardedFileError,
  type GuardedRoot,
  guardedComponents,
  guardedOperation,
  guardedPath,
  stageName,
  verifyStage,
} from './workspace-path.js';

export const exactByteLimit = 1024 * 1024;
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
export async function exactRead(
  path: string,
  rootId: unknown,
  context: ToolContext,
): Promise<ToolResult> {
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

export interface WriteRequest {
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
export async function createWrite(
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

export async function conditionalWrite(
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

export type Entry = {
  name: string;
  type: 'file' | 'directory' | 'other';
  path?: string;
  deleteToken?: string;
};
const order: Record<Entry['type'], number> = { directory: 0, file: 1, other: 2 };
export const compareEntries = (a: Entry, b: Entry) =>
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

export async function guardedListing(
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

export async function guardedMkdir(
  path: string,
  rootId: unknown,
  context: ToolContext,
): Promise<ToolResult> {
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
}

export async function guardedRename(
  path: string,
  destination: string,
  rootId: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  try {
    return await guardedOperation(context.workspaceRoot, rootId, async (root) => {
      const source = await guardedPath(root, path, 'entry');
      if (path === destination)
        return {
          status: 'success',
          data: { path, destination, moved: false },
          content: 'No move was needed.',
        };
      guardedComponents(destination);
      if (source.stat?.isDirectory() && destination.startsWith(`${path}/`))
        throw new GuardedFileError('invalid_destination', 'Cannot move a folder into itself.');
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
}

export async function guardedDelete(
  path: string,
  rootId: unknown,
  deleteToken: string,
  context: ToolContext,
): Promise<ToolResult> {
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
}
