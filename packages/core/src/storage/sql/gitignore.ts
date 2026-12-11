import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

export async function ensureSqliteGitignored(legionRoot: string, filename: string): Promise<void> {
  const rel = relative(legionRoot, filename);
  if (rel.startsWith('..') || isAbsolute(rel)) return;
  await ensureGitignoreEntries(legionRoot, [rel, `${rel}-wal`, `${rel}-shm`]);
}

async function ensureGitignoreEntries(legionRoot: string, entries: string[]): Promise<void> {
  await mkdir(legionRoot, { recursive: true });
  const gitignorePath = join(legionRoot, '.gitignore');
  let existing = '';
  try {
    existing = await readFile(gitignorePath, 'utf8');
  } catch {
    // Missing .gitignore is created below.
  }

  const lines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = entries.filter((entry) => !lines.has(entry));
  if (missing.length === 0) return;

  const prefix = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  await writeFile(gitignorePath, `${prefix}${missing.join('\n')}\n`, 'utf8');
}
