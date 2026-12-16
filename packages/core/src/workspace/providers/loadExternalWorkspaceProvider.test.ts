import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { WorkspaceProviderConfig } from '@legion-collective/types';
import { EventBus } from '../../events/EventBus.js';
import { ProcessManager } from '../../process/ProcessManager.js';
import { MemoryStorage } from '../../storage/MemoryStorage.js';
import { WorkspaceValidationError } from '../errors.js';
import { loadExternalWorkspaceProvider } from './loadExternalWorkspaceProvider.js';
import type { WorkspaceProviderModuleContext } from './WorkspaceProviderModule.js';

const CAPABILITIES = `{
  static: false,
  create: true,
  destroy: true,
  start: true,
  stop: true,
  fs: true,
  exec: true,
  interactive: true,
  tty: true,
}`;

function providerBody({
  name = 'context.name',
  kind = 'context.kind',
  open = true,
}: {
  name?: string;
  kind?: string;
  open?: boolean;
} = {}): string {
  return `
  return {
    name: ${name},
    kind: ${kind},
    capabilities: ${CAPABILITIES},
    async create() { return { providerState: {} }; },
    async destroy() {},
    async start() {},
    async stop() {},
    ${open ? "async open() { throw new Error('unused'); }," : ''}
  };`;
}

function syncProviderSource(body = providerBody(), captureContext = false): string {
  return `
export function createProvider(context) {
  ${captureContext ? 'globalThis.__legionProviderContext = context;' : ''}
  ${body}
}`;
}

function asyncProviderSource(): string {
  return syncProviderSource().replace('export function', 'export async function');
}

function capturedContext(): WorkspaceProviderModuleContext | undefined {
  return (globalThis as unknown as { __legionProviderContext?: WorkspaceProviderModuleContext })
    .__legionProviderContext;
}

