import type { Knex } from 'knex';

export interface Migration {
  name: string;
  up(knex: Knex): Promise<void>;
  down(knex: Knex): Promise<void>;
}

export const migrations: Migration[] = [
  {
    name: '001-initial-schema',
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
  {
    name: '002-conversation-message-key',
    async up(db) {
      await db.schema.alterTable('messages', (t) => {
        t.dropPrimary();
        t.primary(['conversation_id', 'id']);
      });
    },
    async down(db) {
      await db.schema.alterTable('messages', (t) => {
        t.dropPrimary();
        t.primary(['id']);
      });
    },
  },
  {
    name: '003-conversation-workspaces',
    async up(db) {
      await db.schema.alterTable('conversations', (t) => {
        t.text('workspace_by_participant_json');
      });
    },
    async down(db) {
      await db.schema.alterTable('conversations', (t) => {
        t.dropColumn('workspace_by_participant_json');
      });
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
  if (!auto) {
    const [, pending] = await db.migrate.list({ migrationSource });
    if (pending.length > 0) {
      throw new Error('Database schema is not current. Run `legion db migrate`.');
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
