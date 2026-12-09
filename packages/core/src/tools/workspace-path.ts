import type { BigIntStats } from 'node:fs';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';

export const stageName = '.legion-files-stage';
const configName = 'LEGION_GUARDED_FILE_ROOTS';

export class GuardedFileError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function configuredRoots(value: string | undefined): string[] {
  if (!value) return [];
  let roots: unknown;
  try {
    roots = JSON.parse(value);
  } catch {
    /* reported below */
  }
  if (
    !Array.isArray(roots) ||
    !roots.every((p) => typeof p === 'string' && isAbsolute(p) && !p.includes('\0'))
  ) {
    throw new Error(`${configName} must be a JSON array of absolute paths`);
  }
  return roots;
}

function stageUsable(stage: BigIntStats, root: BigIntStats): boolean {
  return (
    stage.isDirectory() &&
    stage.dev === root.dev &&
    stage.uid === BigInt(process.geteuid!()) &&
    (stage.mode & 0o7777n) === 0o700n
  );
}

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export interface GuardedRoot {
  readonly path: string;
  readonly id: string;
  readonly stat: BigIntStats;
  readonly stage: BigIntStats;
}

const configured = configuredRoots(process.env[configName]);
const enrolled = new Map<string, GuardedRoot>();
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
const configuredCanonical = configured.map(canonicalPath);
export function isGuardedConfigured(root: string): boolean {
  if (configured.length === 0) return false;
  const normalized = resolve(root);
  return (
    configured.includes(root) ||
    configured.some((path) => resolve(path) === normalized) ||
    configuredCanonical.includes(canonicalPath(root))
  );
}

if (process.platform === 'linux') {
  const canonical = configuredCanonical;
  for (const [index, path] of configured.entries()) {
    if (
      canonical[index] !== path ||
      canonical.some(
        (other, i) =>
          i !== index &&
          (other === path ||
            path.startsWith(other === '/' ? '/' : `${other}/`) ||
            other.startsWith(path === '/' ? '/' : `${path}/`)),
      )
    )
      continue;
    try {
      const stat = lstatSync(path, { bigint: true });
      const stage = lstatSync(join(path, stageName), { bigint: true });
      if (stat.isDirectory() && stageUsable(stage, stat)) {
        enrolled.set(path, { path, id: randomUUID(), stat, stage });
      }
    } catch {
      // Refuse guarded access to unusable roots; never enable legacy writes here.
    }
  }
}

let tail: Promise<unknown> = Promise.resolve();
export function guardedOperation<T>(
  path: string,
  rootId: unknown,
  work: (root: GuardedRoot) => Promise<T>,
): Promise<T> {
  const result = tail.then(async () => {
    const root = enrolled.get(path);
    if (!root)
      throw new GuardedFileError(
        'workspace_unavailable',
        'Guarded files are not available for this workspace.',
      );
    if (rootId !== undefined && rootId !== root.id)
      throw new GuardedFileError('workspace_changed', 'The workspace has changed. Reopen Files.');
    const current = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!current?.isDirectory() || !sameEntry(current, root.stat)) {
      enrolled.delete(path);
      throw new GuardedFileError(
        'workspace_unavailable',
        'The guarded workspace is no longer available.',
      );
    }
    return work(root);
  });
  tail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export async function verifyStage(root: GuardedRoot): Promise<string> {
  const path = join(root.path, stageName);
  const current = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!current || !stageUsable(current, root.stat) || !sameEntry(current, root.stage)) {
    throw new GuardedFileError(
      'staging_unavailable',
      'Ask the administrator to verify workspace staging.',
    );
  }
  return path;
}

export function guardedComponents(path: unknown, allowRoot = false): string[] {
  if (path === '.' && allowRoot) return [];
  if (typeof path !== 'string' || Buffer.from(path).toString('utf8') !== path) {
    throw new GuardedFileError('invalid_path', 'Invalid workspace-relative path.');
  }
  const parts = path.split('/');
  if (
    parts[0] === stageName ||
    parts.some((p) => !p || p === '.' || p === '..' || p.includes('\0'))
  ) {
    throw new GuardedFileError('invalid_path', 'Invalid workspace-relative path.');
  }
  return parts;
}

export async function guardedPath(
  root: GuardedRoot,
  path: unknown,
  kind: 'file' | 'directory' | 'entry' | 'new',
  allowRoot = false,
) {
  const parts = guardedComponents(path, allowRoot);
  let target = root.path;
  let stat = root.stat;
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    const last = index === parts.length - 1;
    try {
      stat = await lstat(target, { bigint: true });
    } catch (err) {
      if (last && kind === 'new' && (err as NodeJS.ErrnoException).code === 'ENOENT')
        return { target, stat: undefined };
      throw err;
    }
    if (last && kind === 'new')
      throw new GuardedFileError('collision', 'The destination already exists.');
    if (stat.isSymbolicLink() || stat.dev !== root.stat.dev)
      throw new GuardedFileError('invalid_path', 'This entry cannot be accessed.');
    if ((!last || kind === 'directory') && !stat.isDirectory())
      throw new GuardedFileError('not_directory', 'The folder no longer exists.');
    if (
      last &&
      (kind === 'file' || (kind === 'entry' && !stat.isDirectory())) &&
      (!stat.isFile() || stat.nlink !== 1n)
    ) {
      throw new GuardedFileError('unsupported', 'This entry is not a supported regular file.');
    }
  }
  return { target, stat };
}
