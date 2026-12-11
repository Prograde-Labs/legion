# SQL Storage Backend Design

**Date:** 2026-12-10
**Status:** Draft for review
**Scope:** First cut — SQLite via knex, normalized conversations, generic SQL KV
**Related:** `docs/legion-v2-greenfield-spec.md` §10 Storage Interfaces, §11 Config Schema

## Summary

Legion currently stores all workspace state as files under `.legion/`, with a small
key/value `Storage` abstraction and a document-oriented `ConversationStore`. This design
adds an opt-in SQL backend, using knex for schema migrations and query building, so a
deployable Legion can run against a real database. The file backend remains the default
and is unchanged.

The first cut wires SQLite (`better-sqlite3`), keeps the `Storage` and
`ConversationStore` interfaces stable, normalizes conversations into relational tables,
and places the remaining key/value state in a single `storage` table. The schema and
knex usage are dialect-neutral so PostgreSQL and MySQL can be added later without
reworking callers.

## Goals

- Let operators choose a SQL backend through workspace configuration.
- Make conversation listing indexed and query-driven instead of reading every JSON file.
- Put participants, process metadata, pending approvals, and service namespaces in SQL
  through the existing `Storage` interface.
- Use knex for migrations and queries across dialects.
- Keep the file backend as the default for development and small deployments.
- Preserve existing `ConversationStore` semantics and persisted data shape exactly.

## Non-goals

- Full multi-instance correctness (DB-level locks, cache invalidation, cross-process
  router locks). The SQL layer enables it; the coordination work is a follow-up.
- Moving credentials or participant secrets into SQL.
- Moving process stdout/stderr bytes into SQL.
- SQL-side usage aggregation. `UsageQuery` continues to load conversations and scan
  messages in this cut.
- PostgreSQL or MySQL drivers. The schema and queries are dialect-neutral; only
  `better-sqlite3` is wired.
- Dual-write or automatic import. Import is an explicit one-time command.

## Current State

- `Storage` (`packages/core/src/storage/Storage.ts`) is a key/value interface:
  `read`, `write`, `delete`, `exists`, `list`, `readJson`, `writeJson`, `withLock`,
  `scope`.
- `FileStorage` maps keys to files under `.legion/`; `MemoryStorage` backs tests.
- `ConversationStore` (`packages/core/src/conversation/ConversationStore.ts`) is
  document-oriented: `create`, `load`, `mutate`, `appendMessage`, `updateMessage`,
  `updateHead`, `list`, `listByParent`, `delete`, `exists`.
- `FileConversationStore` stores one JSON document per conversation at
  `conversations/<id>.json`. `list()` reads every file and filters in memory.
- `StorageConfig` exists in `packages/types/src/config.ts` with
  `backend?: 'file' | 'memory'`, but `LegionProcess.start()` hardcodes
  `new FileStorage(legionRoot)`. The config field is currently unused.
- Other state uses the same KV store: participants
  (`collective/participants/<id>.json`), process metadata
  (`processes/<id>/meta.json`), pending approvals
  (`pending-approvals/registry.json`), and service namespaces (`services/<id>/...`).
- Credentials (`credentials.json`), secrets (`secrets/secrets.json`), system providers under
  `~/.config/legion`, and process output bytes are separate.

## Decisions

1. **Backend:** add `backend: "sql"` alongside `file` and `memory`.
2. **First-cut scope:** SQL conversations plus generic SQL KV. Credentials and secrets
   stay file-backed.
3. **Dialects:** dialect-neutral schema and queries; only `better-sqlite3` wired.
4. **Migrations:** knex migrator, auto-run by default, opt-out via config; explicit CLI
   command available.
5. **Existing state:** one-time `legion db import` command; no automatic import.
6. **Interface:** keep `ConversationStore` stable; implement SQL by diffing documents.
7. **Driver:** `better-sqlite3`.

## Architecture

### Backend factory

Add `packages/core/src/storage/Backend.ts`:

```ts
export interface StorageBackend {
  storage: Storage;
  conversationStore: ConversationStore;
  close(): Promise<void>;
}

export interface CreateBackendOptions {
  config?: StorageConfig;
  workspaceRoot: string; // launch root
  legionRoot: string; // resolved `.legion/` path
  eventBus: EventBus;
  fileStorage: Storage; // always available for credentials/secrets
}

export async function createBackend(options: CreateBackendOptions): Promise<StorageBackend>;
```

