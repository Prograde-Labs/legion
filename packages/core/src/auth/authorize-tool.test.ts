import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceSession } from '@legion-collective/types';
import { AuthEngine } from './AuthEngine.js';
import { authorizeToolCall } from './authorize-tool.js';

function session(rootPath: string): WorkspaceSession {
  return {
    instanceId: 'ws-selected',
    rootPath,
    capabilities: { fs: true, exec: false, interactive: false, tty: false },
    fs: {} as WorkspaceSession['fs'],
  };
}

describe('authorizeToolCall', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-authorize-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('evaluates pathPrefix against the selected workspace root', async () => {
    const legacy = join(dir, 'legacy');
    const selected = join(dir, 'selected');
    await mkdir(join(selected, 'work'), { recursive: true });
    await mkdir(legacy, { recursive: true });
    const context = {
      workspaceRoot: legacy,
      resolveWorkspace: async () => session(selected),
    };
    const result = await authorizeToolCall(
      context,
      new AuthEngine(),
      'alice',
      'file_read',
      { path: join(selected, 'work', 'note.txt') },
      { file_read: { policy: 'auto', scope: { path: { pathPrefix: 'work' } } } },
    );
    expect(result).toEqual({ authorized: true, reason: 'auto' });
  });

  it('fails the same call against the legacy root without a resolver', async () => {
    const legacy = join(dir, 'legacy');
    const selected = join(dir, 'selected');
    await mkdir(join(selected, 'work'), { recursive: true });
    await mkdir(legacy, { recursive: true });
    const result = await authorizeToolCall(
      { workspaceRoot: legacy },
      new AuthEngine(),
      'alice',
      'file_read',
      { path: join(selected, 'work', 'note.txt') },
      { file_read: { policy: 'auto', scope: { path: { pathPrefix: 'work' } } } },
    );
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe('scope');
  });

  it('fails closed when the selected workspace cannot be resolved', async () => {
    const result = await authorizeToolCall(
      {
        workspaceRoot: dir,
        resolveWorkspace: async () => {
          throw Object.assign(new Error('Workspace not found: hidden'), {
            code: 'workspace_not_found',
          });
        },
      },
      new AuthEngine(),
      'alice',
      'file_read',
      { path: 'note.txt', workspace: 'hidden' },
      { file_read: { policy: 'auto' } },
    );
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe('scope');
    expect(result.detail).toBe('Workspace not found: hidden');
  });

  it('resolves the workspace before evaluating approval policy', async () => {
    const selected = join(dir, 'selected');
    await mkdir(join(selected, 'work'), { recursive: true });
    const result = await authorizeToolCall(
      { workspaceRoot: dir, resolveWorkspace: async () => session(selected) },
      new AuthEngine(),
      'alice',
      'file_write',
      { path: join(selected, 'work', 'note.txt') },
      { file_write: { policy: 'requires_approval', scope: { path: { pathPrefix: 'work' } } } },
    );
    expect(result).toEqual({
      authorized: false,
      reason: 'requires_approval',
      workspaceId: 'ws-selected',
    });
  });

  it('allows a participant to clear a missing workspace without opening it', async () => {
    const result = await authorizeToolCall(
      {
        workspaceRoot: dir,
        resolveWorkspace: async () => {
          throw new Error('workspace missing');
        },
      },
      new AuthEngine(),
      'alice',
      'set_workspace',
      { workspace: null },
      { set_workspace: 'auto' },
    );
    expect(result).toEqual({ authorized: true, reason: 'auto' });
  });

  it('does not open a workspace during authorization for get_current_workspace', async () => {
    const result = await authorizeToolCall(
      {
        workspaceRoot: dir,
        resolveWorkspace: async () => {
          throw new Error('workspace opened during a read-only lookup');
        },
      },
      new AuthEngine(),
      'alice',
      'get_current_workspace',
      { workspace: 'ws-ignored' },
      { get_current_workspace: 'auto' },
    );
    expect(result).toEqual({ authorized: true, reason: 'auto' });
  });
});
