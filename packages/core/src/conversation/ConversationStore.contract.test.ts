import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus } from '../events/EventBus.js';
import { FileStorage } from '../storage/FileStorage.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { createDatabase } from '../storage/sql/Database.js';
import { runMigrations } from '../storage/sql/Migrations.js';
import { FileConversationStore } from './FileConversationStore.js';
import { SqlConversationStore } from './SqlConversationStore.js';
import {
  runConversationStoreContract,
  type ConversationStoreHandle,
} from './conversation-store-contract.js';

async function makeFileHandle(): Promise<ConversationStoreHandle> {
  const dir = await mkdtemp(join(tmpdir(), 'legion-conv-contract-'));
  const eventBus = new EventBus();
  return {
    store: new FileConversationStore(new FileStorage(dir), eventBus),
    sibling: () => new FileConversationStore(new FileStorage(dir), eventBus),
    eventBus,
    close: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function makeMemoryHandle(): Promise<ConversationStoreHandle> {
  const storage = new MemoryStorage();
  const eventBus = new EventBus();
  return {
    store: new FileConversationStore(storage, eventBus),
    sibling: () => new FileConversationStore(storage, eventBus),
    eventBus,
    close: async () => undefined,
  };
}

async function makeSqlHandle(): Promise<ConversationStoreHandle> {
  const dir = await mkdtemp(join(tmpdir(), 'legion-conv-contract-'));
  const { db } = await createDatabase(
    { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
    dir,
  );
  await runMigrations(db);
  const eventBus = new EventBus();
  return {
    store: new SqlConversationStore(db, eventBus),
    sibling: () => new SqlConversationStore(db, eventBus),
    eventBus,
    close: async () => {
      await db.destroy();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

runConversationStoreContract('FileConversationStore', makeFileHandle);
runConversationStoreContract('Memory-backed FileConversationStore', makeMemoryHandle);
runConversationStoreContract('SqlConversationStore', makeSqlHandle);
