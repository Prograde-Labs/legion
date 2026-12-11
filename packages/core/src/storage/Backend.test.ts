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
