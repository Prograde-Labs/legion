# SQL Storage Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in SQL backend (SQLite first) for Legion's `Storage` and `ConversationStore`, with knex migrations, a one-time import command, and the file backend unchanged as the default.

**Architecture:** A `createBackend()` factory returns a `Storage` plus a `ConversationStore`. `backend: "sql"` builds a knex instance, runs or verifies in-code migrations, and returns `SqlStorage` (one `storage` table) and `SqlConversationStore` (normalized conversation tables). `LegionProcess` creates the `EventBus` before the backend and uses the returned stores; credentials and secrets stay on `FileStorage`.

**Tech Stack:** TypeScript (NodeNext ESM), knex 3, better-sqlite3 13, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-sql-storage-design.md`

## Global Constraints

- Node engines: `^22.22.2 || ^24.15.0 || >=26.0.0`.
- `better-sqlite3@^13.2.0` and `knex@^3.3.0` are dependencies of `packages/core`.
- `file` is the default backend; existing `.legion/` workspaces are unchanged.
- Default SQLite path: `<workspaceRoot>/.legion/legion.sqlite3`.
- Only `better-sqlite3` is wired; other clients fail fast with "not supported yet".
- Migrations auto-run by default; `storage.sql.migrations.auto = false` fails startup when pending.
- Schema types stay dialect-neutral: `varchar`/`text`, `bigint`, `double`, `boolean`; JSON is text.
- Keep `Storage` and `ConversationStore` interfaces unchanged.
- Import is one-way; no dual-write, no auto-import.
- Use `import type` for type-only imports and `.js` extensions on relative ESM imports.
- Every task ends with `git add` + `git commit`.
- Final gate: `npm run format:check`, `npm run typecheck`, `npm test`.

---

## File Structure

| Area              | Files                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| Config types      | `packages/types/src/config.ts`                                                                                   |
| Timestamp helper  | `packages/core/src/conversation/conversation-metadata.ts`                                                        |
| SQL database      | `packages/core/src/storage/sql/Database.ts`                                                                      |
| SQL migrations    | `packages/core/src/storage/sql/Migrations.ts`                                                                    |
| SQL KV            | `packages/core/src/storage/sql/SqlStorage.ts`                                                                    |
| Gitignore helper  | `packages/core/src/storage/sql/gitignore.ts`                                                                     |
| Import            | `packages/core/src/storage/sql/Import.ts`                                                                        |
| Backend factory   | `packages/core/src/storage/Backend.ts`                                                                           |
| SQL conversations | `packages/core/src/conversation/SqlConversationStore.ts`                                                         |
| Contract suites   | `packages/core/src/storage/storage-contract.ts`, `packages/core/src/conversation/conversation-store-contract.ts` |
| Runtime config    | `packages/runtime/src/config.ts`                                                                                 |
| Runtime wiring    | `packages/runtime/src/LegionProcess.ts`                                                                          |
| CLI               | `packages/runtime/src/cli/db.ts`, `packages/runtime/bin/legion.js`                                               |
| Docs              | `README.md`, `docs/legion-v2-greenfield-spec.md`                                                                 |

---

### Task 1: Dependencies, config types, timestamp helper

**Files:**

- Modify: `packages/core/package.json`
- Modify: `package-lock.json` (via `npm install`)
- Modify: `packages/types/src/config.ts`
- Modify: `packages/core/src/conversation/conversation-metadata.ts`
- Test: `packages/core/src/conversation/conversation-metadata.test.ts`

**Interfaces:**

- Produces: `StorageConfig { backend?: 'file' | 'memory' | 'sql'; sql?: SqlStorageConfig }`, `SqlStorageConfig`, and `parseConversationTimestampMs(value: string): number | undefined`.

- [ ] **Step 1: Install dependencies in the thread worktree**

Run from the worktree root:

```bash
npm ci
npm install --workspace=packages/core knex@^3.3.0 better-sqlite3@^13.2.0
```

Expected: `packages/core/package.json` gains `knex` and `better-sqlite3`; `package-lock.json` updates.

- [ ] **Step 2: Extend the config types**

Replace the existing `StorageConfig` in `packages/types/src/config.ts` with:

```ts
export interface SqlStorageConfig {
  client?: 'better-sqlite3' | 'sqlite3' | 'pg' | 'mysql2';
  connection?: string | { filename?: string; [key: string]: unknown };
  migrations?: { auto?: boolean };
}

export interface StorageConfig {
  backend?: 'file' | 'memory' | 'sql';
  sql?: SqlStorageConfig;
}
```

- [ ] **Step 3: Write the failing timestamp test**

Add to `packages/core/src/conversation/conversation-metadata.test.ts`:

```ts
import { parseConversationTimestampMs } from './conversation-metadata.js';

describe('parseConversationTimestampMs', () => {
  it('parses ISO timestamps to epoch milliseconds', () => {
    expect(parseConversationTimestampMs('2026-01-01T00:00:00.000Z')).toBe(
      Date.parse('2026-01-01T00:00:00.000Z'),
    );
    expect(parseConversationTimestampMs('2026-01-01T01:00:00+01:00')).toBe(
      Date.parse('2026-01-01T00:00:00.000Z'),
    );
  });

  it('returns undefined for invalid timestamps', () => {
    expect(parseConversationTimestampMs('not-a-date')).toBeUndefined();
    expect(parseConversationTimestampMs('2026-02-30T00:00:00.000Z')).toBeUndefined();
  });
});
```

- [ ] **Step 4: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/conversation/conversation-metadata.test.ts`
Expected: FAIL with "parseConversationTimestampMs is not exported".

- [ ] **Step 5: Implement the helper**

Add to `packages/core/src/conversation/conversation-metadata.ts`, below `parseIsoTimestamp`:

```ts
export function parseConversationTimestampMs(value: string): number | undefined {
  const parsed = parseIsoTimestamp(value);
  if (!parsed) return undefined;
  const fraction = parsed.fraction ? Number(`0.${parsed.fraction}`) : 0;
  return Math.round((parsed.wholeSeconds + fraction) * 1000);
}
```

- [ ] **Step 6: Run the test to verify it passes**

Run: `npx vitest run packages/core/src/conversation/conversation-metadata.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/core/package.json package-lock.json packages/types/src/config.ts \
  packages/core/src/conversation/conversation-metadata.ts \
  packages/core/src/conversation/conversation-metadata.test.ts
git commit -m "feat(storage): add SQL config types and timestamp helper"
```

---

### Task 2: SQL database factory and migrations

**Files:**

- Create: `packages/core/src/storage/sql/Database.ts`
- Create: `packages/core/src/storage/sql/Migrations.ts`
- Test: `packages/core/src/storage/sql/Database.test.ts`

**Interfaces:**

- Produces: `createDatabase(config: StorageConfig | undefined, workspaceRoot: string): Promise<{ db: Knex; filename: string }>`, `resolveSqliteFilename(...)`, `migrations: Migration[]`, `migrationSource`, and `runMigrations(db: Knex, options?: { auto?: boolean }): Promise<void>`.

- [ ] **Step 1: Write the failing database test**

Create `packages/core/src/storage/sql/Database.test.ts`:

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase } from './Database.js';
import { migrationSource, migrations, runMigrations } from './Migrations.js';

describe('SQL database and migrations', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-'));
    delete process.env['LEGION_DATABASE_URL'];
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates the schema and is idempotent', async () => {
    const { db } = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    await runMigrations(db);
    const tables = (await db('sqlite_master').select('name').where('type', 'table')).map(
      (row: { name: string }) => row.name,
    );
    expect(tables).toEqual(
      expect.arrayContaining([
        'storage',
        'conversations',
        'conversation_tags',
        'conversation_participants',
        'messages',
      ]),
    );
    expect(await db.migrate.currentVersion({ migrationSource })).toBe(
      migrations[migrations.length - 1].name,
    );
    await runMigrations(db);
    await db.destroy();
  });

  it('fails when auto migrations are off and the schema is stale', async () => {
    const { db } = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    await expect(runMigrations(db, { auto: false })).rejects.toThrow('legion db migrate');
    await db.destroy();
  });

  it('resolves relative filenames against the workspace root', async () => {
    const { db, filename } = await createDatabase({ backend: 'sql' }, dir);
    expect(filename).toBe(join(dir, '.legion', 'legion.sqlite3'));
    await db.destroy();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/storage/sql/Database.test.ts`
Expected: FAIL with "Cannot find module './Database.js'".

- [ ] **Step 3: Implement `Database.ts`**

```ts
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
        connection.pragma('foreign_keys = ON');
        connection.pragma('journal_mode = WAL');
        connection.pragma('busy_timeout = 5000');
        done(null, connection);
      },
    },
  });

  await db.raw('PRAGMA foreign_keys = ON');
  await db.raw('PRAGMA busy_timeout = 5000');
  await db.raw('PRAGMA journal_mode = WAL');
  return { db, filename };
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
```

- [ ] **Step 4: Implement `Migrations.ts`**

```ts
import type { Knex } from 'knex';

export interface Migration {
  name: string;
  up(knex: Knex): Promise<void>;
  down(knex: Knex): Promise<void>;
}

export const migrations: Migration[] = [
  {
    name: '001_initial_schema',
    async up(db) {
      await db.schema.createTable('storage', (t) => {
        t.string('key', 512).primary();
        t.text('value').notNullable();
        t.text('updated_at');
      });

      await db.schema.createTable('conversations', (t) => {
        t.string('id', 255).primary();
        t.string('schema_version', 32).notNullable();
        t.text('created_at').notNullable();
        t.text('updated_at').notNullable();
        t.bigInteger('updated_at_ms').notNullable();
        t.text('title');
        t.string('status', 32);
        t.string('status_effective', 32).notNullable();
        t.string('active_branch_head', 255).notNullable();
        t.string('parent_conversation_id', 255);
        t.string('parent_tool_call_id', 255);
        t.text('origin_json');
        t.text('titles_json');
        t.text('tags_json');
        t.text('middleware_state_json');
        t.index(['status_effective', 'updated_at_ms'], 'conversations_status_updated');
        t.index(['parent_conversation_id'], 'conversations_parent');
      });

      await db.schema.createTable('conversation_tags', (t) => {
        t.string('conversation_id', 255)
          .notNullable()
          .references('id')
          .inTable('conversations')
          .onDelete('CASCADE');
        t.string('tag', 255).notNullable();
        t.primary(['conversation_id', 'tag']);
        t.index(['tag', 'conversation_id'], 'conversation_tags_tag');
      });

      await db.schema.createTable('conversation_participants', (t) => {
        t.string('conversation_id', 255)
          .notNullable()
          .references('id')
          .inTable('conversations')
          .onDelete('CASCADE');
        t.string('participant_id', 255).notNullable();
        t.bigInteger('first_seq').notNullable();
        t.primary(['conversation_id', 'participant_id']);
        t.index(['participant_id', 'conversation_id'], 'conversation_participants_participant');
      });

      await db.schema.createTable('messages', (t) => {
        t.string('id', 255).primary();
        t.string('conversation_id', 255)
          .notNullable()
          .references('id')
          .inTable('conversations')
          .onDelete('CASCADE');
        t.bigInteger('seq').notNullable();
        t.string('parent_id', 255);
        t.string('sender_id', 255).notNullable();
        t.string('recipient_id', 255).notNullable();
        t.string('reply_to', 255);
        t.string('role', 16).notNullable();
        t.text('content').notNullable();
        t.text('reasoning');
        t.string('type', 16);
        t.string('status', 32).notNullable();
        t.text('timestamp').notNullable();
        t.bigInteger('timestamp_ms').notNullable();
        t.boolean('internal');
        t.string('edit_of', 255);
        t.string('superseded_by', 255);
        t.text('pruned_at');
        t.string('pruned_by', 255);
        t.text('compacts_json');
        t.text('tool_calls_json');
        t.text('tool_results_json');
        t.bigInteger('usage_input');
        t.bigInteger('usage_output');
        t.bigInteger('usage_reasoning');
        t.bigInteger('usage_cache_read');
        t.bigInteger('usage_cache_write');
        t.double('usage_cost');
        t.string('usage_model_id', 255);
        t.string('usage_provider_id', 255);
        t.unique(['conversation_id', 'seq']);
        t.index(['conversation_id', 'timestamp_ms'], 'messages_conversation_timestamp');
      });
    },
    async down(db) {
      await db.schema.dropTableIfExists('messages');
      await db.schema.dropTableIfExists('conversation_participants');
      await db.schema.dropTableIfExists('conversation_tags');
      await db.schema.dropTableIfExists('conversations');
      await db.schema.dropTableIfExists('storage');
    },
  },
];