describe('loadExternalWorkspaceProvider', () => {
  let root: string;
  let processManager: ProcessManager;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-provider-loader-'));
    processManager = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
    (
      globalThis as unknown as { __legionProviderContext?: WorkspaceProviderModuleContext }
    ).__legionProviderContext = undefined;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeFixture(relativePath: string, source: string): Promise<string> {
    const path = join(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, source, 'utf8');
    return path;
  }

  function config(
    module: string | undefined,
    overrides: Partial<WorkspaceProviderConfig> = {},
  ): WorkspaceProviderConfig {
    return {
      name: 'external',
      kind: 'fixture',
      ...(module === undefined ? {} : { module }),
      ...overrides,
    };
  }

  function load(
    module: string | undefined,
    overrides: Partial<WorkspaceProviderConfig> = {},
    eventBus = new EventBus(),
  ) {
    return loadExternalWorkspaceProvider(config(module, overrides), {
      collectiveRoot: root,
      processManager,
      eventBus,
    });
  }

  it('rejects enabled providers without a non-empty module field', async () => {
    for (const module of [undefined, '', '   ', 7 as unknown as string]) {
      await expect(load(module)).rejects.toMatchObject({
        name: 'WorkspaceValidationError',
        message: expect.stringMatching(/workspace provider 'external'.*requires.*module/i),
      });
    }
  });

  it('wraps unresolvable modules with provider/module attribution and a cause', async () => {
    const error = await load('legion-missing-provider-module').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkspaceValidationError);
    expect((error as Error).message).toContain("workspace provider 'external'");
    expect((error as Error).message).toContain("module 'legion-missing-provider-module'");
    expect((error as Error).message).toContain(
      `Cannot resolve module 'legion-missing-provider-module' from workspace '${root}' or Legion installation`,
    );
    const cause = (error as Error).cause as Error;
    expect(cause).toBeInstanceOf(Error);
    expect(cause).toMatchObject({ code: 'MODULE_NOT_FOUND' });
    expect(cause.message).toContain("Cannot find module 'legion-missing-provider-module'");
    expect(cause.message).toContain(join(root, 'package.json'));
    expect((error as Error).message).toContain(cause.message);
  });

  it.each([
    ['{', 'ERR_INVALID_PACKAGE_CONFIG'],
    ['{"exports":{"./other":"./other.js"}}', 'ERR_PACKAGE_PATH_NOT_EXPORTED'],
  ])('does not bypass a broken workspace package (%s)', async (manifest, code) => {
    const path = await writeFixture('node_modules/tar-stream/package.json', manifest);
    const error = await load('tar-stream').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkspaceValidationError);
    const cause = (error as Error).cause as Error;
    expect(cause).toMatchObject({ code });
    expect(cause.message).toContain(path);
    expect((error as Error).message).toContain(cause.message);
  });

  it('preserves a missing workspace export target instead of loading the installed copy', async () => {
    await writeFixture('node_modules/tar-stream/package.json', '{"exports":"./missing.js"}');
    const target = join(root, 'node_modules', 'tar-stream', 'missing.js');
    const error = await load('tar-stream').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkspaceValidationError);
    const cause = (error as Error).cause as Error;
    expect(cause).toMatchObject({ code: 'MODULE_NOT_FOUND' });
    expect(cause.message).toContain(target);
    expect((error as Error).message).toContain(cause.message);
    expect((error as Error).message).not.toContain('or Legion installation');
  });

  it.each(['', '\uFEFF'])(
    'preserves a missing self-reference target with prefix %j',
    async (prefix) => {
      await writeFixture('package.json', `${prefix}{"name":"tar-stream","exports":"./missing.js"}`);
      const error = await load('tar-stream').catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(WorkspaceValidationError);
      const cause = (error as Error).cause as Error;
      expect(cause).toMatchObject({ code: 'MODULE_NOT_FOUND' });
      expect(cause.message).toContain(join(root, 'missing.js'));
      expect((error as Error).message).toContain(cause.message);
      expect((error as Error).message).not.toContain('or Legion installation');
    },
  );

  it('rejects modules without a function createProvider export', async () => {
    for (const [file, source] of [
      ['no-export.mjs', 'export const other = true;'],
      ['not-function.mjs', 'export const createProvider = 42;'],
    ] as const) {
      const modulePath = await writeFixture(file, `${source}\n`);
      const error = await load(modulePath).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(WorkspaceValidationError);
      expect((error as Error).message).toContain(
        "does not export a named 'createProvider' function",
      );
      expect((error as Error).cause).toBeInstanceOf(Error);
    }
  });

  it('supports synchronous factories and passes the full context', async () => {
    const modulePath = await writeFixture('sync-provider.mjs', syncProviderSource(undefined, true));
    const eventBus = new EventBus();
    const provider = await load(modulePath, { name: 'custom', options: { answer: 42 } }, eventBus);

    expect(provider).toMatchObject({ name: 'custom', kind: 'fixture' });
    expect(provider.capabilities).toMatchObject({ create: true, fs: true, exec: true });
    const context = capturedContext();
    expect(context).toMatchObject({
      name: 'custom',
      kind: 'fixture',
      options: { answer: 42 },
      collectiveRoot: root,
    });
    expect(context?.processManager).toBe(processManager);
    expect(context?.eventBus).toBe(eventBus);
  });

  it('supports asynchronous factories', async () => {
    const modulePath = await writeFixture('async-provider.mjs', asyncProviderSource());
    const provider = await load(modulePath);

    expect(provider).toMatchObject({ name: 'external', kind: 'fixture' });
    expect(provider.capabilities).toMatchObject({ start: true, tty: true });
  });

  it('attaches factory failures as WorkspaceValidationError causes', async () => {
    const modulePath = await writeFixture(
      'throws.mjs',
      "export function createProvider() { throw new Error('factory exploded'); }\n",
    );
    const error = await load(modulePath).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(WorkspaceValidationError);
    expect((error as Error).message).toMatch(
      /workspace provider 'external' from module .*: factory exploded/,
    );
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(((error as Error).cause as Error).message).toBe('factory exploded');
  });

  it.each([
    'undefined',
    'null',
    '{}',
    '{...' + CAPABILITIES + ', fs:1}',
    '{...' + CAPABILITIES + ', processes:"yes"}',
  ])('rejects malformed capabilities %s', async (caps) => {
    const path = await writeFixture(
      'bad.mjs',
      syncProviderSource(providerBody().replace(CAPABILITIES, caps)),
    );
    await expect(load(path)).rejects.toThrow('capabilities are invalid');
  });
  it.each(['create', 'destroy', 'start', 'stop'])('requires advertised %s', async (method) => {
    const path = await writeFixture(
      'bad.mjs',
      syncProviderSource(providerBody().replace(`async ${method}()`, 'async renamed()')),
    );
    await expect(load(path)).rejects.toThrow(`does not implement ${method}()`);
  });
  it('rejects invalid provider shapes and name/kind mismatches', async () => {
    const cases = [
      [
        'null-provider.mjs',
        'export function createProvider() { return null; }',
        'return an object',
      ],
      [
        'no-open.mjs',
        syncProviderSource(providerBody({ open: false })),
        'does not implement open()',
      ],
      [
        'wrong-name.mjs',
        syncProviderSource(providerBody({ name: "'other'" })),
        "does not match configured name 'external'",
      ],
      [
        'wrong-kind.mjs',
        syncProviderSource(providerBody({ kind: "'other'" })),
        "does not match configured kind 'fixture'",
      ],
    ] as const;

    for (const [file, source, detail] of cases) {
      const modulePath = await writeFixture(file, source);
      await expect(load(modulePath)).rejects.toMatchObject({
        name: 'WorkspaceValidationError',
        message: expect.stringContaining(detail),
      });
    }
  });

  it('resolves absolute and relative module paths', async () => {
    const absolute = await writeFixture('absolute-provider.mjs', syncProviderSource());
    expect((await load(absolute)).name).toBe('external');

    await writeFixture('nested/relative-provider.mjs', syncProviderSource());
    expect((await load('./nested/relative-provider.mjs')).name).toBe('external');
  });

  it('resolves bare package specifiers from the workspace first', async () => {
    await writeFile(join(root, 'package.json'), '{"name":"fixture","private":true}\n', 'utf8');
    const packageDir = join(root, 'node_modules', 'fixture-provider');
    await mkdir(packageDir, { recursive: true });
    await writeFile(
      join(packageDir, 'package.json'),
      JSON.stringify({
        name: 'fixture-provider',
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
      }),
      'utf8',
    );
    await writeFile(join(packageDir, 'index.js'), syncProviderSource(), 'utf8');

    await expect(
      loadExternalWorkspaceProvider(config('fixture-provider'), {
        collectiveRoot: relative(process.cwd(), root),
        processManager,
      }),
    ).resolves.toMatchObject({ name: 'external' });
    const provider = await load('fixture-provider');
    expect(provider.name).toBe('external');
  });

  it.each([undefined, '\uFEFF{"name":"fixture"}'])(
    'falls back to the Legion installation with workspace manifest %j',
    async (manifest) => {
      if (manifest) await writeFixture('package.json', manifest);
      const error = await load('tar-stream').catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(WorkspaceValidationError);
      expect((error as Error).message).toContain(
        "does not export a named 'createProvider' function",
      );
      expect((error as Error).message).not.toContain("Cannot resolve module 'tar-stream'");
    },
  );
});