Behavior:

- `backend: "file"` (default): `storage = fileStorage`,
  `conversationStore = new FileConversationStore(fileStorage, eventBus)`, `close` no-op.
- `backend: "memory"`: `storage = new MemoryStorage()`,
  `conversationStore = new FileConversationStore(storage, eventBus)`, `close` no-op.
- `backend: "sql"`: build knex, run or verify migrations, return `SqlStorage` and
  `SqlConversationStore`; `close` destroys the knex instance.

`LegionProcess.start()` creates the `EventBus` before the backend, calls
`createBackend()`, and uses the returned stores. It keeps a `fileStorage` instance for
`FileCredentialStore` and `FileSecretStore`.

### Configuration

Extend `packages/types/src/config.ts`:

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

Workspace example:

```jsonc
{
  "storage": {
    "backend": "sql",
    "sql": {
      "client": "better-sqlite3",
      "connection": { "filename": ".legion/legion.sqlite3" },
      "migrations": { "auto": true },
    },
  },
}
```

Rules:

- `backend` defaults to `file`.
- For `backend: "sql"`, `client` defaults to `better-sqlite3` and `connection`
  defaults to `{ filename: ".legion/legion.sqlite3" }`. A string `connection` for
  SQLite is treated as `{ filename: connection }`.
- Relative SQLite filenames resolve against `workspaceRoot`; the default is
  `<workspaceRoot>/.legion/legion.sqlite3`.
- `LEGION_DATABASE_URL` overrides `storage.sql.connection` when set. `client` must
  still be configured explicitly for server databases.
- `migrations.auto` defaults to `true`.
- Any client other than `better-sqlite3` fails fast with a clear "not yet supported"
  error in this cut.
- Configuration is merged from workspace `config.json` and `config.local.json` as today.
  Startup and both `db` commands add the SQLite filename and sidecars to
  `.legion/.gitignore` when the database is under `.legion/`.

### Runtime wiring

- `Collective.load(storage)` uses the selected `Storage`.
- `PendingApprovalRegistry.load(storage)` uses the selected `Storage`.
- `ProcessManager({ storage, ... })` uses the selected `Storage`.
- `ServiceManager` and service namespaces use the selected `Storage`.
- `FileCredentialStore` and `FileSecretStore` always use `fileStorage` (and
  `fileStorage.scope('secrets')` for secrets).
- `SystemProviderStore` continues to use `new FileStorage(systemConfigDir)`.
- `LegionProcess.stop()` calls `backend.close()` after runtimes and connectors drain.

### CLI

`packages/runtime/bin/legion.js` gains subcommands while preserving `legion [workspace]`:

```bash
legion db migrate [--workspace <path>]
legion db import  [--workspace <path>] [--force]
```

- Workspace resolution: `--workspace` > `LEGION_WORKSPACE` > current directory.
- Both commands require `storage.backend = "sql"` and fail with a clear message
  otherwise.
- `db migrate` builds the SQL backend and runs `knex.migrate.latest()`.
- `db import` runs `latest` first, verifies the schema is current, then imports.
- Config loading is extracted from `LegionProcess.ts` into
  `packages/runtime/src/config.ts` so the CLI and runtime share it.

## SQL Schema

All tables use portable types: `varchar`/`text`, `bigint`, `double`, `boolean`.
JSON is stored as text. No arrays, enums, JSONB, or dialect-specific types.

### `storage`

| Column       | Type            | Notes                       |
| ------------ | --------------- | --------------------------- |
| `key`        | varchar(512) PK | Full logical storage key    |
| `value`      | text NOT NULL   | Raw string value            |
| `updated_at` | text            | ISO timestamp of last write |

### `conversations`

