import type { StorageConfig } from '@legion-collective/types';
import { FileConversationStore } from '../conversation/FileConversationStore.js';
import type { ConversationStore } from '../conversation/ConversationStore.js';
import { SqlConversationStore } from '../conversation/SqlConversationStore.js';
import type { EventBus } from '../events/EventBus.js';
import { MemoryStorage } from './MemoryStorage.js';
import type { Storage } from './Storage.js';
import { createDatabase } from './sql/Database.js';
import { ensureSqliteGitignored } from './sql/gitignore.js';
import { runMigrations } from './sql/Migrations.js';
import { SqlStorage } from './sql/SqlStorage.js';

export interface StorageBackend {
  storage: Storage;
  conversationStore: ConversationStore;
  close(): Promise<void>;
}

export interface CreateBackendOptions {
  config?: StorageConfig;
  workspaceRoot: string;
  legionRoot: string;
  eventBus: EventBus;
  fileStorage: Storage;
}

export async function createBackend(options: CreateBackendOptions): Promise<StorageBackend> {
  const backend = options.config?.backend ?? 'file';

  switch (backend) {
    case 'file':
      return {
        storage: options.fileStorage,
        conversationStore: new FileConversationStore(options.fileStorage, options.eventBus),
        close: async () => undefined,
      };

    case 'memory': {
      const storage = new MemoryStorage();
      return {
        storage,
        conversationStore: new FileConversationStore(storage, options.eventBus),
        close: async () => undefined,
      };
    }

    case 'sql': {
      const { db, filename } = await createDatabase(options.config, options.workspaceRoot);
      try {
        await ensureSqliteGitignored(options.legionRoot, filename);
        await runMigrations(db, { auto: options.config?.sql?.migrations?.auto ?? true });
        return {
          storage: new SqlStorage(db),
          conversationStore: new SqlConversationStore(db, options.eventBus),
          close: async () => {
            await db.destroy();
          },
        };
      } catch (error) {
        await db.destroy();
        throw error;
      }
    }

    default:
      throw new Error(`Unknown storage backend "${backend}"`);
  }
}
