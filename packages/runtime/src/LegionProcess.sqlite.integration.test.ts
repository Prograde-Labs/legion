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