| Column                   | Type                  | Notes                                      |
| ------------------------ | --------------------- | ------------------------------------------ |
| `id`                     | varchar(255) PK       | Conversation id                            |
| `schema_version`         | varchar(32) NOT NULL  | Conversation schema version (`2.0`)        |
| `created_at`             | text NOT NULL         | ISO timestamp                              |
| `updated_at`             | text NOT NULL         | ISO timestamp                              |
| `updated_at_ms`          | bigint NOT NULL       | Epoch milliseconds for indexed filtering   |
| `title`                  | text                  | Shared title, nullable                     |
| `status`                 | varchar(32)           | Nullable; exact stored status              |
| `status_effective`       | varchar(32) NOT NULL  | `status ?? 'active'`, for indexed queries  |
| `active_branch_head`     | varchar(255) NOT NULL | Message id; empty string for an empty tree |
| `parent_conversation_id` | varchar(255)          | Nullable                                   |
| `parent_tool_call_id`    | varchar(255)          | Nullable                                   |
| `origin_json`            | text                  | Nullable; exact JSON                       |
| `titles_json`            | text                  | Nullable; exact JSON map                   |
| `tags_json`              | text                  | Nullable; exact JSON array                 |
| `middleware_state_json`  | text                  | Nullable; exact JSON                       |

Indexes:

- `(status_effective, updated_at_ms)` — list filtering and ordering.
- `(parent_conversation_id)` — sub-thread queries and recursive delete.

### `conversation_tags`

| Column            | Type         |
| ----------------- | ------------ |
| `conversation_id` | varchar(255) |
| `tag`             | varchar(255) |

Composite primary key `(conversation_id, tag)`, FK to `conversations.id` with
`ON DELETE CASCADE`, index `(tag, conversation_id)`.

### `conversation_participants`

| Column            | Type            |
| ----------------- | --------------- |
| `conversation_id` | varchar(255)    |
| `participant_id`  | varchar(255)    |
| `first_seq`       | bigint NOT NULL |

Composite primary key `(conversation_id, participant_id)`, FK to `conversations.id`
with `ON DELETE CASCADE`, index `(participant_id, conversation_id)`.

`first_seq` preserves the participant ordering produced by today's
`getConversationParticipants()` Set: iterate messages in `seq` order, add the sender
before the recipient, and keep the first occurrence.

### `messages`

| Column              | Type                  | Notes                            |
| ------------------- | --------------------- | -------------------------------- |
| `id`                | varchar(255) NOT NULL | Message map key within its owner |
| `conversation_id`   | varchar(255) NOT NULL | FK, `ON DELETE CASCADE`          |
| `seq`               | bigint NOT NULL       | Per-conversation insertion order |
| `parent_id`         | varchar(255)          | Nullable                         |
| `sender_id`         | varchar(255) NOT NULL |                                  |
| `recipient_id`      | varchar(255) NOT NULL |                                  |
| `reply_to`          | varchar(255)          | Nullable                         |
| `role`              | varchar(16) NOT NULL  | `user` / `assistant`             |
| `content`           | text NOT NULL         |                                  |
| `reasoning`         | text                  | Nullable                         |
| `type`              | varchar(16)           | Nullable; `NULL` means absent    |
| `status`            | varchar(32) NOT NULL  | `active` / `superseded` / ...    |
| `timestamp`         | text NOT NULL         | ISO timestamp                    |
| `timestamp_ms`      | bigint NOT NULL       | Epoch milliseconds               |
| `internal`          | boolean               | Nullable; SQLite returns 0/1     |
| `edit_of`           | varchar(255)          | Nullable                         |
| `superseded_by`     | varchar(255)          | Nullable                         |
| `pruned_at`         | text                  | Nullable                         |
| `pruned_by`         | varchar(255)          | Nullable                         |
| `compacts_json`     | text                  | Nullable; exact JSON array       |
| `tool_calls_json`   | text                  | Nullable; exact JSON             |
| `tool_results_json` | text                  | Nullable; exact JSON             |
| `usage_input`       | bigint                | Nullable                         |
| `usage_output`      | bigint                | Nullable                         |
| `usage_reasoning`   | bigint                | Nullable                         |
| `usage_cache_read`  | bigint                | Nullable                         |
| `usage_cache_write` | bigint                | Nullable                         |
| `usage_cost`        | double                | Nullable                         |
| `usage_model_id`    | varchar(255)          | Nullable; presence marks usage   |
| `usage_provider_id` | varchar(255)          | Nullable                         |

