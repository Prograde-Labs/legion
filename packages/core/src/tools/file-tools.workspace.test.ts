import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from './Tool.js';
import { LocalWorkspaceSession } from '../workspace/providers/LocalWorkspaceProvider.js';
import { fileReadTool, fileWriteTool } from './file-tools.js';

const context = (resolveWorkspace?: ToolContext['resolveWorkspace']): ToolContext =>
  ({
    participant: { id: 'alice', name: 'Alice', type: 'user', tools: {} },
    conversationId: 'conv',
    workspaceRoot: '/legacy-root',
    collectiveRoot: '/legacy-root',
    resolveWorkspace,
  }) as unknown as ToolContext;

describe('workspace-aware file tools', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'legion-tools-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('writes and reads through the selected workspace session', async () => {
    const session = new LocalWorkspaceSession('ws-1', root);
    const ctx = context(async () => session);
    const write = await fileWriteTool.execute(
      { path: 'note.txt', content: 'hello', workspace: 'ws-1' },
      ctx,
    );
    expect(write.status).toBe('success');
    expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('hello');
    const read = await fileReadTool.execute({ path: 'note.txt', workspace: 'ws-1' }, ctx);
    expect(read.status).toBe('success');
    expect((read.data as { content: string }).content).toBe('hello');
  });

  it('falls back to the legacy workspaceRoot when no resolver is present', async () => {
    const ctx = { ...context(), workspaceRoot: root } as ToolContext;
    const write = await fileWriteTool.execute({ path: 'legacy.txt', content: 'old' }, ctx);
    expect(write.status).toBe('success');
    expect(await readFile(join(root, 'legacy.txt'), 'utf8')).toBe('old');
  });

  it('returns a structured error when the workspace is unknown', async () => {
    const ctx = context(async () => {
      throw Object.assign(new Error('Workspace not found: nope'), {
        code: 'workspace_not_found',
      });
    });
    const result = await fileReadTool.execute({ path: 'note.txt', workspace: 'nope' }, ctx);
    expect(result.status).toBe('error');
    expect(result.data).toMatchObject({ code: 'workspace_not_found' });
  });

  it('refuses a save whose workspace changed since opening the file', async () => {
    const session = new LocalWorkspaceSession('ws-2', root);
    const result = await fileWriteTool.execute(
      {
        path: 'note.txt',
        mode: 'conditional',
        rootId: 'ws-1',
        revision: 'plain',
        content: 'wrong workspace',
      },
      context(async () => session),
    );
    expect(result).toMatchObject({ status: 'error', data: { code: 'workspace_changed' } });
  });
});