export const migrationSource = {
  async getMigrations(): Promise<Migration[]> {
    return migrations;
  },
  getMigrationName(migration: Migration): string {
    return migration.name;
  },
  async getMigration(
    migration: Migration,
  ): Promise<{ up(knex: Knex): Promise<void>; down(knex: Knex): Promise<void> }> {
    return { up: migration.up, down: migration.down };
  },
};

export async function runMigrations(db: Knex, options: { auto?: boolean } = {}): Promise<void> {
  const auto = options.auto ?? true;
  const latestName = migrations[migrations.length - 1]?.name ?? 'none';
  const current = await db.migrate.currentVersion({ migrationSource });

  if (!auto) {
    if (current !== latestName) {
      throw new Error(
        `Database schema is not current (current: ${current}, latest: ${latestName}). ` +
          'Run `legion db migrate`.',
      );
    }
    return;
  }

  const [batch, applied] = await db.migrate.latest({ migrationSource });
  if (applied.length > 0) {
    console.log(
      `[legion] applied ${applied.length} migration(s) in batch ${batch}: ${applied.join(', ')}`,
    );
  }

  const after = await db.migrate.currentVersion({ migrationSource });
  if (after !== latestName) {
    throw new Error(
      `Database schema is ahead of this build (current: ${after}, latest: ${latestName}).`,
    );
  }
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `npx vitest run packages/core/src/storage/sql/Database.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/storage/sql/Database.ts \
  packages/core/src/storage/sql/Migrations.ts \
  packages/core/src/storage/sql/Database.test.ts
git commit -m "feat(storage): add SQLite database factory and migrations"
```

---

### Task 3: `SqlStorage` and the Storage contract suite

**Files:**

- Create: `packages/core/src/storage/sql/SqlStorage.ts`
- Create: `packages/core/src/storage/storage-contract.ts`
- Create: `packages/core/src/storage/Storage.contract.test.ts`
- Test: `packages/core/src/storage/sql/SqlStorage.test.ts`

**Interfaces:**

- Consumes: `createDatabase`, `runMigrations`.
- Produces: `SqlStorage implements Storage`, constructor `(db: Knex, prefix?: string)`; `runStorageContract(name: string, makeStorage: () => Promise<StorageHandle>)` with `StorageHandle { storage: Storage; close(): Promise<void> }`.

- [ ] **Step 1: Write the Storage contract helper**

Create `packages/core/src/storage/storage-contract.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from './Storage.js';

export interface StorageHandle {
  storage: Storage;
  close(): Promise<void>;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function runStorageContract(name: string, makeStorage: () => Promise<StorageHandle>): void {
  describe(`Storage contract: ${name}`, () => {
    let handle: StorageHandle;

    beforeEach(async () => {
      handle = await makeStorage();
    });

    afterEach(async () => {
      await handle.close();
    });

    it('reads absent keys as null and writes, reads, deletes values', async () => {
      const { storage } = handle;
      expect(await storage.read('a.txt')).toBeNull();
      await storage.write('nested/a.txt', 'hello');
      expect(await storage.read('nested/a.txt')).toBe('hello');
      expect(await storage.exists('nested/a.txt')).toBe(true);
      await storage.delete('nested/a.txt');
      expect(await storage.exists('nested/a.txt')).toBe(false);
      await storage.delete('nested/a.txt');
    });

    it('lists immediate children non-recursively', async () => {
      const { storage } = handle;
      await storage.write('d/a.json', '1');
      await storage.write('d/b.json', '2');
      await storage.write('d/sub/c.json', '3');
      expect((await storage.list('d')).sort()).toEqual(['a.json', 'b.json', 'sub']);
      expect((await storage.list('d/')).sort()).toEqual(['a.json', 'b.json', 'sub']);
    });

    it('lists root children and returns an empty list for a missing prefix', async () => {
      const { storage } = handle;
      await storage.write('a.txt', '1');
      await storage.write('d/b.txt', '2');
      expect((await storage.list('')).sort()).toEqual(['a.txt', 'd']);
      expect(await storage.list('missing')).toEqual([]);
    });

    it('round-trips JSON with pretty printing', async () => {
      const { storage } = handle;
      await storage.writeJson('obj.json', { x: 1 });
      expect(await storage.read('obj.json')).toBe('{\n  "x": 1\n}');
      expect(await storage.readJson<{ x: number }>('obj.json')).toEqual({ x: 1 });
    });

    it('scopes keys under a prefix', async () => {
      const { storage } = handle;
      const scoped = storage.scope('services/svc-1');
      await scoped.write('state.json', 'x');
      expect(await storage.read('services/svc-1/state.json')).toBe('x');
    });

    it('serializes operations on the same key', async () => {
      const { storage } = handle;
      const order: string[] = [];
      const first = storage.withLock('k', async () => {
        order.push('a:start');
        await delay(10);
        order.push('a:end');
      });
      await delay(1);
      const second = storage.withLock('k', async () => {
        order.push('b:start');
        await delay(10);
        order.push('b:end');
      });
      await Promise.all([first, second]);
      expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    });

    it('shares a lock across scope aliases', async () => {
      const { storage } = handle;
      const scoped = storage.scope('shared');
      const order: string[] = [];
      const first = storage.withLock('shared/k', async () => {
        order.push('a:start');
        await delay(10);
        order.push('a:end');
      });
      await delay(1);
      const second = scoped.withLock('k', async () => {
        order.push('b:start');
        await delay(10);
        order.push('b:end');
      });
      await Promise.all([first, second]);
      expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    });

    it('releases a lock when an operation throws', async () => {
      const { storage } = handle;
      await expect(
        storage.withLock('k', async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      await storage.withLock('k', async () => undefined);
    });
  });
}
```

- [ ] **Step 2: Write the contract runner**

Create `packages/core/src/storage/Storage.contract.test.ts`:

```ts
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
```

- [ ] **Step 3: Run the contract test to verify it fails**

Run: `npx vitest run packages/core/src/storage/Storage.contract.test.ts`
Expected: FAIL with "Cannot find module './sql/SqlStorage.js'".

- [ ] **Step 4: Implement `SqlStorage.ts`**

```ts
import type { Knex } from 'knex';
import type { Storage } from '../Storage.js';
import { withKeyedLock } from '../keyed-lock.js';

const locksByDatabase = new WeakMap<object, Map<string, Promise<void>>>();

function joinKey(prefix: string, key: string): string {
  if (!prefix) return key;
  return `${prefix.replace(/\/$/, '')}/${key}`;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

export class SqlStorage implements Storage {
  constructor(
    private db: Knex,
    private prefix = '',
  ) {
    if (!locksByDatabase.has(db)) locksByDatabase.set(db, new Map());
  }

  private full(key: string): string {
    return joinKey(this.prefix, key);
  }

  async read(key: string): Promise<string | null> {
    const row = (await this.db('storage')
      .where({ key: this.full(key) })
      .first('value')) as { value: string } | undefined;
    return row ? row.value : null;
  }

  async write(key: string, value: string): Promise<void> {
    const updatedAt = new Date().toISOString();
    await this.db('storage')
      .insert({ key: this.full(key), value, updated_at: updatedAt })
      .onConflict('key')
      .merge({ value, updated_at: updatedAt });
  }

  async delete(key: string): Promise<void> {
    await this.db('storage')
      .where({ key: this.full(key) })
      .del();
  }

  async exists(key: string): Promise<boolean> {
    const row = await this.db('storage')
      .where({ key: this.full(key) })
      .first('key');
    return Boolean(row);
  }

  async list(prefix: string): Promise<string[]> {
    const base = this.full(prefix).replace(/\/+$/, '');
    const pattern = base ? `${escapeLike(base)}/%` : '%';
    const rows = (await this.db('storage')
      .select('key')
      .whereRaw("?? LIKE ? ESCAPE '\\'", ['key', pattern])) as Array<{ key: string }>;

    const children = new Set<string>();
    for (const row of rows) {
      const rest = base ? row.key.slice(base.length + 1) : row.key;
      const first = rest.split('/')[0];
      if (first) children.add(first);
    }
    return [...children];
  }

  async readJson<T>(key: string): Promise<T | null> {
    const raw = await this.read(key);
    return raw === null ? null : (JSON.parse(raw) as T);
  }

  async writeJson(key: string, value: unknown): Promise<void> {
    await this.write(key, JSON.stringify(value, null, 2));
  }

  async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const locks = locksByDatabase.get(this.db)!;
    return withKeyedLock(locks, this.full(key), operation);
  }

  scope(prefix: string): Storage {
    return new SqlStorage(this.db, joinKey(this.prefix, prefix));
  }
}
```

- [ ] **Step 5: Add a LIKE-escaping test**

Create `packages/core/src/storage/sql/SqlStorage.test.ts`:

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase } from './Database.js';
import { runMigrations } from './Migrations.js';
import { SqlStorage } from './SqlStorage.js';

describe('SqlStorage', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-storage-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('escapes LIKE wildcards in prefixes', async () => {
    const { db } = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    await runMigrations(db);
    const storage = new SqlStorage(db);
    await storage.write('a%b/one.json', '1');
    await storage.write('axb/one.json', '2');
    expect(await storage.list('a%b')).toEqual(['one.json']);
    await db.destroy();
  });
});
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run packages/core/src/storage/Storage.contract.test.ts packages/core/src/storage/sql/SqlStorage.test.ts`
Expected: PASS for FileStorage, MemoryStorage, and SQLite.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/storage/sql/SqlStorage.ts \
  packages/core/src/storage/storage-contract.ts \
  packages/core/src/storage/Storage.contract.test.ts \
  packages/core/src/storage/sql/SqlStorage.test.ts
git commit -m "feat(storage): add SQL KV storage and contract tests"
```

---

### Task 4: `SqlConversationStore` mapping, `create`, `load`, `exists`

**Files:**

- Create: `packages/core/src/conversation/SqlConversationStore.ts`
- Test: `packages/core/src/conversation/SqlConversationStore.test.ts`

**Interfaces:**

- Consumes: `createDatabase`, `runMigrations`, `createConversationId`, `nowIso`, `getConversationEventMetadata`, `ConversationNotFoundError`.
- Produces: `SqlConversationStore implements ConversationStore`, constructor `(db: Knex, eventBus?: EventBus)`, plus `importConversation(data, executor?)` in Task 9.

- [ ] **Step 1: Write the failing round-trip test**

Create `packages/core/src/conversation/SqlConversationStore.test.ts`:

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { createDatabase } from '../storage/sql/Database.js';
import { runMigrations } from '../storage/sql/Migrations.js';
import { SqlConversationStore } from './SqlConversationStore.js';

