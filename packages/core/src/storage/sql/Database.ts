import knexFactory from 'knex';
import type { Knex } from 'knex';
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { StorageConfig } from '@legion-collective/types';

export interface DatabaseHandle {
  db: Knex;
  filename: string;
}

interface BetterSqliteConnection {
  pragma(source: string): unknown;
  close(): void;
}

export async function createDatabase(
  config: StorageConfig | undefined,
  workspaceRoot: string,
): Promise<DatabaseHandle> {
  const client = config?.sql?.client ?? 'better-sqlite3';
  if (client !== 'better-sqlite3') {
    throw new Error(`storage.sql.client "${client}" is not supported yet; use "better-sqlite3"`);
  }

  const filename = resolveSqliteFilename(config, workspaceRoot);
  await mkdir(dirname(filename), { recursive: true });

  const db = knexFactory({
    client,
    connection: { filename },
    useNullAsDefault: true,
    pool: {
      min: 1,
      max: 1,
      afterCreate: (
        connection: BetterSqliteConnection,
        done: (err: Error | null, connection: unknown) => void,
      ) => {
        try {
          connection.pragma('busy_timeout = 5000');
          connection.pragma('foreign_keys = ON');
          connection.pragma('journal_mode = WAL');
        } catch (error) {
          // Knex has not yet handed this connection to the pool.
          connection.close();
          done(error as Error, connection);
          return;
        }
        done(null, connection);
      },
    },
  });

  try {
    await db.raw('SELECT 1');
    return { db, filename };
  } catch (error) {
    await db.destroy();
    throw error;
  }
}

export function resolveSqliteFilename(
  config: StorageConfig | undefined,
  workspaceRoot: string,
): string {
  const raw = process.env['LEGION_DATABASE_URL'] ??
    config?.sql?.connection ?? { filename: '.legion/legion.sqlite3' };
  const filename = typeof raw === 'string' ? raw : raw.filename;
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new Error(
      'storage.sql.connection must be a filename string or an object with a "filename" string',
    );
  }
  return isAbsolute(filename) ? filename : resolve(workspaceRoot, filename);
}
