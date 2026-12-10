import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage } from './FileStorage.js';
import { MemoryStorage } from './MemoryStorage.js';
import { runStorageContract, type StorageHandle } from './storage-contract.js';
import { createDatabase } from './sql/Database.js';
import { runMigrations } from './sql/Migrations.js';
import { SqlStorage } from './sql/SqlStorage.js';

async function makeFileStorage(): Promise<StorageHandle> {
  const dir = await mkdtemp(join(tmpdir(), 'legion-storage-contract-'));
  return {
    storage: new FileStorage(dir),
    close: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function makeMemoryStorage(): Promise<StorageHandle> {
  return { storage: new MemoryStorage(), close: async () => undefined };
}

async function makeSqlStorage(): Promise<StorageHandle> {
  const dir = await mkdtemp(join(tmpdir(), 'legion-storage-contract-'));
  const { db } = await createDatabase(
    { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
    dir,
  );
  await runMigrations(db);
  return {
    storage: new SqlStorage(db),
    close: async () => {
      await db.destroy();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

runStorageContract('FileStorage', makeFileStorage);
runStorageContract('MemoryStorage', makeMemoryStorage);
runStorageContract('SQLite', makeSqlStorage);
