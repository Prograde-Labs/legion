import { resolve } from 'node:path';
import {
  createDatabase,
  ensureSqliteGitignored,
  importWorkspace,
  runMigrations,
} from '@legion-collective/core';
import { loadMergedConfig } from '../config.js';

interface DbFlags {
  workspace?: string;
  force: boolean;
}

export async function runDbCommand(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command !== 'migrate' && command !== 'import') {
    throw new Error(
      `Unknown db command "${command}". Use "legion db migrate" or "legion db import".`,
    );
  }

  const flags = parseFlags(rest);
  const workspaceRoot = resolve(
    flags.workspace ?? process.env['LEGION_WORKSPACE'] ?? process.cwd(),
  );
  const { config, legionRoot } = await loadMergedConfig(workspaceRoot);

  if (config.storage?.backend !== 'sql') {
    throw new Error('legion db commands require storage.backend = "sql" in .legion/config.json');
  }

  const { db, filename } = await createDatabase(config.storage, workspaceRoot);
  try {
    await ensureSqliteGitignored(legionRoot, filename);
    await runMigrations(db, { auto: true });
    if (command === 'import') {
      const result = await importWorkspace({
        db,
        legionRoot,
        databaseFilename: filename,
        force: flags.force,
      });
      console.log(
        `Imported ${result.storageKeys} key(s) and ${result.conversations} conversation(s).`,
      );
    } else {
      console.log('Migrations are up to date.');
    }
  } finally {
    await db.destroy();
  }
}

function parseFlags(args: string[]): DbFlags {
  let workspace: string | undefined;
  let force = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--workspace') {
      workspace = args[index + 1];
      if (!workspace) throw new Error('--workspace requires a path');
      index += 1;
    } else if (arg === '--force') {
      force = true;
    } else {
      throw new Error(`Unknown option "${arg}"`);
    }
  }
  return { workspace, force };
}
