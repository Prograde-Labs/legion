import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { BOOTSTRAP_OPERATOR_ID } from '@legion-collective/core';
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
    const definitions = join(workspaceRoot, '.legion/workspaces/definitions');
    await mkdir(definitions, { recursive: true });
    await mkdir(join(workspaceRoot, 'team'));
    await writeFile(join(workspaceRoot, 'marker.txt'), 'collective marker');
    await writeFile(join(workspaceRoot, 'team/marker.txt'), 'team marker');
    await writeFile(
      join(definitions, 'team.json'),
      JSON.stringify({
        id: 'team',
        name: 'Team',
        lifecycle: 'persistent',
        spec: { path: 'team' },
        providers: { local: {} },
        defaultProvider: 'local',
      }),
    );

    process_ = await LegionProcess.start(workspaceRoot);
    const operator = process_.collective.getOrThrow('operator');
    await process_.collective.update('operator', {
      tools: { ...operator.tools, set_workspace: 'auto', file_read: 'auto' },
    });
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
    const set = await process_.connectorContext.callTool(
      'operator',
      'set_workspace',
      { workspace: 'team' },
      { conversationId: created.id },
    );
    expect(set.result).toMatchObject({
      status: 'success',
      data: { workspace: expect.stringMatching(/^ws-/) },
    });
    await process_.stop();
    process_ = undefined;

    process_ = await LegionProcess.start(workspaceRoot);
    expect(await process_.store.exists(created.id)).toBe(true);
    const loaded = await process_.store.load(created.id);
    expect(loaded?.messages['m1'].content).toBe('hello');
    expect(loaded?.activeBranchHead).toBe('m1');
    const read = (conversationId: string, workspace?: string) =>
      process_!.connectorContext.callTool(
        'operator',
        'file_read',
        { path: 'marker.txt', workspace },
        { conversationId },
      );
    expect((await read(created.id)).result.content).toContain('team marker');
    expect((await read(created.id, 'collective-local')).result.content).toContain(
      'collective marker',
    );
    expect((await read('')).result.content).toContain('collective marker');
    await process_.store.mutate(created.id, (conversation) => ({
      ...conversation,
      workspaceByParticipant: { operator: 'missing-instance' },
    }));
    expect((await read(created.id)).result.error).toContain('missing-instance');
    const clear = await process_.connectorContext.callTool(
      'operator',
      'set_workspace',
      { workspace: null },
      { conversationId: created.id },
    );
    expect(clear.result.status).toBe('success');
    expect((await read(created.id)).result.content).toContain('collective marker');

    const gitignore = await readFile(join(workspaceRoot, '.legion', '.gitignore'), 'utf8');
    expect(gitignore).toContain('legion.sqlite3');
  });

  it('keeps the file operator credential when seeding an empty SQL collective', async () => {
    const root = join(workspaceRoot, '.legion');
    await mkdir(root);
    await writeFile(
      join(root, 'config.json'),
      JSON.stringify({ version: '2', server: { port: 0 } }),
    );
    process_ = await LegionProcess.start(workspaceRoot);
    await process_.stop();
    process_ = undefined;
    process.env.LEGION_BOOTSTRAP_PASSWORD = 'replacement';
    await writeFile(
      join(root, 'config.local.json'),
      JSON.stringify({ storage: { backend: 'sql' } }),
    );
    process_ = await LegionProcess.start(workspaceRoot);
    expect(process_.collective.get(BOOTSTRAP_OPERATOR_ID)).toBeTruthy();
    expect(await process_.credentials.verify(BOOTSTRAP_OPERATOR_ID, 'test-password')).toBe(true);
  });

  it('closes the migrated SQLite database if startup subsequently fails', async () => {
    const root = join(workspaceRoot, '.legion');
    await mkdir(root);
    await writeFile(
      join(root, 'config.json'),
      JSON.stringify({ version: '2', storage: { backend: 'sql' } }),
    );
    await writeFile(join(root, 'credentials.json'), '{');
    await expect(LegionProcess.start(workspaceRoot)).rejects.toThrow();
    await access(join(root, 'legion.sqlite3'));
    await expect(access(join(root, 'legion.sqlite3-wal'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
