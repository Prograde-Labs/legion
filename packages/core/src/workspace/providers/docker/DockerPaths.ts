import { posix } from 'node:path';
import { WorkspaceCapabilityError } from '../../errors.js';
import type { DockerCommandRunner } from './DockerShellRunner.js';

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function lexicalContainerPath(workspacePath: string, input: string): string {
  const root = posix.normalize(workspacePath);
  const candidate = posix.isAbsolute(input)
    ? posix.normalize(input)
    : posix.normalize(posix.join(root, input));
  const rel = posix.relative(root, candidate);
  if (rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel)) {
    throw new WorkspaceCapabilityError(`Invalid path (outside workspace): ${input}`);
  }
  return candidate;
}

export async function resolveWorkspaceRoot(
  runner: DockerCommandRunner,
  workspacePath: string,
): Promise<string> {
  const result = await runner.run(`cd -P -- ${shellQuote(workspacePath)} && pwd -P`, {
    cwd: '/',
    timeoutMs: 10000,
  });
  if (result.exitCode !== 0) {
    throw new WorkspaceCapabilityError(
      `Workspace root '${workspacePath}' does not exist in the container`,
    );
  }
  return result.stdout.toString('utf8').trim();
}

export async function resolveContainerPath(
  runner: DockerCommandRunner,
  workspacePath: string,
  input: string,
): Promise<string> {
  const lexical = lexicalContainerPath(workspacePath, input);
  const script = [
    'resolve_path() {',
    '  target=$1; rest=',
    '  while [ ! -e "$target" ] && [ ! -L "$target" ]; do',
    '    base=${target##*/}; rest="/$base$rest"; target=${target%/*}',
    '    [ -n "$target" ] || target=/',
    '    [ "$target" = / ] && break',
    '  done',
    '  resolved=$(readlink -f -- "$target") || exit 1',
    '  printf \'%s%s\\n\' "$resolved" "$rest"',
    '}',
    `resolve_path ${shellQuote(lexical)}`,
  ].join('\n');
  const result = await runner.run(script, { cwd: workspacePath, timeoutMs: 10000 });
  if (result.exitCode !== 0) {
    throw new WorkspaceCapabilityError(`Invalid path (outside workspace): ${input}`);
  }
  const resolved = result.stdout.toString('utf8').trim();
  const rel = posix.relative(workspacePath, resolved);
  if (rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel)) {
    throw new WorkspaceCapabilityError(`Invalid path (outside workspace): ${input}`);
  }
  return resolved;
}
