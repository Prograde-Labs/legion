import type { Knex } from 'knex';
import { isAbsolute, relative } from 'node:path';
import { FileConversationStore } from '../../conversation/FileConversationStore.js';
import { SqlConversationStore } from '../../conversation/SqlConversationStore.js';
import { FileStorage } from '../FileStorage.js';
import { SqlStorage } from './SqlStorage.js';

export interface ImportOptions {
  db: Knex;
  legionRoot: string;
  databaseFilename: string;
  force?: boolean;
}

export interface ImportResult {
  storageKeys: number;
  conversations: number;
}

export async function importWorkspace(options: ImportOptions): Promise<ImportResult> {
  const { db, legionRoot, databaseFilename, force = false } = options;
  const fileStorage = new FileStorage(legionRoot);
  const fileConversations = new FileConversationStore(fileStorage);

  const skip = new Set([
    'conversations',
    'credentials.json',
    'secrets',
    'secrets.json',
    'config.json',
    'config.local.json',
    '.gitignore',
  ]);
  const databaseKey = relative(legionRoot, databaseFilename);
  if (!databaseKey.startsWith('..') && !isAbsolute(databaseKey)) {
    skip.add(databaseKey);
    skip.add(`${databaseKey}-wal`);
    skip.add(`${databaseKey}-shm`);
  }

  return db.transaction(async (trx) => {
    const conversationCount = Number(
      (
        (await trx('conversations').count('* as count').first()) as {
          count: number | string;
        }
      ).count,
    );
    const storageCount = Number(
      (
        (await trx('storage').count('* as count').first()) as {
          count: number | string;
        }
      ).count,
    );

    if (conversationCount > 0 || storageCount > 0) {
      if (!force) {
        throw new Error(
          'Target database is not empty. Re-run with --force to replace its contents.',
        );
      }
      await trx('messages').del();
      await trx('conversation_participants').del();
      await trx('conversation_tags').del();
      await trx('conversations').del();
      await trx('storage').del();
    }

    const sqlStorage = new SqlStorage(trx);
    const sqlConversations = new SqlConversationStore(trx);
    let storageKeys = 0;
    await copyTree(fileStorage, sqlStorage, '', skip, () => {
      storageKeys += 1;
    });

    const metas = await fileConversations.list({ status: 'all', includeSubThreads: true });
    let conversations = 0;
    for (const meta of metas) {
      const conversation = await fileConversations.load(meta.id);
      if (!conversation) continue;
      await sqlConversations.importConversation(conversation, trx);
      conversations += 1;
    }

    return { storageKeys, conversations };
  });
}

async function copyTree(
  fileStorage: FileStorage,
  sqlStorage: SqlStorage,
  prefix: string,
  skip: Set<string>,
  onCopy: () => void,
): Promise<void> {
  const entries = await fileStorage.list(prefix);
  for (const entry of entries) {
    const key = prefix ? `${prefix}/${entry}` : entry;
    if (skip.has(key) || /^processes\/[^/]+\/output\.log$/.test(key)) continue;

    let children: string[];
    try {
      children = await fileStorage.list(key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
      const value = await fileStorage.read(key);
      if (value !== null) {
        await sqlStorage.write(key, value);
        onCopy();
      }
      continue;
    }

    if (children.length === 0) {
      try {
        const value = await fileStorage.read(key);
        if (value !== null) {
          await sqlStorage.write(key, value);
          onCopy();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EISDIR') throw error;
      }
      continue;
    }

    await copyTree(fileStorage, sqlStorage, key, skip, onCopy);
  }
}
