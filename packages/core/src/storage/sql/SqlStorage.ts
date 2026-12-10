import type { Knex } from 'knex';
import type { Storage } from '../Storage.js';
import { withKeyedLock } from '../keyed-lock.js';

const locksByDatabase = new WeakMap<object, Map<string, Promise<void>>>();

function joinKey(prefix: string, key: string): string {
  if (!prefix) return key;
  return `${prefix.replace(/\/$/, '')}/${key}`;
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
    // SQLite substr() counts code points, not UTF-16 units, so measure the
    // prefix as code points to match keys containing non-BMP characters.
    const query = this.db('storage').select('key');
    const rows = (
      base
        ? await query.whereRaw('substr(??, 1, ?) = ?', ['key', [...base].length + 1, `${base}/`])
        : await query
    ) as Array<{ key: string }>;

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