describe('SqlConversationStore', () => {
  let dir: string;
  let db: Knex;
  let store: SqlConversationStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-conv-'));
    const handle = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    db = handle.db;
    await runMigrations(db);
    store = new SqlConversationStore(db);
  });

  afterEach(async () => {
    await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  it('creates, persists, and reloads a conversation', async () => {
    const parent = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });

    const created = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: 'm2',
      parentConversationId: parent.id,
      parentToolCallId: 'tc-1',
      title: 'Shared',
      titles: { viewer: 'Mine' },
      status: 'archived',
      tags: ['one', 'two'],
      origin: { kind: 'tool', participantId: 'agent' },
      middlewareState: { agent: { instance: { enabled: true } } },
      messages: {
        m2: {
          id: 'm2',
          parentId: 'm1',
          conversationId: 'conv-placeholder',
          senderId: 'agent',
          recipientId: 'operator',
          replyTo: 'm1',
          role: 'assistant',
          content: 'answer',
          reasoning: 'thinking',
          type: 'message',
          status: 'active',
          timestamp: '2026-01-01T00:00:02.000Z',
          internal: false,
          editOf: 'm0',
          supersededBy: 'm3',
          compacts: ['c1'],
          prunedAt: '2026-01-02T00:00:00.000Z',
          prunedBy: 'agent',
          toolCalls: [{ id: 'tc', name: 'tool', arguments: { x: 1 } }],
          toolResults: [
            { id: 'tc', name: 'tool', result: { status: 'success', data: { ok: true } } },
          ],
          usage: {
            input: 1,
            output: 2,
            reasoning: 3,
            cache: { read: 4, write: 5 },
            cost: 0.5,
            modelId: 'model',
            providerId: 'provider',
          },
        },
        m1: {
          id: 'm1',
          parentId: null,
          conversationId: 'conv-placeholder',
          senderId: 'operator',
          recipientId: 'agent',
          role: 'user',
          content: 'hi',
          status: 'active',
          timestamp: '2026-01-01T00:00:01.000Z',
        },
      },
    });

    expect(created.id).toMatch(/^conv-/);
    expect(await store.exists(created.id)).toBe(true);
    const loaded = await store.load(created.id);
    expect(loaded).toEqual(created);
    expect(Object.keys(loaded!.messages)).toEqual(['m2', 'm1']);
  });

  it('returns null loading a missing conversation', async () => {
    expect(await store.load('conv-missing')).toBeNull();
  });

  it('omits absent optional fields on load', async () => {
    const created = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    const loaded = await store.load(created.id);
    expect(loaded).toEqual(created);
    expect('title' in loaded!).toBe(false);
    expect('tags' in loaded!).toBe(false);
    expect('origin' in loaded!).toBe(false);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/conversation/SqlConversationStore.test.ts`
Expected: FAIL with "Cannot find module './SqlConversationStore.js'".

- [ ] **Step 3: Implement the store skeleton and mapping helpers**

Create `packages/core/src/conversation/SqlConversationStore.ts`:

```ts
import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import type {
  ConversationData,
  ConversationEventMetadata,
  ConversationOrigin,
  ConversationStatus,
  JSONValue,
  MessageData,
  MessageRole,
  MessageStatus,
  MessageType,
  ToolCallData,
  ToolCallResult,
} from '@legion-collective/types';
import { ConversationNotFoundError } from '../errors/LegionError.js';
import type { EventBus } from '../events/EventBus.js';
import { withKeyedLock } from '../storage/keyed-lock.js';
import { createConversationId, nowIso } from '../util/ids.js';
import { getConversationEventMetadata } from './conversation-metadata.js';
import type {
  ConversationMutationGuard,
  ConversationMutationResult,
  ConversationStore,
} from './ConversationStore.js';

const conversationLocks = new WeakMap<object, Map<string, Promise<void>>>();

export class SqlConversationStore implements ConversationStore {
  private readonly locks: Map<string, Promise<void>>;

  constructor(
    private db: Knex,
    private eventBus?: EventBus,
  ) {
    let locks = conversationLocks.get(db);
    if (!locks) {
      locks = new Map();
      conversationLocks.set(db, locks);
    }
    this.locks = locks;
  }

  private key(conversationId: string): string {
    return `conversations/${conversationId}`;
  }

  async create(
    data: Omit<ConversationData, 'id' | 'createdAt' | 'updatedAt'>,
    guard?: ConversationMutationGuard,
  ): Promise<ConversationData> {
    if (guard?.signal?.aborted) throw new Error('Conversation creation aborted before persistence');
    const parentConversationId = data.parentConversationId;
    const now = nowIso();
    const id = createConversationId();
    const messages: Record<string, MessageData> = {};
    for (const [messageId, message] of Object.entries(data.messages ?? {})) {
      messages[messageId] = { ...message, conversationId: id };
    }
    const conversation: ConversationData = {
      ...data,
      messages,
      id,
      createdAt: now,
      updatedAt: now,
    };

    const persist = async (): Promise<ConversationData> => {
      if (guard?.signal?.aborted) {
        throw new Error('Conversation creation aborted before persistence');
      }
      await this.db.transaction(async (trx) => {
        if (parentConversationId) {
          const parent = await trx('conversations').where({ id: parentConversationId }).first('id');
          if (!parent) throw new ConversationNotFoundError(parentConversationId);
        }
        await insertConversation(trx, conversation);
      });
      return conversation;
    };

    const persisted = parentConversationId
      ? await withKeyedLock(this.locks, this.key(parentConversationId), persist)
      : await persist();
    this.eventBus?.emit('conversation:created', {
      conversation: getConversationEventMetadata(persisted),
    });
    return structuredClone(persisted);
  }

  async load(conversationId: string): Promise<ConversationData | null> {
    return this.loadWith(this.db, conversationId);
  }

  async exists(conversationId: string): Promise<boolean> {
    const row = await this.db('conversations').where({ id: conversationId }).first('id');
    return Boolean(row);
  }

  private async loadWith(
    executor: Knex | Knex.Transaction,
    conversationId: string,
  ): Promise<ConversationData | null> {
    const row = (await executor('conversations').where({ id: conversationId }).first()) as
      ConversationRow | undefined;
    if (!row) return null;
    const messageRows = (await executor('messages')
      .where({ conversation_id: conversationId })
      .orderBy('seq', 'asc')) as MessageRow[];
    const messages: Record<string, MessageData> = {};
    for (const messageRow of messageRows) {
      messages[messageRow.id] = rowToMessage(messageRow);
    }
    return rowToConversation(row, messages);
  }
}

interface ConversationRow {
  id: string;
  schema_version: string;
  created_at: string;
  updated_at: string;
  updated_at_ms: number | string;
  title: string | null;
  status: string | null;
  status_effective: string;
  active_branch_head: string;
  parent_conversation_id: string | null;
  parent_tool_call_id: string | null;
  origin_json: string | null;
  titles_json: string | null;
  tags_json: string | null;
  middleware_state_json: string | null;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  seq: number | string;
  parent_id: string | null;
  sender_id: string;
  recipient_id: string;
  reply_to: string | null;
  role: string;
  content: string;
  reasoning: string | null;
  type: string | null;
  status: string;
  timestamp: string;
  timestamp_ms: number | string;
  internal: number | boolean | null;
  edit_of: string | null;
  superseded_by: string | null;
  pruned_at: string | null;
  pruned_by: string | null;
  compacts_json: string | null;
  tool_calls_json: string | null;
  tool_results_json: string | null;
  usage_input: number | string | null;
  usage_output: number | string | null;
  usage_reasoning: number | string | null;
  usage_cache_read: number | string | null;
  usage_cache_write: number | string | null;
  usage_cost: number | string | null;
  usage_model_id: string | null;
  usage_provider_id: string | null;
}

function toEpochMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function parseJson<T>(value: string | null): T | undefined {
  return value === null ? undefined : (JSON.parse(value) as T);
}

function conversationRow(data: ConversationData): Record<string, unknown> {
  return {
    id: data.id,
    schema_version: data.schemaVersion,
    created_at: data.createdAt,
    updated_at: data.updatedAt,
    updated_at_ms: toEpochMs(data.updatedAt),
    title: data.title ?? null,
    status: data.status ?? null,
    status_effective: data.status ?? 'active',
    active_branch_head: data.activeBranchHead,
    parent_conversation_id: data.parentConversationId ?? null,
    parent_tool_call_id: data.parentToolCallId ?? null,
    origin_json: data.origin === undefined ? null : JSON.stringify(data.origin),
    titles_json: data.titles === undefined ? null : JSON.stringify(data.titles),
    tags_json: data.tags === undefined ? null : JSON.stringify(data.tags),
    middleware_state_json:
      data.middlewareState === undefined ? null : JSON.stringify(data.middlewareState),
  };
}

function rowToConversation(
  row: ConversationRow,
  messages: Record<string, MessageData>,
): ConversationData {
  const conversation: ConversationData = {
    id: row.id,
    schemaVersion: row.schema_version as ConversationData['schemaVersion'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    activeBranchHead: row.active_branch_head,
    messages,
  };
  if (row.title !== null) conversation.title = row.title;
  const titles = parseJson<Record<string, string>>(row.titles_json);
  if (titles !== undefined) conversation.titles = titles;
  if (row.status !== null) conversation.status = row.status as ConversationStatus;
  const tags = parseJson<string[]>(row.tags_json);
  if (tags !== undefined) conversation.tags = tags;
  const origin = parseJson<ConversationOrigin>(row.origin_json);
  if (origin !== undefined) conversation.origin = origin;
  const middlewareState = parseJson<Record<string, Record<string, JSONValue>>>(
    row.middleware_state_json,
  );
  if (middlewareState !== undefined) conversation.middlewareState = middlewareState;
  if (row.parent_conversation_id !== null) {
    conversation.parentConversationId = row.parent_conversation_id;
  }
  if (row.parent_tool_call_id !== null) conversation.parentToolCallId = row.parent_tool_call_id;
  return conversation;
}

function messageFields(message: MessageData): Record<string, unknown> {
  return {
    id: message.id,
    conversation_id: message.conversationId,
    parent_id: message.parentId,
    sender_id: message.senderId,
    recipient_id: message.recipientId,
    reply_to: message.replyTo ?? null,
    role: message.role,
    content: message.content,
    reasoning: message.reasoning ?? null,
    type: message.type ?? null,
    status: message.status,
    timestamp: message.timestamp,
    timestamp_ms: toEpochMs(message.timestamp),
    internal: message.internal === undefined ? null : message.internal ? 1 : 0,
    edit_of: message.editOf ?? null,
    superseded_by: message.supersededBy ?? null,
    pruned_at: message.prunedAt ?? null,
    pruned_by: message.prunedBy ?? null,
    compacts_json: message.compacts === undefined ? null : JSON.stringify(message.compacts),
    tool_calls_json: message.toolCalls === undefined ? null : JSON.stringify(message.toolCalls),
    tool_results_json:
      message.toolResults === undefined ? null : JSON.stringify(message.toolResults),
    usage_input: message.usage?.input ?? null,
    usage_output: message.usage?.output ?? null,
    usage_reasoning: message.usage?.reasoning ?? null,
    usage_cache_read: message.usage?.cache.read ?? null,
    usage_cache_write: message.usage?.cache.write ?? null,
    usage_cost: message.usage?.cost ?? null,
    usage_model_id: message.usage?.modelId ?? null,
    usage_provider_id: message.usage?.providerId ?? null,
  };
}

function messageToRow(message: MessageData, seq: number): Record<string, unknown> {
  return { ...messageFields(message), seq };
}

function rowToMessage(row: MessageRow): MessageData {
  const message: MessageData = {
    id: row.id,
    parentId: row.parent_id ?? null,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    role: row.role as MessageRole,
    content: row.content,
    status: row.status as MessageStatus,
    timestamp: row.timestamp,
  };
  if (row.reply_to !== null) message.replyTo = row.reply_to;
  if (row.reasoning !== null) message.reasoning = row.reasoning;
  if (row.type !== null) message.type = row.type as MessageType;
  if (row.internal !== null) message.internal = Boolean(row.internal);
  if (row.edit_of !== null) message.editOf = row.edit_of;
  if (row.superseded_by !== null) message.supersededBy = row.superseded_by;
  if (row.pruned_at !== null) message.prunedAt = row.pruned_at;
  if (row.pruned_by !== null) message.prunedBy = row.pruned_by;
  const compacts = parseJson<string[]>(row.compacts_json);
  if (compacts !== undefined) message.compacts = compacts;
  const toolCalls = parseJson<ToolCallData[]>(row.tool_calls_json);
  if (toolCalls !== undefined) message.toolCalls = toolCalls;
  const toolResults = parseJson<ToolCallResult[]>(row.tool_results_json);
  if (toolResults !== undefined) message.toolResults = toolResults;
  if (row.usage_model_id !== null) {
    message.usage = {
      input: Number(row.usage_input ?? 0),
      output: Number(row.usage_output ?? 0),
      reasoning: Number(row.usage_reasoning ?? 0),
      cache: {
        read: Number(row.usage_cache_read ?? 0),
        write: Number(row.usage_cache_write ?? 0),
      },
      cost: Number(row.usage_cost ?? 0),
      modelId: row.usage_model_id,
      providerId: row.usage_provider_id ?? '',
    };
  }
  return message;
}

async function insertConversation(
  executor: Knex | Knex.Transaction,
  data: ConversationData,
): Promise<void> {
  await executor('conversations').insert(conversationRow(data));
  const messages = Object.values(data.messages);
  if (messages.length > 0) {
    await executor('messages').insert(
      messages.map((message, index) => messageToRow(message, index + 1)),
    );
  }
  await writeTags(executor, data.id, data.tags);
  await writeParticipants(executor, data.id, computeParticipants(messages));
}

async function writeTags(
  executor: Knex | Knex.Transaction,
  conversationId: string,
  tags: string[] | undefined,
): Promise<void> {
  await executor('conversation_tags').where({ conversation_id: conversationId }).del();
  const uniqueTags = tags ? [...new Set(tags)] : [];
  if (uniqueTags.length > 0) {
    await executor('conversation_tags').insert(
      uniqueTags.map((tag) => ({ conversation_id: conversationId, tag })),
    );
  }
}

async function writeParticipants(
  executor: Knex | Knex.Transaction,
  conversationId: string,
  participants: string[],
): Promise<void> {
  await executor('conversation_participants').where({ conversation_id: conversationId }).del();
  if (participants.length > 0) {
    await executor('conversation_participants').insert(
      participants.map((participantId, index) => ({
        conversation_id: conversationId,
        participant_id: participantId,
        first_seq: index + 1,
      })),
    );
  }
}

function computeParticipants(messages: MessageData[]): string[] {
  const participants = new Set<string>();
  for (const message of messages) {
    participants.add(message.senderId);
    participants.add(message.recipientId);
  }
  return [...participants];
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run packages/core/src/conversation/SqlConversationStore.test.ts`
Expected: PASS.

- [ ] **Step 5: Export the store from the core index**

Add to `packages/core/src/index.ts`, after the `FileConversationStore` export:

```ts
export * from './conversation/SqlConversationStore.js';
```

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/conversation/SqlConversationStore.ts \
  packages/core/src/conversation/SqlConversationStore.test.ts \
  packages/core/src/index.ts
git commit -m "feat(conversation): add SQL conversation mapping and load/create"
```

---

### Task 5: `mutate`, `appendMessage`, `updateMessage`, `updateHead`

**Files:**

- Modify: `packages/core/src/conversation/SqlConversationStore.ts`
- Test: `packages/core/src/conversation/SqlConversationStore.test.ts`

**Interfaces:**

- Consumes: `isDeepStrictEqual`, `getConversationEventMetadata`, `withKeyedLock`, `nowIso`, `messageFields`, `messageToRow`, `writeTags`, `writeParticipants`.
- Produces: `mutate(conversationId, callback, guard?): Promise<ConversationMutationResult>` and the delegating mutation methods.

- [ ] **Step 1: Write the failing mutation tests**

Append to `packages/core/src/conversation/SqlConversationStore.test.ts`:

```ts
import { EventBus } from '../events/EventBus.js';

describe('SqlConversationStore mutations', () => {
  let dir: string;
  let db: Knex;
  let store: SqlConversationStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-conv-mutate-'));
    const handle = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    db = handle.db;
    await runMigrations(db);
    store = new SqlConversationStore(db);
  });

  afterEach(async () => {
    await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  async function createEmpty(): Promise<string> {
    const created = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    return created.id;
  }

  function message(id: string, conversationId: string, content = id) {
    return {
      id,
      parentId: null,
      conversationId,
      senderId: 'operator',
      recipientId: 'agent',
      role: 'user' as const,
      content,
      status: 'active' as const,
      timestamp: '2026-01-01T00:00:00.000Z',
    };
  }

  it('appends, updates, and moves the head', async () => {
    const id = await createEmpty();
    await store.appendMessage(id, message('m1', id, 'hello'));
    await store.updateHead(id, 'm1');
    await store.updateMessage(id, 'm1', { content: 'edited' });

    const loaded = await store.load(id);
    expect(loaded?.messages['m1'].content).toBe('edited');
    expect(loaded?.activeBranchHead).toBe('m1');
    expect(Object.keys(loaded!.messages)).toEqual(['m1']);
  });

  it('rejects a stale active branch guard before writing', async () => {
    const id = await createEmpty();
    await expect(
      store.mutate(id, (conversation) => conversation, { expectedActiveBranchHead: 'wrong' }),
    ).rejects.toThrow('Conversation active branch head changed');
  });

  it('checks mutation abort after the callback and before persistence', async () => {
    const id = await createEmpty();
    const controller = new AbortController();
    await expect(
      store.mutate(
        id,
        (conversation) => {
          controller.abort();
          return { ...conversation, title: 'changed' };
        },
        { signal: controller.signal },
      ),
    ).rejects.toThrow('aborted before persistence');
    expect((await store.load(id))?.title).toBeUndefined();
  });

  it('rejects id and origin mutations', async () => {
    const id = await createEmpty();
    await expect(
      store.mutate(id, (conversation) => ({ ...conversation, id: 'other' })),
    ).rejects.toThrow('Conversation id is immutable');
    expect(await store.exists('other')).toBe(false);

    await store.mutate(id, (conversation) => ({
      ...conversation,
      origin: { kind: 'tool', participantId: 'agent' },
    }));
    await expect(
      store.mutate(id, (conversation) => ({
        ...conversation,
        origin: { kind: 'participant', participantId: 'operator' },
      })),
    ).rejects.toThrow('Conversation origin is immutable');
  });

  it('returns changed:false for a no-op', async () => {
    const id = await createEmpty();
    const before = await store.load(id);
    const result = await store.mutate(id, (conversation) => ({ ...conversation }));
    expect(result.changed).toBe(false);
    expect((await store.load(id))?.updatedAt).toBe(before!.updatedAt);
  });

  it('emits created and updated events', async () => {
    const bus = new EventBus();
    const eventStore = new SqlConversationStore(db, bus);
    const events: string[] = [];
    bus.on('conversation:created', () => events.push('created'));
    bus.on('conversation:updated', () => events.push('updated'));

    const created = await eventStore.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    expect(events).toEqual(['created']);

    await eventStore.mutate(created.id, (conversation) => ({
      ...conversation,
      title: 'named',
    }));
    expect(events).toEqual(['created', 'updated']);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run packages/core/src/conversation/SqlConversationStore.test.ts`
Expected: FAIL with "store.appendMessage is not a function".

- [ ] **Step 3: Implement `mutate` and delegating methods**

Add these methods to the `SqlConversationStore` class, after `exists` and before `loadWith`:

```ts
  async mutate(
    conversationId: string,
    callback: (conversation: ConversationData) => ConversationData | Promise<ConversationData>,
    guard?: ConversationMutationGuard,
  ): Promise<ConversationMutationResult> {
    return withKeyedLock(this.locks, this.key(conversationId), async () => {
      return this.db.transaction(async (trx) => {
        const current = await this.loadWith(trx, conversationId);
        if (!current) throw new ConversationNotFoundError(conversationId);
        if (
          guard?.expectedActiveBranchHead !== undefined &&
          current.activeBranchHead !== guard.expectedActiveBranchHead
        ) {
          throw new Error(
            `Conversation active branch head changed: expected ${guard.expectedActiveBranchHead}, got ${current.activeBranchHead}`,
          );
        }

        const before = structuredClone(current);
        const candidate = await callback(structuredClone(current));
        if (candidate.id !== current.id) {
          throw new Error('Conversation id is immutable');
        }
        if (!isDeepStrictEqual(candidate.origin, current.origin)) {
          throw new Error('Conversation origin is immutable');
        }
        if (isDeepStrictEqual(candidate, current)) {
          return { before, after: structuredClone(current), changed: false };
        }

        const beforeMetadata = getConversationEventMetadata(current);
        if (guard?.signal?.aborted) {
          throw new Error('Conversation mutation aborted before persistence');
        }
        const persisted = { ...candidate, updatedAt: nowIso() };
        await this.persistDiff(trx, current, persisted);
        const afterMetadata = getConversationEventMetadata(persisted);
        if (!isDeepStrictEqual(beforeMetadata, afterMetadata)) {
          this.eventBus?.emit('conversation:updated', {
            conversationId,
            before: beforeMetadata,
            after: afterMetadata,
          });
        }
        return { before, after: structuredClone(persisted), changed: true };
      });
    });
  }

  async appendMessage(conversationId: string, message: MessageData): Promise<void> {
    await this.mutate(conversationId, (conversation) => ({
      ...conversation,
      messages: { ...conversation.messages, [message.id]: message },
    }));
  }

  async updateMessage(
    conversationId: string,
    messageId: string,
    patch: Partial<MessageData>,
  ): Promise<void> {
    await this.mutate(conversationId, (conversation) => {
      const existing = conversation.messages[messageId];
      if (!existing) throw new ConversationNotFoundError(`${conversationId}#${messageId}`);
      return {
        ...conversation,
        messages: { ...conversation.messages, [messageId]: { ...existing, ...patch } },
      };
    });
  }

  async updateHead(conversationId: string, newHeadId: string): Promise<void> {
    await this.mutate(conversationId, (conversation) => ({
      ...conversation,
      activeBranchHead: newHeadId,
    }));
  }

  private async persistDiff(
    trx: Knex.Transaction,
    current: ConversationData,
    persisted: ConversationData,
  ): Promise<void> {
    await trx('conversations').where({ id: persisted.id }).update(conversationRow(persisted));
    await writeTags(trx, persisted.id, persisted.tags);

    const currentIds = new Set(Object.keys(current.messages));
    const nextIds = new Set(Object.keys(persisted.messages));
    for (const id of currentIds) {
      if (!nextIds.has(id)) {
        await trx('messages').where({ conversation_id: persisted.id, id }).del();
      }
    }

    const maxRow = (await trx('messages')
      .where({ conversation_id: persisted.id })
      .max('seq as max')
      .first()) as { max: number | string | null } | undefined;
    let nextSeq = Number(maxRow?.max ?? 0);

    for (const [id, message] of Object.entries(persisted.messages)) {
      if (currentIds.has(id)) {
        if (!isDeepStrictEqual(message, current.messages[id])) {
          await trx('messages')
            .where({ conversation_id: persisted.id, id })
            .update(messageFields(message));
        }
      } else {
        nextSeq += 1;
        await trx('messages').insert(messageToRow(message, nextSeq));
      }
    }

    const participantRows = (await trx('messages')
      .select('sender_id', 'recipient_id')
      .where({ conversation_id: persisted.id })
      .orderBy('seq', 'asc')) as Array<{ sender_id: string; recipient_id: string }>;
    await writeParticipants(trx, persisted.id, participantsFromRows(participantRows));
  }
```

Add this helper below `computeParticipants`:

```ts
function participantsFromRows(rows: Array<{ sender_id: string; recipient_id: string }>): string[] {
  const participants = new Set<string>();
  for (const row of rows) {
    participants.add(row.sender_id);
    participants.add(row.recipient_id);
  }
  return [...participants];
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run packages/core/src/conversation/SqlConversationStore.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/conversation/SqlConversationStore.ts \
  packages/core/src/conversation/SqlConversationStore.test.ts
git commit -m "feat(conversation): implement SQL mutate and message operations"
```

---

### Task 6: `list`, `listByParent`, parity, and `UsageQuery`

**Files:**

- Modify: `packages/core/src/conversation/SqlConversationStore.ts`
- Test: `packages/core/src/conversation/SqlConversationStore.test.ts`

**Interfaces:**

- Consumes: `parseConversationTimestampMs`, `resolveConversationTitle`, `ConversationMeta`, `ConversationFilter`, `ConversationEventMetadata`.
- Produces: `list(filter?)` and `listByParent(parentId)` matching `FileConversationStore`.

- [ ] **Step 1: Write the failing list tests**

Append to `packages/core/src/conversation/SqlConversationStore.test.ts`:

```ts
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { FileConversationStore } from './FileConversationStore.js';
import { UsageQuery } from '../usage/UsageQuery.js';

describe('SqlConversationStore listing', () => {
  let dir: string;
  let db: Knex;
  let store: SqlConversationStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-sql-conv-list-'));
    const handle = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, 'test.sqlite3') } } },
      dir,
    );
    db = handle.db;
    await runMigrations(db);
    store = new SqlConversationStore(db);
  });

  afterEach(async () => {
    await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  function message(
    id: string,
    conversationId: string,
    senderId = 'agent',
    recipientId = 'operator',
  ) {
    return {
      id,
      parentId: null,
      conversationId,
      senderId,
      recipientId,
      role: 'user' as const,
      content: id,
      status: 'active' as const,
      timestamp: '2026-01-01T00:00:00.000Z',
    };
  }

  it('lists active conversations by default and supports status, tags, and participants', async () => {
    const active = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      tags: ['one', 'two'],
    });
    const archived = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      status: 'archived',
      tags: ['one'],
    });
    const withParticipant = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    await store.appendMessage(withParticipant.id, message('m1', withParticipant.id, 'agent-1'));

    expect((await store.list()).map((meta) => meta.id)).toEqual([active.id]);
    expect((await store.list({ status: 'archived' })).map((meta) => meta.id)).toEqual([
      archived.id,
    ]);
    expect((await store.list({ status: 'all' })).map((meta) => meta.id).sort()).toEqual(
      [active.id, archived.id, withParticipant.id].sort(),
    );
    expect((await store.list({ tags: ['one', 'two'] })).map((meta) => meta.id)).toEqual([
      active.id,
    ]);
    expect((await store.list({ participantId: 'agent-1' })).map((meta) => meta.id)).toEqual([
      withParticipant.id,
    ]);
  });

  it('filters by since, includes sub-threads on request, and resolves titles', async () => {
    const parent = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      title: 'Shared',
      titles: { viewer: 'Mine' },
    });
    const child = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      parentConversationId: parent.id,
    });

    expect((await store.list()).map((meta) => meta.id)).toEqual([parent.id]);
    expect(
      (await store.list({ status: 'all', includeSubThreads: true })).map((meta) => meta.id).sort(),
    ).toEqual([parent.id, child.id].sort());

    expect((await store.list({ since: parent.updatedAt })).map((meta) => meta.id)).toEqual([
      parent.id,
    ]);
    expect(await store.list({ since: 'not-a-date' })).toEqual([]);

    const metas = await store.list({ viewerParticipantId: 'viewer' });
    expect(metas[0]).toMatchObject({
      title: 'Mine',
      resolvedTitle: 'Mine',
      sharedTitle: 'Shared',
      messageCount: 0,
    });
  });

  it('returns listByParent children', async () => {
    const parent = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    const child = await store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
      parentConversationId: parent.id,
    });
    expect((await store.listByParent(parent.id)).map((conversation) => conversation.id)).toEqual([
      child.id,
    ]);
  });

  it('matches FileConversationStore list output for the same documents', async () => {
    const documents = [
      {
        id: 'conv-a',
        schemaVersion: '2.0' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
        title: 'A',
        tags: ['one', 'two'],
        activeBranchHead: 'm1',
        messages: {
          m1: message('m1', 'conv-a', 'agent', 'operator'),
        },
      },
      {
        id: 'conv-b',
        schemaVersion: '2.0' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        status: 'archived' as const,
        tags: ['one'],
        activeBranchHead: '',
        messages: {},
      },
      {
        id: 'conv-c',
        schemaVersion: '2.0' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        parentConversationId: 'conv-a',
        activeBranchHead: '',
        messages: {},
      },
    ];

    const memory = new MemoryStorage();
    const fileStore = new FileConversationStore(memory);
    for (const document of documents) {
      await memory.writeJson(`conversations/${document.id}.json`, document);
      await store.importConversation(document);
    }

    const filters = [
      {},
      { status: 'all' as const },
      { status: 'all' as const, includeSubThreads: true },
      { tags: ['one'] },
      { tags: ['one', 'two'] },
      { participantId: 'agent' },
    ];
    for (const filter of filters) {
      const fileMetas = (await fileStore.list(filter)).sort((a, b) => a.id.localeCompare(b.id));
      const sqlMetas = (await store.list(filter)).sort((a, b) => a.id.localeCompare(b.id));
      expect(sqlMetas).toEqual(fileMetas);
    }
  });

  it('matches UsageQuery totals against the file store', async () => {
    const conversationId = 'conv-usage';
    const usage = {
      input: 10,
      output: 5,
      reasoning: 2,
      cache: { read: 1, write: 3 },
      cost: 0.25,
      modelId: 'model',
      providerId: 'provider',
    };
    const document = {
      id: conversationId,
      schemaVersion: '2.0' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      activeBranchHead: 'm1',
      messages: {
        m1: {
          ...message('m1', conversationId, 'agent', 'operator'),
          role: 'assistant' as const,
          usage,
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      },
    };

    const memory = new MemoryStorage();
    const fileStore = new FileConversationStore(memory);
    await memory.writeJson(`conversations/${conversationId}.json`, document);
    await store.importConversation(document);

    const fileReport = await new UsageQuery(fileStore).query({});
    const sqlReport = await new UsageQuery(store).query({});
    expect(sqlReport).toEqual(fileReport);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run packages/core/src/conversation/SqlConversationStore.test.ts`
Expected: FAIL with "store.list is not a function" or "importConversation is not a function".

- [ ] **Step 3: Implement `importConversation`, `list`, and `listByParent`**

Add `importConversation` to the class, after `exists`:

```ts
  async importConversation(
    data: ConversationData,
    executor: Knex | Knex.Transaction = this.db,
  ): Promise<void> {
    await insertConversation(executor, structuredClone(data));
  }
```

Add `list` and `listByParent` after `importConversation`:

```ts
  async list(filter: ConversationFilter = {}): Promise<ConversationMeta[]> {
    const sinceMs =
      filter.since === undefined ? undefined : parseConversationTimestampMs(filter.since);
    if (filter.since !== undefined && sinceMs === undefined) return [];

    let query = this.db('conversations').select('*');
    if ((filter.status ?? 'active') !== 'all') {
      query = query.where('status_effective', filter.status ?? 'active');
    }
    if (!filter.includeSubThreads) query = query.whereNull('parent_conversation_id');
    if (sinceMs !== undefined) query = query.where('updated_at_ms', '>=', sinceMs);

    for (const tag of filter.tags ?? []) {
      query = query.whereExists(function (this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('conversation_tags')
          .whereRaw('?? = ??', ['conversation_tags.conversation_id', 'conversations.id'])
          .andWhere('conversation_tags.tag', tag);
      });
    }

    if (filter.participantId) {
      const participantId = filter.participantId;
      query = query.whereExists(function (this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('conversation_participants')
          .whereRaw('?? = ??', [
            'conversation_participants.conversation_id',
            'conversations.id',
          ])
          .andWhere('conversation_participants.participant_id', participantId);
      });
    }

    const rows = (await query.orderBy([
      { column: 'updated_at_ms', order: 'desc' },
      { column: 'id', order: 'asc' },
    ])) as ConversationRow[];
    const ids = rows.map((row) => row.id);

    const messageCounts = new Map<string, number>();
    if (ids.length > 0) {
      const countRows = (await this.db('messages')
        .select('conversation_id')
        .count('* as count')
        .whereIn('conversation_id', ids)
        .groupBy('conversation_id')) as Array<{ conversation_id: string; count: number | string }>;
      for (const row of countRows) {
        messageCounts.set(row.conversation_id, Number(row.count));
      }
    }

    const participants = new Map<string, string[]>();
    if (ids.length > 0) {
      const participantRows = (await this.db('conversation_participants')
        .select('*')
        .whereIn('conversation_id', ids)
        .orderBy('first_seq', 'asc')) as ParticipantRow[];
      for (const row of participantRows) {
        const list = participants.get(row.conversation_id) ?? [];
        list.push(row.participant_id);
        participants.set(row.conversation_id, list);
      }
    }

    return rows.map((row) => {
      const metadata = rowToMetadata(row, participants.get(row.id) ?? []);
      const resolvedTitle = resolveConversationTitle(
        { title: row.title ?? undefined, titles: parseJson<Record<string, string>>(row.titles_json) },
        filter.viewerParticipantId,
      );
      return {
        ...metadata,
        title: resolvedTitle,
        resolvedTitle,
        sharedTitle: row.title ?? undefined,
        messageCount: messageCounts.get(row.id) ?? 0,
      };
    });
  }

  async listByParent(parentId: string): Promise<ConversationData[]> {
    const rows = (await this.db('conversations')
      .select('id')
      .where({ parent_conversation_id: parentId })
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')) as Array<{ id: string }>;
    const results: ConversationData[] = [];
    for (const row of rows) {
      const conversation = await this.load(row.id);
      if (conversation) results.push(conversation);
    }
    return results;
  }
```

Add the `ParticipantRow` interface below `MessageRow`:

```ts
interface ParticipantRow {
  conversation_id: string;
  participant_id: string;
  first_seq: number | string;
}
```

Add `rowToMetadata` below `rowToConversation`:

```ts
function rowToMetadata(row: ConversationRow, participants: string[]): ConversationEventMetadata {
  return {
    id: row.id,
    title: row.title ?? undefined,
    titles: parseJson<Record<string, string>>(row.titles_json),
    status: row.status_effective as ConversationStatus,
    tags: parseJson<string[]>(row.tags_json) ?? [],
    origin: parseJson<ConversationOrigin>(row.origin_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    participants,
    parentConversationId: row.parent_conversation_id ?? undefined,
    parentToolCallId: row.parent_tool_call_id ?? undefined,
  };
}
```

Update imports at the top:

```ts
import type {
  ConversationData,
  ConversationEventMetadata,
  ConversationFilter,
  ConversationMeta,
  ConversationOrigin,
  ConversationStatus,
  JSONValue,
  MessageData,
  MessageRole,
  MessageStatus,
  MessageType,
  ToolCallData,
  ToolCallResult,
} from '@legion-collective/types';
import {
  getConversationEventMetadata,
  parseConversationTimestampMs,
  resolveConversationTitle,
} from './conversation-metadata.js';
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run packages/core/src/conversation/SqlConversationStore.test.ts`
Expected: PASS, including parity and `UsageQuery`.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/conversation/SqlConversationStore.ts \
  packages/core/src/conversation/SqlConversationStore.test.ts
git commit -m "feat(conversation): implement SQL list and import"
```

---

### Task 7: `delete`, cascade, and the ConversationStore contract suite

**Files:**

- Modify: `packages/core/src/conversation/SqlConversationStore.ts`
- Create: `packages/core/src/conversation/conversation-store-contract.ts`
- Create: `packages/core/src/conversation/ConversationStore.contract.test.ts`

**Interfaces:**

- Consumes: `withKeyedLock`, `ConversationNotFoundError`.
- Produces: `delete(conversationId): Promise<void>` and `runConversationStoreContract(name, makeStore)` with `ConversationStoreHandle { store; sibling(); eventBus; close() }`.

- [ ] **Step 1: Write the ConversationStore contract helper**

Create `packages/core/src/conversation/conversation-store-contract.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EventBus } from '../events/EventBus.js';
import { ConversationNotFoundError } from '../errors/LegionError.js';
import type { ConversationStore } from './ConversationStore.js';

export interface ConversationStoreHandle {
  store: ConversationStore;
  sibling(): ConversationStore;
  eventBus: EventBus;
  close(): Promise<void>;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function message(id: string, conversationId: string, senderId = 'agent', recipientId = 'operator') {
  return {
    id,
    parentId: null,
    conversationId,
    senderId,
    recipientId,
    role: 'user' as const,
    content: id,
    status: 'active' as const,
    timestamp: '2026-01-01T00:00:00.000Z',
  };
}

export function runConversationStoreContract(
  name: string,
  makeStore: () => Promise<ConversationStoreHandle>,
): void {
  describe(`ConversationStore contract: ${name}`, () => {
    let handle: ConversationStoreHandle;

    beforeEach(async () => {
      handle = await makeStore();
    });

    afterEach(async () => {
      await handle.close();
    });

    it('creates, loads, and checks existence', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      expect(created.id).toMatch(/^conv-/);
      expect(await handle.store.exists(created.id)).toBe(true);
      expect(await handle.store.load(created.id)).toEqual(created);
      expect(await handle.store.load('conv-missing')).toBeNull();
    });

    it('appends messages, patches them, and moves the head', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      await handle.store.appendMessage(created.id, message('m1', created.id, 'operator', 'agent'));
      await handle.store.updateHead(created.id, 'm1');
      await handle.store.updateMessage(created.id, 'm1', { content: 'edited' });
      const loaded = await handle.store.load(created.id);
      expect(loaded?.messages['m1'].content).toBe('edited');
      expect(loaded?.activeBranchHead).toBe('m1');
    });

    it('rejects a stale active branch guard before writing', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      await expect(
        handle.store.mutate(created.id, (conversation) => conversation, {
          expectedActiveBranchHead: 'wrong',
        }),
      ).rejects.toThrow('Conversation active branch head changed');
    });

    it('checks mutation abort after the callback and before persistence', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      const controller = new AbortController();
      await expect(
        handle.store.mutate(
          created.id,
          (conversation) => {
            controller.abort();
            return { ...conversation, title: 'changed' };
          },
          { signal: controller.signal },
        ),
      ).rejects.toThrow('aborted before persistence');
      expect((await handle.store.load(created.id))?.title).toBeUndefined();
    });

    it('rejects id and origin mutations', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      await expect(
        handle.store.mutate(created.id, (conversation) => ({ ...conversation, id: 'other' })),
      ).rejects.toThrow('Conversation id is immutable');
      expect(await handle.store.exists('other')).toBe(false);

      await handle.store.mutate(created.id, (conversation) => ({
        ...conversation,
        origin: { kind: 'tool', participantId: 'agent' },
      }));
      await expect(
        handle.store.mutate(created.id, (conversation) => ({
          ...conversation,
          origin: { kind: 'participant', participantId: 'operator' },
        })),
      ).rejects.toThrow('Conversation origin is immutable');
    });

    it('emits created and updated events', async () => {
      const events: string[] = [];
      handle.eventBus.on('conversation:created', () => events.push('created'));
      handle.eventBus.on('conversation:updated', () => events.push('updated'));
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      expect(events).toEqual(['created']);
      await handle.store.mutate(created.id, (conversation) => ({
        ...conversation,
        title: 'named',
      }));
      expect(events).toEqual(['created', 'updated']);
    });

    it('round-trips optional fields and empty tags', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        title: 'Shared',
        titles: { viewer: 'Mine' },
        tags: [],
        origin: { kind: 'tool', participantId: 'agent' },
        middlewareState: { agent: { instance: { enabled: true } } },
      });
      const loaded = await handle.store.load(created.id);
      expect(loaded).toEqual(created);
      expect(loaded?.tags).toEqual([]);
    });

    it('lists active conversations by default and supports status, tags, and participants', async () => {
      const active = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        tags: ['one', 'two'],
      });
      const archived = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        status: 'archived',
        tags: ['one'],
      });
      const withParticipant = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      await handle.store.appendMessage(
        withParticipant.id,
        message('m1', withParticipant.id, 'agent-1'),
      );

      expect((await handle.store.list()).map((meta) => meta.id)).toEqual([active.id]);
      expect((await handle.store.list({ status: 'archived' })).map((meta) => meta.id)).toEqual([
        archived.id,
      ]);
      expect((await handle.store.list({ status: 'all' })).map((meta) => meta.id).sort()).toEqual(
        [active.id, archived.id, withParticipant.id].sort(),
      );
      expect((await handle.store.list({ tags: ['one', 'two'] })).map((meta) => meta.id)).toEqual([
        active.id,
      ]);
      expect(
        (await handle.store.list({ participantId: 'agent-1' })).map((meta) => meta.id),
      ).toEqual([withParticipant.id]);
    });

    it('lists by parent and excludes sub-threads by default', async () => {
      const parent = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      const child = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        parentConversationId: parent.id,
      });
      expect((await handle.store.list()).map((meta) => meta.id)).toEqual([parent.id]);
      expect(
        (await handle.store.list({ status: 'all', includeSubThreads: true }))
          .map((meta) => meta.id)
          .sort(),
      ).toEqual([parent.id, child.id].sort());
      expect(
        (await handle.store.listByParent(parent.id)).map((conversation) => conversation.id),
      ).toEqual([child.id]);
    });

    it('rejects a child of a missing parent', async () => {
      await expect(
        handle.store.create({
          schemaVersion: '2.0',
          activeBranchHead: '',
          messages: {},
          parentConversationId: 'conv-missing',
        }),
      ).rejects.toThrow(ConversationNotFoundError);
    });

    it('deletes conversations and their descendants', async () => {
      const parent = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      const child = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        parentConversationId: parent.id,
      });
      const grandchild = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
        parentConversationId: child.id,
      });
      const unrelated = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });

      await handle.store.delete(parent.id);
      expect(await handle.store.exists(parent.id)).toBe(false);
      expect(await handle.store.exists(child.id)).toBe(false);
      expect(await handle.store.exists(grandchild.id)).toBe(false);
      expect(await handle.store.exists(unrelated.id)).toBe(true);

      await handle.store.delete(parent.id);
    });

    it('serializes mutations across sibling stores', async () => {
      const created = await handle.store.create({
        schemaVersion: '2.0',
        activeBranchHead: '',
        messages: {},
      });
      const sibling = handle.sibling();
      const order: string[] = [];
      await Promise.all([
        handle.store.mutate(created.id, async (conversation) => {
          order.push('a:start');
          await delay(10);
          order.push('a:end');
          return { ...conversation, title: 'a' };
        }),
        sibling.mutate(created.id, (conversation) => {
          order.push('b:start');
          order.push('b:end');
          return { ...conversation, title: 'b' };
        }),
      ]);
      expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
      expect((await handle.store.load(created.id))?.title).toBe('b');
    });
  });
}
```

- [ ] **Step 2: Write the contract runner**

Create `packages/core/src/conversation/ConversationStore.contract.test.ts`:

```ts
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
```

- [ ] **Step 3: Run the contract test to verify it fails**

Run: `npx vitest run packages/core/src/conversation/ConversationStore.contract.test.ts`
Expected: FAIL with "store.delete is not a function".

- [ ] **Step 4: Implement `delete`**

Add to `SqlConversationStore`, after `listByParent`:

```ts
  async delete(conversationId: string): Promise<void> {
    await withKeyedLock(this.locks, this.key(conversationId), async () => {
      await this.db.transaction(async (trx) => {
        const root = await trx('conversations').where({ id: conversationId }).first('id');
        if (!root) return;
        const descendants = await collectDescendantIds(trx, conversationId);
        for (const id of descendants.reverse()) {
          await trx('conversations').where({ id }).del();
        }
        await trx('conversations').where({ id: conversationId }).del();
      });
    });
  }
```

Add this helper below `participantsFromRows`:

```ts
async function collectDescendantIds(
  executor: Knex | Knex.Transaction,
  rootId: string,
): Promise<string[]> {
  const descendants: string[] = [];
  let frontier = [rootId];
  while (frontier.length > 0) {
    const rows = (await executor('conversations')
      .select('id')
      .whereIn('parent_conversation_id', frontier)) as Array<{ id: string }>;
    const next = rows.map((row) => row.id);
    descendants.push(...next);
    frontier = next;
  }
  return descendants;
}
```

- [ ] **Step 5: Run the contract test to verify it passes**

Run: `npx vitest run packages/core/src/conversation/ConversationStore.contract.test.ts`
Expected: PASS for file, memory, and SQLite.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/conversation/SqlConversationStore.ts \
  packages/core/src/conversation/conversation-store-contract.ts \
  packages/core/src/conversation/ConversationStore.contract.test.ts
git commit -m "feat(conversation): implement SQL delete and contract tests"
```

---

### Task 8: Backend factory, validation, and gitignore

**Files:**

- Create: `packages/core/src/storage/Backend.ts`
- Create: `packages/core/src/storage/sql/gitignore.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/src/storage/Backend.test.ts`

**Interfaces:**

- Consumes: `FileStorage`, `MemoryStorage`, `FileConversationStore`, `SqlStorage`, `SqlConversationStore`, `createDatabase`, `runMigrations`.
- Produces: `StorageBackend { storage; conversationStore; close() }` and `createBackend(options: CreateBackendOptions): Promise<StorageBackend>`.

- [ ] **Step 1: Write the failing backend test**

Create `packages/core/src/storage/Backend.test.ts`:

```ts
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus } from '../events/EventBus.js';
import { createBackend, type CreateBackendOptions } from './Backend.js';
import { FileStorage } from './FileStorage.js';

describe('createBackend', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-backend-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function options(overrides: Partial<CreateBackendOptions> = {}): CreateBackendOptions {
    const legionRoot = join(dir, '.legion');
    return {
      config: { backend: 'file' },
      workspaceRoot: dir,
      legionRoot,
      eventBus: new EventBus(),
      fileStorage: new FileStorage(legionRoot),
      ...overrides,
    };
  }

  it('returns the file backend by default', async () => {
    const backend = await createBackend(options());
    expect(backend.storage).toBeInstanceOf(FileStorage);
    await backend.close();
  });

  it('returns a memory backend', async () => {
    const backend = await createBackend(options({ config: { backend: 'memory' } }));
    await backend.storage.write('a', '1');
    expect(await backend.storage.read('a')).toBe('1');
    await backend.close();
  });

  it('builds a SQL backend and applies migrations', async () => {
    const backend = await createBackend(
      options({
        config: {
          backend: 'sql',
          sql: { connection: { filename: join(dir, 'db.sqlite3') } },
        },
      }),
    );
    await backend.storage.write('a', '1');
    expect(await backend.storage.read('a')).toBe('1');
    const conversation = await backend.conversationStore.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    expect(await backend.conversationStore.exists(conversation.id)).toBe(true);
    await backend.close();
  });

  it('records the SQLite file and sidecars in .legion/.gitignore', async () => {
    const backend = await createBackend(
      options({
        config: {
          backend: 'sql',
          sql: { connection: { filename: '.legion/legion.sqlite3' } },
        },
      }),
    );
    await backend.close();
    const contents = await readFile(join(dir, '.legion', '.gitignore'), 'utf8');
    expect(contents).toContain('legion.sqlite3');
    expect(contents).toContain('legion.sqlite3-wal');
    expect(contents).toContain('legion.sqlite3-shm');
  });

  it('rejects an unknown backend', async () => {
    await expect(createBackend(options({ config: { backend: 'bogus' as never } }))).rejects.toThrow(
      'Unknown storage backend',
    );
  });

  it('rejects an unsupported client', async () => {
    await expect(
      createBackend(options({ config: { backend: 'sql', sql: { client: 'pg' } } })),
    ).rejects.toThrow('not supported yet');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/storage/Backend.test.ts`
Expected: FAIL with "Cannot find module './Backend.js'".

- [ ] **Step 3: Implement `gitignore.ts`**

```ts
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
```

- [ ] **Step 4: Implement `Backend.ts`**

```ts
import type { StorageConfig } from '@legion-collective/types';
import { FileConversationStore } from '../conversation/FileConversationStore.js';
import type { ConversationStore } from '../conversation/ConversationStore.js';
import { SqlConversationStore } from '../conversation/SqlConversationStore.js';
import type { EventBus } from '../events/EventBus.js';
import { FileStorage } from './FileStorage.js';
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
```

- [ ] **Step 5: Export the backend and SQL modules from the core index**

Add to `packages/core/src/index.ts`, after the storage exports:

```ts
export * from './storage/Backend.js';
export * from './storage/sql/Database.js';
export * from './storage/sql/Migrations.js';
export * from './storage/sql/SqlStorage.js';
```

- [ ] **Step 6: Run the test to verify it passes**

Run: `npx vitest run packages/core/src/storage/Backend.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/storage/Backend.ts \
  packages/core/src/storage/sql/gitignore.ts \
  packages/core/src/storage/Backend.test.ts \
  packages/core/src/index.ts
git commit -m "feat(storage): add pluggable backend factory"
```

---

### Task 9: One-time import command

**Files:**

- Create: `packages/core/src/storage/sql/Import.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/src/storage/sql/Import.test.ts`

**Interfaces:**

- Consumes: `FileStorage`, `FileConversationStore`, `SqlStorage`, `SqlConversationStore`, `createDatabase`, `runMigrations`.
- Produces: `importWorkspace(options: ImportOptions): Promise<ImportResult>` with `ImportOptions { db; legionRoot; databaseFilename; force? }` and `ImportResult { storageKeys; conversations }`.

- [ ] **Step 1: Write the failing import test**

Create `packages/core/src/storage/sql/Import.test.ts`:

```ts
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { createDatabase } from './Database.js';
import { importWorkspace } from './Import.js';
import { runMigrations } from './Migrations.js';

describe('importWorkspace', () => {
  let dir: string;
  let legionRoot: string;
  let db: Knex;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-import-'));
    legionRoot = join(dir, '.legion');
    await mkdir(join(legionRoot, 'conversations'), { recursive: true });
    await mkdir(join(legionRoot, 'collective', 'participants'), { recursive: true });

    await writeFile(
      join(legionRoot, 'collective', 'participants', 'operator.json'),
      JSON.stringify({ id: 'operator', type: 'user' }),
    );
    await writeFile(
      join(legionRoot, 'conversations', 'conv-1.json'),
      JSON.stringify({
        id: 'conv-1',
        schemaVersion: '2.0',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        activeBranchHead: 'm1',
        messages: {
          m1: {
            id: 'm1',
            parentId: null,
            conversationId: 'conv-1',
            senderId: 'operator',
            recipientId: 'agent',
            role: 'user',
            content: 'hello',
            status: 'active',
            timestamp: '2026-01-01T00:00:00.000Z',
          },
        },
      }),
    );
    await writeFile(
      join(legionRoot, 'config.json'),
      JSON.stringify({ version: '2', storage: { backend: 'sql' } }),
    );
    await writeFile(join(legionRoot, 'credentials.json'), '{"operator":"hash"}');

    const handle = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(legionRoot, 'legion.sqlite3') } } },
      dir,
    );
    db = handle.db;
    await runMigrations(db);
  });

  afterEach(async () => {
    await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  it('copies KV state and conversations', async () => {
    const result = await importWorkspace({
      db,
      legionRoot,
      databaseFilename: join(legionRoot, 'legion.sqlite3'),
    });

    expect(result).toEqual({ storageKeys: 1, conversations: 1 });
    const conversation = await db('conversations').where({ id: 'conv-1' }).first();
    expect(conversation).toBeTruthy();
    expect(await db('messages').where({ conversation_id: 'conv-1' }).first()).toBeTruthy();
    expect(
      await db('storage').where({ key: 'collective/participants/operator.json' }).first(),
    ).toBeTruthy();
    expect(await db('storage').where({ key: 'config.json' }).first()).toBeUndefined();
    expect(await db('storage').where({ key: 'credentials.json' }).first()).toBeUndefined();
    expect(await db('storage').where({ key: 'legion.sqlite3' }).first()).toBeUndefined();
  });

  it('aborts on a non-empty database unless forced', async () => {
    await importWorkspace({
      db,
      legionRoot,
      databaseFilename: join(legionRoot, 'legion.sqlite3'),
    });
    await expect(
      importWorkspace({
        db,
        legionRoot,
        databaseFilename: join(legionRoot, 'legion.sqlite3'),
      }),
    ).rejects.toThrow('not empty');

    const result = await importWorkspace({
      db,
      legionRoot,
      databaseFilename: join(legionRoot, 'legion.sqlite3'),
      force: true,
    });
    expect(result.conversations).toBe(1);
    expect(await db('conversations').count('* as count').first()).toEqual({ count: 1 });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/core/src/storage/sql/Import.test.ts`
Expected: FAIL with "Cannot find module './Import.js'".

- [ ] **Step 3: Implement `Import.ts`**

```ts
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
    if (skip.has(key)) continue;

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
```

- [ ] **Step 4: Export the import module**

Add to `packages/core/src/index.ts`:

```ts
export * from './storage/sql/Import.js';
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `npx vitest run packages/core/src/storage/sql/Import.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/storage/sql/Import.ts \
  packages/core/src/storage/sql/Import.test.ts \
  packages/core/src/index.ts
git commit -m "feat(storage): add one-time workspace import"
```

---

### Task 10: Extract the runtime config loader

**Files:**

- Create: `packages/runtime/src/config.ts`
- Create: `packages/runtime/src/config.test.ts`
- Modify: `packages/runtime/src/LegionProcess.ts`

**Interfaces:**

- Produces: `loadSystemConfig()`, `loadWorkspaceConfig(workspaceRoot)`, `loadLocalConfig(workspaceRoot)`, `loadMergedConfig(workspaceRoot): Promise<LoadedConfig>`, `writeJsonFile(filePath, data)`, `deepMerge(base, override)`, `ensureGitignored(legionRoot, filename)`.
- `LoadedConfig { system: SystemConfig; local: LocalConfig; config: WorkspaceConfig; legionRoot: string }`.

- [ ] **Step 1: Write the failing config test**

Create `packages/runtime/src/config.test.ts`:

```ts
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadMergedConfig } from './config.js';

describe('loadMergedConfig', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-config-'));
    await mkdir(join(dir, '.legion'), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('merges local config over workspace config and strips routing', async () => {
    await writeFile(
      join(dir, '.legion', 'config.json'),
      JSON.stringify({ version: '2', server: { port: 1 }, storage: { backend: 'file' } }),
    );
    await writeFile(
      join(dir, '.legion', 'config.local.json'),
      JSON.stringify({ server: { port: 2 }, routing: { models: {} } }),
    );

    const loaded = await loadMergedConfig(dir);
    expect(loaded.config.server?.port).toBe(2);
    expect(loaded.config.storage?.backend).toBe('file');
    expect('routing' in loaded.config).toBe(false);
    expect(loaded.local.routing).toEqual({ models: {} });
    expect(loaded.legionRoot).toBe(join(dir, '.legion'));
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/runtime/src/config.test.ts`
Expected: FAIL with "Cannot find module './config.js'".

- [ ] **Step 3: Implement `config.ts`**

```ts
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LocalConfig, SystemConfig, WorkspaceConfig } from '@legion-collective/types';

export interface LoadedConfig {
  system: SystemConfig;
  local: LocalConfig;
  config: WorkspaceConfig;
  legionRoot: string;
}

export async function loadMergedConfig(workspaceRoot: string): Promise<LoadedConfig> {
  const system = await loadSystemConfig();
  const workspace = await loadWorkspaceConfig(workspaceRoot);
  const local = await loadLocalConfig(workspaceRoot);

  const localWorkspaceConfig: Partial<WorkspaceConfig> = { ...local };
  delete (localWorkspaceConfig as LocalConfig).routing;

  return {
    system,
    local,
    config: deepMerge(workspace, localWorkspaceConfig) as WorkspaceConfig,
    legionRoot: join(workspaceRoot, '.legion'),
  };
}

export async function loadSystemConfig(): Promise<SystemConfig> {
  const configPath = join(homedir(), '.config', 'legion', 'config.json');
  try {
    const raw = await readFile(configPath, 'utf-8');
    return JSON.parse(raw) as SystemConfig;
  } catch {
    return {};
  }
}

export async function loadWorkspaceConfig(workspaceRoot: string): Promise<WorkspaceConfig> {
  const configPath = join(workspaceRoot, '.legion', 'config.json');
  try {
    const raw = await readFile(configPath, 'utf-8');
    return JSON.parse(raw) as WorkspaceConfig;
  } catch {
    return { version: '2' };
  }
}

export async function loadLocalConfig(workspaceRoot: string): Promise<LocalConfig> {
  const configPath = join(workspaceRoot, '.legion', 'config.local.json');
  try {
    const raw = await readFile(configPath, 'utf-8');
    return JSON.parse(raw) as LocalConfig;
  } catch {
    return {};
  }
}

export async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
}

export function deepMerge<T extends object>(base: T, override: object): T {
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMerge(existing, value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

export async function ensureGitignored(legionRoot: string, filename: string): Promise<void> {
  await mkdir(legionRoot, { recursive: true });
  const gitignorePath = join(legionRoot, '.gitignore');
  let existing = '';
  try {
    existing = await readFile(gitignorePath, 'utf-8');
  } catch {
    // Missing or unreadable .gitignore gets appended to with the required entry.
  }

  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(filename)) return;

  const prefix = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  await writeFile(gitignorePath, `${prefix}${filename}\n`, 'utf-8');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
```

- [ ] **Step 4: Update `LegionProcess.ts` imports and remove local helpers**

Replace the local `loadSystemConfig`, `loadWorkspaceConfig`, `loadLocalConfig`, `writeJsonFile`, `deepMerge`, `isPlainObject`, and `ensureGitignored` definitions with imports from `./config.js`:

```ts
import {
  deepMerge,
  ensureGitignored,
  loadLocalConfig,
  loadMergedConfig,
  loadWorkspaceConfig,
  writeJsonFile,
} from './config.js';
```

Remove the now-unused `mkdir`, `readFile`, `writeFile`, and `dirname` imports from
`LegionProcess.ts`; keep `homedir` and `join`, which are still used.

At the top of `LegionProcess.start`, replace the config-loading block (the existing
`systemConfig`, `workspaceConfig`, `localConfig`, `localRouting`, `mergedConfig`, and
`legionRoot` lines) with:

```ts
const {
  system: systemConfig,
  local: localConfig,
  config: mergedConfig,
  legionRoot,
} = await loadMergedConfig(workspaceRoot);
await ensureGitignored(legionRoot, 'config.local.json');
```

The rest of `start()` keeps using `systemConfig`, `localConfig`, `mergedConfig`, and
`legionRoot` exactly as before; `workspaceRouting` already reads `localConfig.routing`.

- [ ] **Step 5: Run the config test and the existing runtime tests**

Run:

```bash
npx vitest run packages/runtime/src/config.test.ts packages/runtime/src/LegionProcess.loader.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/runtime/src/config.ts packages/runtime/src/config.test.ts \
  packages/runtime/src/LegionProcess.ts
git commit -m "refactor(runtime): extract config loader"
```

---

### Task 11: Wire `LegionProcess` to the selected backend

**Files:**

- Modify: `packages/runtime/src/LegionProcess.ts`

**Interfaces:**

- Consumes: `createBackend`, `StorageBackend`, `ConversationStore` from `@legion-collective/core`.
- Produces: `LegionProcess.store: ConversationStore`; startup uses the backend's `Storage` and `ConversationStore`; `stop()` closes the backend.

- [ ] **Step 1: Update the core imports in `LegionProcess.ts`**

Add to the `@legion-collective/core` import list:

```ts
  createBackend,
  type ConversationStore,
  type StorageBackend,
```

Remove the now-unused `FileConversationStore` import if no other reference remains.

- [ ] **Step 2: Change the constructor and `store` type**

Replace the constructor's `readonly store: FileConversationStore` with:

```ts
    readonly store: ConversationStore,
```

Add `private readonly backend: StorageBackend` after `readonly eventBus: EventBus`:

```ts
    readonly eventBus: EventBus,
    private readonly backend: StorageBackend,
```

- [ ] **Step 3: Reorder startup to create the EventBus and backend before `Collective.load`**

Replace the block that creates `storage`, `collective`, `credentials`, and `store` with:

```ts
const eventBus = new EventBus();
const fileStorage = new FileStorage(legionRoot);
const backend = await createBackend({
  config: mergedConfig.storage,
  workspaceRoot,
  legionRoot,
  eventBus,
  fileStorage,
});
const storage = backend.storage;

const collective = await Collective.load(storage);
const credentials = new FileCredentialStore(fileStorage);
let secrets: FileSecretStore | undefined;
const secretsKey = process.env.LEGION_SECRETS_KEY;
if (secretsKey) {
  try {
    secrets = new FileSecretStore(fileStorage.scope('secrets'), secretsKey);
  } catch (err) {
    console.warn(
      `[legion] secret store unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    secrets = undefined;
  }
} else {
  console.warn(
    '[legion] LEGION_SECRETS_KEY not set — participant secrets (e.g. Telegram bot tokens) unavailable',
  );
}
const seeded = await collective.seedDefaultsIfEmpty();
if (seeded.length > 0) {
  const password = process.env.LEGION_BOOTSTRAP_PASSWORD ?? randomUUID();
  await credentials.setCredential(BOOTSTRAP_OPERATOR_ID, password);
  console.log(
    '\n  ┌─ Legion bootstrap ──────────────────────────────────────────────┐' +
      '\n  │  Username: ' +
      BOOTSTRAP_OPERATOR_ID +
      '                                          │' +
      '\n  │  Password: ' +
      password +
      '                                         │' +
      '\n  │  Store this password — it will not be shown again.              │' +
      '\n  └─────────────────────────────────────────────────────────────────┘\n',
  );
}
await ensureBootstrapRuntimeToolPolicies(collective);
const store = backend.conversationStore;
```

Remove the old step-3 lines that created `const eventBus = new EventBus();` and `const store = new FileConversationStore(storage, eventBus);`.

- [ ] **Step 4: Pass `backend` to the constructor**

In the final `return new LegionProcess(...)`, insert `backend` after `eventBus`:

```ts
      connectorRegistry,
      eventBus,
      backend,
      skillRegistry,
```

- [ ] **Step 5: Change the remaining `FileConversationStore` type annotations**

Replace `store: FileConversationStore` and `conversationStore: FileConversationStore` in `ConnectorContextDeps` and `MiddlewareToolContextDeps` with `ConversationStore`.

- [ ] **Step 6: Close the backend in `stop()`**

At the end of `LegionProcess.stop()`, after the MCP source loop, add:

```ts
await this.backend.close();
```

- [ ] **Step 7: Run the existing runtime tests**

Run:

```bash
npx vitest run packages/runtime/src/LegionProcess.loader.test.ts \
  packages/runtime/src/LegionProcess.integration.test.ts
```

Expected: PASS. The existing tests use the default `file` backend.

- [ ] **Step 8: Commit**

```bash
git add packages/runtime/src/LegionProcess.ts
git commit -m "feat(runtime): use the configured storage backend"
```

---

### Task 12: `legion db migrate` and `legion db import`

**Files:**

- Create: `packages/runtime/src/cli/db.ts`
- Create: `packages/runtime/src/cli/db.test.ts`
- Modify: `packages/runtime/bin/legion.js`

**Interfaces:**

- Consumes: `loadMergedConfig`, `createDatabase`, `runMigrations`, `importWorkspace`.
- Produces: `runDbCommand(argv: string[]): Promise<void>`.

- [ ] **Step 1: Write the failing CLI test**

Create `packages/runtime/src/cli/db.test.ts`:

```ts
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase } from '@legion-collective/core';
import { runDbCommand } from './db.js';

describe('runDbCommand', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-db-cli-'));
    await mkdir(join(dir, '.legion', 'conversations'), { recursive: true });
    await writeFile(
      join(dir, '.legion', 'config.json'),
      JSON.stringify({
        version: '2',
        storage: { backend: 'sql', sql: { client: 'better-sqlite3' } },
      }),
    );
    await writeFile(
      join(dir, '.legion', 'conversations', 'conv-1.json'),
      JSON.stringify({
        id: 'conv-1',
        schemaVersion: '2.0',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        activeBranchHead: '',
        messages: {},
      }),
    );
    await writeFile(join(dir, '.legion', 'config.local.json'), '{}');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('migrates and imports a file workspace', async () => {
    await runDbCommand(['migrate', '--workspace', dir]);
    await runDbCommand(['import', '--workspace', dir]);

    const { db } = await createDatabase(
      { backend: 'sql', sql: { connection: { filename: join(dir, '.legion', 'legion.sqlite3') } } },
      dir,
    );
    expect(await db('conversations').where({ id: 'conv-1' }).first()).toBeTruthy();
    await db.destroy();
  });

  it('rejects a non-SQL workspace', async () => {
    await writeFile(
      join(dir, '.legion', 'config.json'),
      JSON.stringify({ version: '2', storage: { backend: 'file' } }),
    );
    await expect(runDbCommand(['migrate', '--workspace', dir])).rejects.toThrow(
      'storage.backend = "sql"',
    );
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/runtime/src/cli/db.test.ts`
Expected: FAIL with "Cannot find module './db.js'".

- [ ] **Step 3: Implement `db.ts`**

```ts
import { resolve } from 'node:path';
import { createDatabase, importWorkspace, runMigrations } from '@legion-collective/core';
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
```

- [ ] **Step 4: Update `packages/runtime/bin/legion.js`**

Replace the file with:

```js
#!/usr/bin/env node
const args = process.argv.slice(2);
const dev = args.includes('--dev');
const flags = args.filter((arg) => arg !== '--dev');

if (flags[0] === 'db') {
  const { runDbCommand } = dev
    ? await import('../src/cli/db.js')
    : await import('../dist/cli/db.js');
  await runDbCommand(flags.slice(1));
} else {
  const { LegionProcess } = dev
    ? await import('../src/LegionProcess.js')
    : await import('../dist/LegionProcess.js');

  const workspaceRoot =
    process.env.LEGION_WORKSPACE ?? flags.find((arg) => !arg.startsWith('-')) ?? process.cwd();

  console.log(`Starting Legion runtime in: ${workspaceRoot}${dev ? ' [dev]' : ''}`);

  const lp = await LegionProcess.start(workspaceRoot, { dev });

  async function shutdown() {
    console.log('\nShutting down...');
    await lp.stop();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
```

- [ ] **Step 5: Run the CLI test**

Run: `npx vitest run packages/runtime/src/cli/db.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/runtime/src/cli/db.ts packages/runtime/src/cli/db.test.ts \
  packages/runtime/bin/legion.js
git commit -m "feat(cli): add db migrate and import commands"
```

---

### Task 13: `LegionProcess` SQLite integration test

**Files:**

- Create: `packages/runtime/src/LegionProcess.sqlite.integration.test.ts`

**Interfaces:**

- Consumes: `LegionProcess`, SQLite config.
- Produces: an end-to-end proof that `LegionProcess.start()` runs against SQLite and persists across restarts.

- [ ] **Step 1: Write the integration test**

```ts
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LegionProcess } from './LegionProcess.js';

describe('LegionProcess SQLite backend', () => {
  let workspaceRoot: string;
  let homeRoot: string;
  let process_: LegionProcess | undefined;
  let originalHome: string | undefined;
  let originalBootstrapPassword: string | undefined;

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'legion-sqlite-workspace-'));
    homeRoot = await mkdtemp(join(tmpdir(), 'legion-sqlite-home-'));
    originalHome = process.env['HOME'];
    originalBootstrapPassword = process.env['LEGION_BOOTSTRAP_PASSWORD'];
    process.env['HOME'] = homeRoot;
    process.env['LEGION_BOOTSTRAP_PASSWORD'] = 'test-password';
  });

  afterEach(async () => {
    await process_?.stop();
    process_ = undefined;
    if (originalHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = originalHome;
    if (originalBootstrapPassword === undefined) delete process.env['LEGION_BOOTSTRAP_PASSWORD'];
    else process.env['LEGION_BOOTSTRAP_PASSWORD'] = originalBootstrapPassword;
    await rm(workspaceRoot, { recursive: true, force: true });
    await rm(homeRoot, { recursive: true, force: true });
  });

  it('starts against SQLite and persists conversations across restarts', async () => {
    await mkdir(join(workspaceRoot, '.legion'), { recursive: true });
    await writeFile(
      join(workspaceRoot, '.legion', 'config.json'),
      JSON.stringify({
        version: '2',
        server: { port: 0, host: '127.0.0.1' },
        storage: {
          backend: 'sql',
          sql: {
            client: 'better-sqlite3',
            connection: { filename: '.legion/legion.sqlite3' },
            migrations: { auto: true },
          },
        },
      }),
    );

    process_ = await LegionProcess.start(workspaceRoot);
    const created = await process_.store.create({
      schemaVersion: '2.0',
      activeBranchHead: '',
      messages: {},
    });
    await process_.store.appendMessage(created.id, {
      id: 'm1',
      parentId: null,
      conversationId: created.id,
      senderId: 'operator',
      recipientId: 'agent',
      role: 'user',
      content: 'hello',
      status: 'active',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    await process_.store.updateHead(created.id, 'm1');
    await process_.stop();
    process_ = undefined;

    process_ = await LegionProcess.start(workspaceRoot);
    expect(await process_.store.exists(created.id)).toBe(true);
    const loaded = await process_.store.load(created.id);
    expect(loaded?.messages['m1'].content).toBe('hello');
    expect(loaded?.activeBranchHead).toBe('m1');

    const gitignore = await readFile(join(workspaceRoot, '.legion', '.gitignore'), 'utf8');
    expect(gitignore).toContain('legion.sqlite3');
  });
});
```

- [ ] **Step 2: Run the integration test**

Run: `npx vitest run packages/runtime/src/LegionProcess.sqlite.integration.test.ts`
Expected: PASS. If the native `better-sqlite3` module is missing, run `npm install` first.

- [ ] **Step 3: Commit**

```bash
git add packages/runtime/src/LegionProcess.sqlite.integration.test.ts
git commit -m "test(runtime): verify SQLite backend across restarts"
```

---

### Task 14: Documentation

**Files:**

- Modify: `README.md`
- Modify: `docs/legion-v2-greenfield-spec.md`

**Interfaces:**

- No code interfaces; documents the new configuration and commands.

- [ ] **Step 1: Add the storage configuration example to `README.md`**

In the `### Configuration` section, after the existing `.legion/config.json` example, add:

````markdown
Storage defaults to files under `.legion/`. To run against SQLite, opt in with:

```json
{
  "version": "2",
  "storage": {
    "backend": "sql",
    "sql": {
      "client": "better-sqlite3",
      "connection": { "filename": ".legion/legion.sqlite3" },
      "migrations": { "auto": true }
    }
  }
}
```
````

The database file is gitignored automatically. Run `legion db migrate` to apply
migrations manually, and `legion db import` once to copy an existing file-backed
workspace into SQL. `legion db import --force` replaces a non-empty database.

- [ ] **Step 2: Add the environment variable to the README table**

Add a row to the environment variables table:

```markdown
| `LEGION_DATABASE_URL` | Overrides `storage.sql.connection` when using the SQL backend. |
```

- [ ] **Step 3: Update the greenfield spec storage section**

In `docs/legion-v2-greenfield-spec.md` §10, after the `ConversationStore` interface, add:

```markdown
Default: `FileConversationStore` — one JSON file per conversation at
`.legion/conversations/<id>.json`. When `storage.backend` is `"sql"`, the runtime
uses `SqlConversationStore`, which stores normalized conversation rows in SQL and
implements the same interface, including `mutate`, `list`, `listByParent`, and
recursive `delete`.
```

In §11, extend the `StorageConfig` snippet:

```ts
interface SqlStorageConfig {
  client?: 'better-sqlite3' | 'sqlite3' | 'pg' | 'mysql2';
  connection?: string | { filename?: string; [key: string]: unknown };
  migrations?: { auto?: boolean };
}

interface StorageConfig {
  backend?: 'file' | 'memory' | 'sql';
  sql?: SqlStorageConfig;
}
```

- [ ] **Step 4: Run the formatter on the docs**

Run: `npx prettier --check README.md docs/legion-v2-greenfield-spec.md docs/superpowers/plans/2026-12-10-sql-storage.md`
Expected: PASS. If it fails, run `npx prettier --write` on the listed files.

- [ ] **Step 5: Commit**

```bash
git add README.md docs/legion-v2-greenfield-spec.md \
  docs/superpowers/plans/2026-12-10-sql-storage.md
git commit -m "docs: document SQL storage configuration"
```

---

### Task 15: Full verification gate

**Files:**

- No new files; fix any failures found.

**Interfaces:**

- No interfaces.

- [ ] **Step 1: Run the formatter check**

Run: `npm run format:check`
Expected: PASS. If it fails, run `npm run format` and commit the formatting changes.

- [ ] **Step 2: Run the typecheck**

Run: `npm run typecheck`
Expected: PASS. Fix any type errors in the files above.

- [ ] **Step 3: Run the full test suite**

Run: `npm test`
Expected: PASS, including the existing file-backed tests, the new contract suites, the SQLite unit tests, and the SQLite integration test.

- [ ] **Step 4: Re-run the SQLite-focused suites if the full suite is slow**

Run:

```bash
npx vitest run \
  packages/core/src/storage/Storage.contract.test.ts \
  packages/core/src/storage/sql/Database.test.ts \
  packages/core/src/storage/sql/SqlStorage.test.ts \
  packages/core/src/storage/sql/Import.test.ts \
  packages/core/src/storage/Backend.test.ts \
  packages/core/src/conversation/ConversationStore.contract.test.ts \
  packages/core/src/conversation/SqlConversationStore.test.ts \
  packages/runtime/src/config.test.ts \
  packages/runtime/src/cli/db.test.ts \
  packages/runtime/src/LegionProcess.sqlite.integration.test.ts
```

Expected: PASS.

- [ ] **Step 5: Commit any fixes**

```bash
git add -A
git commit -m "test: verify SQL storage backend"
```

---

## Self-Review

**Spec coverage**

- Backend factory: Task 8.
- Config types and defaults: Task 1, Task 8.
- Runtime wiring and `EventBus` ordering: Task 11.
- CLI `db migrate` / `db import`: Task 12.
- Schema and dialect-neutral types: Task 2.
- `ConversationStore` round-trip, mutate, list, delete: Tasks 4–7.
- Generic SQL KV: Task 3.
- Migrations, auto-run, opt-out, lifecycle: Tasks 2, 8, 11.
- One-time import and `--force`: Task 9.
- Errors and fail-closed startup: Tasks 2, 8, 9.
- Contract suites for file, memory, SQLite: Tasks 3, 7.
- Parity and `UsageQuery`: Task 6.
- Round-trip tests: Tasks 4, 6, 7, 9.
- Integration test: Task 13.
- Docs and rollout: Task 14.
- Gate: Task 15.

**Placeholder scan**

- No "TBD"/"TODO" markers.
- Every code step contains code.
- Every test step names the exact command and expected result.
- Task 10 removes the old `workspaceConfig` / `localRouting` / `mergedConfig` destructuring and replaces it with `loadMergedConfig`; `localConfig.routing` remains available for `workspaceRouting`.

**Type consistency**

- `createBackend` returns `StorageBackend` with `storage`, `conversationStore`, `close`.
- `SqlConversationStore` implements every `ConversationStore` method: `create`, `load`, `mutate`, `appendMessage`, `updateMessage`, `updateHead`, `list`, `listByParent`, `delete`, `exists`, plus `importConversation`.
- `StorageHandle` and `ConversationStoreHandle` are used consistently by the contract runners.
- `parseConversationTimestampMs` is defined in Task 1 and consumed in Task 6.
- `messageFields` excludes `seq`; `messageToRow` adds it. Updates use `messageFields`, inserts use `messageToRow`.
- `rowToMetadata` returns `ConversationEventMetadata`; `list` spreads it and overrides `title`, `resolvedTitle`, `sharedTitle`, `messageCount`, matching `FileConversationStore`.
- `ImportOptions` uses `databaseFilename`; Task 12 passes `filename` from `createDatabase` under that key.

**Known follow-ups (out of scope)**

- PostgreSQL/MySQL drivers.
- SQL-side `UsageQuery` aggregation.
- Cross-process locks and cache invalidation for multi-instance deployments.
- Reverse import (SQL to file).
