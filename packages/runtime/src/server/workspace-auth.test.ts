import type {
  AuthEngine,
  Collective,
  WorkspaceRegistryLike,
  WorkspaceSession,
} from '@legion-collective/core';
import { authorizeWorkspaceTool } from './workspace-auth.js';

const session = (rootPath: string): WorkspaceSession => ({
  instanceId: 'ws-1',
  rootPath,
  capabilities: { fs: true, exec: true, interactive: true, tty: true },
  fs: {} as never,
});

describe('authorizeWorkspaceTool', () => {
  const participant = { id: 'alice', name: 'Alice', type: 'user', tools: { file_read: 'auto' } };
  const collective = {
    get: (id: string) => (id === 'alice' ? participant : undefined),
  } as unknown as Collective;

  it('evaluates scopes against the selected workspace root', async () => {
    const seen: string[] = [];
    const authEngine = {
      authorize: (
        _id: string,
        _tool: string,
        _args: unknown,
        _policies: unknown,
        ctx: { workspaceRoot: string },
      ) => {
        seen.push(ctx.workspaceRoot);
        return { authorized: true, reason: 'auto' as const };
      },
    } as unknown as AuthEngine;
    const registry = {
      resolve: async (_p: unknown, requested?: string) =>
        session(requested === 'team' ? '/team' : '/default'),
    } as unknown as WorkspaceRegistryLike;

    const result = await authorizeWorkspaceTool(
      { collective, authEngine, workspaceRegistry: registry },
      'alice',
      'file_read',
      { workspace: 'team', path: 'a' },
    );
    expect(result.ok).toBe(true);
    expect(seen).toEqual(['/team']);
    expect(result.effectiveRoot).toBe('/team');
  });

  it('returns the resolver error for an inaccessible workspace', async () => {
    const authEngine = { authorize: () => ({ authorized: true }) } as unknown as AuthEngine;
    const registry = {
      resolve: async () => {
        throw Object.assign(new Error('Workspace not found: team'), {
          code: 'workspace_not_found',
        });
      },
    } as unknown as WorkspaceRegistryLike;
    const result = await authorizeWorkspaceTool(
      { collective, authEngine, workspaceRegistry: registry },
      'alice',
      'file_read',
      { workspace: 'team' },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Workspace not found');
  });
});