Indexes:

- Primary key `(conversation_id, id)`. Embedded identity must match the document
  owner and map key when importing or mutating.
- Unique `(conversation_id, seq)` — deterministic message assembly and ordering.
- `(conversation_id, timestamp_ms)` — future usage/query work.

Required `ConversationData` and `MessageData` fields are `NOT NULL`; optional fields
are nullable. Timestamp millisecond columns are derived with `Date.parse()`; imported
documents with unparseable timestamps fall back to `0` (all Legion-generated
timestamps are valid ISO 8601).

`seq` is assigned by the store, not by the database: on insert it is
`MAX(seq) + 1` within the conversation; on import it follows the source
`messages` object order. This avoids dialect-specific auto-increment
non-primary-key columns.

## ConversationStore Behavior

`SqlConversationStore` implements the existing `ConversationStore` interface. It takes
the knex instance and the `EventBus`.

### Round-trip mapping

- Optional conversation fields (`title`, `status`, `origin`, `titles`, `tags`,
  `middlewareState`, `parentConversationId`, `parentToolCallId`) are `NULL` when
  absent and omitted on load. `status_effective` is derived on write from
  `status ?? 'active'` and is not loaded into the document.
- `tags_json` preserves the exact array, including `[]`, while the
  `conversation_tags` rows drive filtering. `titles_json`, `origin_json`, and
  `middleware_state_json` preserve arbitrary JSON exactly.
- Optional message fields are `NULL` when absent and omitted on load. `compacts`,
  `toolCalls`, and `toolResults` are JSON text. `usage` is reconstructed when
  `usage_model_id` is non-null.
- `internal` is read as `Boolean(row.internal)` when non-null.
- Messages load ordered by `seq`, preserving the original map order.
- `schemaVersion` is stored and loaded.

### `create`

Under an in-process lock on the parent conversation id when `parentConversationId` is
set, and in one transaction:

1. If `parentConversationId` is set, verify the parent row exists; otherwise throw
   `ConversationNotFoundError`.
2. Insert the conversation row with `createdAt`/`updatedAt` set to now.
3. Insert initial messages in `Object.keys(data.messages)` order, assigning `seq`
   from 1.
4. Replace tags rows from `data.tags` and participants rows computed from the messages.
5. Emit `conversation:created` with the same metadata as `FileConversationStore`.
6. Return a structured clone of the persisted document.

### `load`

In one read snapshot, query the conversation row, then messages ordered by `seq`. Parse JSON fields, rebuild
the `messages` map, and return `ConversationData`. Return `null` if the row is absent.

### `mutate`

Under an in-process keyed lock:

1. Load the current document.
2. Check `expectedActiveBranchHead` if provided.
3. Release the read transaction and run the callback on a clone; reject id or origin changes.
4. Open a write transaction, reload and revalidate the snapshot and head guard.
   If the candidate is unchanged, return `changed: false`; otherwise check the abort signal.
5. Set `updatedAt` to now and update `updated_at_ms`.
6. Diff and persist:
   - Update the conversation row's scalar and JSON columns.
   - Replace `conversation_tags` rows.
   - Diff messages by id: insert new messages with `seq = MAX(seq) + 1` (in callback
     iteration order), update changed rows, delete removed rows.
   - Recompute `conversation_participants` from all messages in `seq` order.
7. After commit, emit `conversation:updated` when `getConversationEventMetadata` differs.
8. Return `{ before, after, changed }`.

`appendMessage`, `updateMessage`, and `updateHead` continue to delegate to `mutate`, so
callers and semantics are unchanged. `delete` uses one transaction and recursively
removes descendants via `parent_conversation_id`; FK cascades remove messages, tags,
and participants. `listByParent` queries by parent id and loads each document.
`exists` is a `SELECT 1`.

### `list`

A single read snapshot containing an indexed query plus batched metadata:

- Status: `status_effective` compared to the requested status; `all` skips the
  condition.
- `includeSubThreads`: `parent_conversation_id IS NULL` unless true.
- `since`: an empty string means no filter. Validate non-empty values with the
  strict ISO parser; use `updated_at_ms` to select candidates and the file
  store's exact timestamp comparison to resolve fractional seconds. An
  unparseable non-empty value returns `[]`.
