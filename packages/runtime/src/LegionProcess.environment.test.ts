import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '@legion-collective/core';
import { LegionProcess } from './LegionProcess.js';

describe('LegionProcess environment resolution', () => {
  let workspaceRoot: string;
  let homeRoot: string;
  let process_: LegionProcess | undefined;
  let originalHome: string | undefined;
  let originalBootstrapPassword: string | undefined;
  let originalLegionEnv: string | undefined;

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'legion-env-workspace-'));
    homeRoot = await mkdtemp(join(tmpdir(), 'legion-env-home-'));
    originalHome = process.env['HOME'];
    originalBootstrapPassword = process.env['LEGION_BOOTSTRAP_PASSWORD'];
    originalLegionEnv = process.env['LEGION_ENV'];
    process.env['HOME'] = homeRoot;
    process.env['LEGION_BOOTSTRAP_PASSWORD'] = 'test-password';
    delete process.env['LEGION_ENV'];

    await mkdir(join(workspaceRoot, '.legion', 'collective', 'participants'), {
      recursive: true,
    });
    await writeFile(
      join(workspaceRoot, '.legion', 'config.json'),
      JSON.stringify({
        version: '2',
        server: { port: 0, host: '127.0.0.1' },
        environments: ['dev', 'prod'],
        logging: { level: 'info' },
        connectors: [{ name: 'web' }],
        mcpServers: [],
      }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'config.dev.json'),
      JSON.stringify({
        logging: { level: 'debug' },
        mcpServers: [{ name: 'playwright', command: 'npx', enabled: false }],
      }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'assistant.json'),
      JSON.stringify({
        id: 'assistant',
        name: 'Assistant',
        type: 'agent',
        status: 'active',
        tools: { communicate: 'auto', file_write: 'auto' },
        systemPrompt: 'Base',
        model: { model: 'gpt-4o' },
        maxIterations: 5,
      }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'assistant.dev.json'),
      JSON.stringify({ tools: { file_write: 'requires_approval' } }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'caretaker-agent.json'),
      JSON.stringify({
        id: 'caretaker-agent',
        name: 'Caretaker',
        type: 'agent',
        status: 'active',
        tools: {},
        systemPrompt: 'Care',
        model: { model: 'gpt-4o' },
        maxIterations: 5,
      }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'caretaker-agent.prod.json'),
      JSON.stringify({ status: 'retired' }),
    );
  });

  it('uses LEGION_HOST instead of the configured loopback host', async () => {
    vi.stubEnv('LEGION_HOST', '0.0.0.0');
    const warn = vi.spyOn(console, 'warn');
    try {
      process_ = await LegionProcess.start(workspaceRoot);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('binding to 0.0.0.0'));
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  afterEach(async () => {
    await process_?.stop();
    process_ = undefined;
    if (originalHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = originalHome;
    if (originalBootstrapPassword === undefined) delete process.env['LEGION_BOOTSTRAP_PASSWORD'];
    else process.env['LEGION_BOOTSTRAP_PASSWORD'] = originalBootstrapPassword;
    if (originalLegionEnv === undefined) delete process.env['LEGION_ENV'];
    else process.env['LEGION_ENV'] = originalLegionEnv;
    vi.restoreAllMocks();
    await rm(workspaceRoot, { recursive: true, force: true });
    await rm(homeRoot, { recursive: true, force: true });
  });

  it('resolves the environment and merges config and participants', async () => {
    const emit = vi.spyOn(EventBus.prototype, 'emit'); // spy
    process_ = await LegionProcess.start(workspaceRoot, { environment: 'dev' });

    expect(process_.environment).toBe('dev');
    expect(process_.config.logging?.level).toBe('debug');
    expect(process_.config.mcpServers).toEqual([
      { name: 'playwright', command: 'npx', enabled: false },
    ]);
    expect(process_.collective.get('assistant')?.tools.file_write).toBe('requires_approval');
    expect(process_.collective.get('caretaker-agent')?.status).toBe('active');
    expect(process_.connectorContext.environment).toBe('dev');
    expect(emit).toHaveBeenCalledWith('process:ready', {
      workspaceRoot,
      environment: 'dev',
    });
  });

  it('refuses direct connector submission to the retired prod caretaker', async () => {
    process_ = await LegionProcess.start(workspaceRoot, { environment: 'prod' });
    const result = await process_.connectorContext.submit({
      senderId: 'assistant',
      recipientId: 'caretaker-agent',
      content: 'hello',
    });
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/retired|not found/i);
  });
  it.each([null, { connectors: [{ name: 'web' }, { name: 'web' }] }, { logging: [] }])(
    'rejects invalid config %j with its path',
    async (overlay) => {
      await writeFile(join(workspaceRoot, '.legion', 'config.dev.json'), JSON.stringify(overlay));
      await expect(LegionProcess.start(workspaceRoot, { environment: 'dev' })).rejects.toThrow(
        /config\.dev\.json/,
      );
    },
  );
  it('boots with an env-only user and writes grants into the patch, not base', async () => {
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'viewer.dev.json'),
      JSON.stringify({ id: 'viewer', name: 'Viewer', type: 'user', status: 'active', tools: {} }),
    );
    process_ = await LegionProcess.start(workspaceRoot, { environment: 'dev' });
    const basePath = join(workspaceRoot, '.legion', 'collective', 'participants', 'viewer.json');
    await expect(readFile(basePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const patch = JSON.parse(
      await readFile(
        join(workspaceRoot, '.legion', 'collective', 'participants', 'viewer.dev.json'),
        'utf8',
      ),
    );
    expect(patch.tools.watch_activity).toBe('auto');
    expect(process_.collective.get('viewer')?.tools.watch_activity).toBe('auto');
  });

  it('derives boot grants from base, not the effective environment patch', async () => {
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'viewer.json'),
      JSON.stringify({ id: 'viewer', name: 'Viewer', type: 'user', status: 'active', tools: {} }),
    );
    await writeFile(
      join(workspaceRoot, '.legion', 'collective', 'participants', 'viewer.dev.json'),
      JSON.stringify({ tools: { file_write: 'requires_approval' } }),
    );
    process_ = await LegionProcess.start(workspaceRoot, { environment: 'dev' });
    const base = JSON.parse(
      await readFile(
        join(workspaceRoot, '.legion', 'collective', 'participants', 'viewer.json'),
        'utf8',
      ),
    );
    expect(base.tools.watch_activity).toBe('auto');
    expect(base.tools.file_write).toBeUndefined();
    const patch = JSON.parse(
      await readFile(
        join(workspaceRoot, '.legion', 'collective', 'participants', 'viewer.dev.json'),
        'utf8',
      ),
    );
    expect(patch).toEqual({ tools: { file_write: 'requires_approval' } });
  });

  it('ignores overlays when no environment is selected', async () => {
    process_ = await LegionProcess.start(workspaceRoot);

    expect(process_.environment).toBeNull();
    expect(process_.config.logging?.level).toBe('info');
    expect(process_.collective.get('assistant')?.tools.file_write).toBe('auto');
    expect(process_.collective.get('caretaker-agent')?.status).toBe('active');
    expect(process_.connectorContext.environment).toBeNull();
  });

  it('uses LEGION_ENV when the option is omitted', async () => {
    process.env['LEGION_ENV'] = 'prod';
    process_ = await LegionProcess.start(workspaceRoot);

    expect(process_.environment).toBe('prod');
    expect(process_.collective.get('caretaker-agent')?.status).toBe('retired');
  });

  it('fails closed for a label outside the allow-list', async () => {
    await expect(LegionProcess.start(workspaceRoot, { environment: 'staging' })).rejects.toThrow(
      /allowed: dev, prod/,
    );
  });

  it('fails with the path for a malformed environment config', async () => {
    await writeFile(join(workspaceRoot, '.legion', 'config.dev.json'), '{ not json');
    await expect(LegionProcess.start(workspaceRoot, { environment: 'dev' })).rejects.toThrow(
      /config\.dev\.json/,
    );
  });
});