- Tags: one `EXISTS` per requested tag (AND semantics).
- Participant: `EXISTS` in `conversation_participants`.

Matched conversations are ordered by `updated_at_ms DESC, id ASC` for determinism.
`messageCount` comes from a grouped count; participants come from
`conversation_participants` ordered by `first_seq`. Metadata is built with the same
`getConversationEventMetadata` and `resolveConversationTitle` helpers as the file
store.

## Generic Storage Behavior

`SqlStorage` implements `Storage` over the `storage` table:

- `read` / `write` / `delete` / `exists` map to row operations. `write` is an upsert
  on `key` and sets `updated_at`.
- `list(prefix)` strips a trailing `/`, selects keys under the prefix, and returns the
  first path segment after the prefix, matching `FileStorage` and `MemoryStorage`
  non-recursive semantics. The prefix is escaped for `LIKE` (`%`, `_`, `\`) with an
  explicit `ESCAPE` clause.
- `scope(prefix)` joins the prefix and returns a new `SqlStorage`.
- `withLock` uses the same in-process keyed-lock helper as the file store, keyed by the
  full logical key.
- `readJson` and `writeJson` parse/stringify with the same pretty-printing as the file
  store.

## Migrations and Lifecycle

### Migrator

Use knex's migrator with an in-code migration source in
`packages/core/src/storage/sql/Migrations.ts`: an ordered list of
`{ name, up(knex), down(knex) }`. This avoids ESM and compiled-directory resolution
problems. Knex owns `knex_migrations` and `knex_migrations_lock`.

The first migration, `001-initial-schema`, creates the tables and initial indexes.
`002-conversation-message-key` upgrades existing rows to the per-document primary key.
Migrations are forward-only in normal operation; `down` exists for dev/test rollback.

### Startup

For `backend: "sql"`:

1. Build the knex instance.
2. For SQLite: create the parent directory, set `useNullAsDefault: true`,
   `journal_mode = WAL`, `busy_timeout = 5000`, and `foreign_keys = ON`; use a
   single-connection pool (`min: 1`, `max: 1`) to avoid lock contention.
3. If `migrations.auto` is true, run `knex.migrate.latest({ migrationSource })` and
   log applied names.
4. If auto is false, call `knex.migrate.list()`; if anything is pending, fail with a
   clear message to run `legion db migrate`.
5. Construct `SqlStorage` and `SqlConversationStore` only after the schema is current.

Any connection or migration failure aborts startup before the collective loads.
`backend.close()` destroys the knex instance on shutdown.

### CLI

- `legion db migrate` runs `latest` regardless of the auto flag.
- `legion db import` runs `latest`, verifies the schema, then imports.
- Both use the shared config loader and workspace resolution described above.

## Import

`legion db import` copies an existing `.legion/` workspace into SQL:

- Source: `FileStorage` rooted at `.legion/` and `FileConversationStore` over it.
- Target: `SqlStorage` and `SqlConversationStore`.

Steps:

1. Build the SQL backend and run migrations.
2. Check emptiness: no conversations and no storage rows. If non-empty, abort unless
   `--force`.
3. With `--force`, delete rows from `messages`, `conversation_tags`,
   `conversation_participants`, `conversations`, and `storage` in FK-safe order.
4. Recursively walk the file KV tree, skipping `conversations/`, `credentials.json`,
   `secrets/`, legacy `secrets.json`, `processes/<id>/output.log`, `config.json`,
   `config.local.json`, `.gitignore`, and the SQLite
   database file plus its `-wal`/`-shm` sidecars. An entry whose `list()` throws
   `ENOTDIR` is treated as a file and copied. Copy each remaining key/value,
   including `processes/<id>/meta.json`, into `storage`.
5. List `conversations/`, load each document, and insert it through
   `SqlConversationStore.importConversation(data)`, preserving id, timestamps,
   messages, and message order.
6. Report imported key and conversation counts.

Import is one-way in this cut. The original workspace files remain, so rolling back to
`backend: "file"` is safe.

## Error Handling

- Invalid config (unknown backend, unsupported client, malformed connection) fails
  before any state is touched.
- Connection and migration failures abort startup and close the knex instance.
- Store operations translate missing rows to `ConversationNotFoundError`; guard and
  immutability errors keep their current messages.
- Mutations and imports roll back on failure.
- SQLite `SQLITE_BUSY` is mitigated by WAL and `busy_timeout`; if it surfaces, it
  propagates as a normal error.
- An invalid `since` filter returns `[]`, matching `FileConversationStore`.
- Import aborts on a non-empty database unless `--force`; failures leave the target
  unchanged.

## Testing

- **Contract suites:** run the same `Storage` tests (read/write/delete/exists/
  non-recursive list/scope/JSON/locks) and `ConversationStore` tests
  (create/load/append/update/head/mutate/list/delete cascade/listByParent/exists)
  against file, memory, and SQLite backends.
- **Parity:** identical `list()` results across filter combinations and identical
  `UsageQuery` output versus the file store.
- **Round-trip:** every optional field, `[]` vs absent tags, message ordering, and
  large tool-call/usage payloads.
- **Migrations:** fresh migrate, idempotent second run, pending detection with auto
  off, and import with/without `--force`.
- **Integration:** one `LegionProcess.start()` test with a temp workspace and SQLite
  config; existing file-backed tests remain unchanged.
- **Gate:** `npm run format:check`, `npm run typecheck`, `npm test`.

## Rollout and Compatibility

- `file` remains the default; existing `.legion/` workspaces are unchanged.
- SQL is opt-in through `storage.backend`.
- Import is one-way; no dual-write. Rollback is switching back to `file`.
- The SQLite file lives under `.legion/` and is gitignored; Docker needs no change
  beyond the existing `/data` volume.
- Update `README.md` configuration docs, the `.legion/` layout note, and the
  greenfield spec's storage section.

## Risks and Future Work

- **Diffing `mutate()`** is the subtle part; parity tests are the guard.
- **Native dependency:** `better-sqlite3` adds a build/prebuilt dependency. Docker
  already installs `python3`, `make`, and `g++` for `node-pty`.
- **Large conversations** mean larger transactions; acceptable for this cut.
- **Multi-instance:** needs DB-level locks, cache invalidation for `Collective`, and
  cross-process router locks. The shared SQL store is the foundation.
- **Future:** PostgreSQL/MySQL drivers, SQL usage aggregation, credentials/secrets in
  SQL, reverse import (SQL to file), and typed repositories for participants,
  processes, and approvals.

## Acceptance Criteria

- File and memory backends behave exactly as today; existing tests pass.
- `storage.backend = "sql"` starts Legion against SQLite, applies migrations, and
  serves conversations and KV state.
- `list()` returns the same metadata and membership as `FileConversationStore` for all
  filter combinations.
- `mutate()` preserves branch guards, immutability checks, event emission, and
  before/after semantics.
- Import produces documents that deep-equal the source on `load()`.
- Auto-migrations run by default; `migrations.auto = false` fails startup with clear
  instructions when pending migrations exist.
- `npm run format:check`, `npm run typecheck`, and `npm test` pass.

## File Map

| Area              | Files                                                              |
| ----------------- | ------------------------------------------------------------------ |
| Types             | `packages/types/src/config.ts`                                     |
| Backend           | `packages/core/src/storage/Backend.ts`                             |
| SQL database      | `packages/core/src/storage/sql/Database.ts`                        |
| SQL migrations    | `packages/core/src/storage/sql/Migrations.ts`                      |
| SQL KV            | `packages/core/src/storage/sql/SqlStorage.ts`                      |
| SQL conversations | `packages/core/src/conversation/SqlConversationStore.ts`           |
| Import            | `packages/core/src/storage/sql/Import.ts`                          |
| Runtime wiring    | `packages/runtime/src/LegionProcess.ts`                            |
| Config loader     | `packages/runtime/src/config.ts`                                   |
| CLI               | `packages/runtime/src/cli/db.ts`, `packages/runtime/bin/legion.js` |
| Dependencies      | `packages/core/package.json`, root `package-lock.json`             |
| Tests             | Colocated `*.test.ts` files; shared contract helpers               |
| Docs              | `README.md`, `docs/legion-v2-greenfield-spec.md`                   |
