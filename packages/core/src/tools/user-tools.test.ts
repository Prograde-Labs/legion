import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import { userTools } from './user-tools.js';
import type { ToolContext } from './Tool.js';
import type { ParticipantConfig, UserConfig } from '@legion-collective/types';

/** Caller fixture; defaults to the seeded bootstrap operator. */
function caller(overrides: Partial<UserConfig> = {}): UserConfig {
  return {
    id: 'operator',
    name: 'Operator',
    type: 'user',
    tools: {},
    operator: true,
    ...overrides,
  };
}

async function makeContext(
  participant: ParticipantConfig = caller(),
): Promise<{ context: ToolContext; collective: Collective }> {
  const storage = new MemoryStorage();
  const collective = await Collective.load(storage);
  await collective.seedDefaultsIfEmpty();
  const context = { collective, participant, workspaceRoot: '/tmp' } as unknown as ToolContext;
  return { context, collective };
}

const [createUserTool, modifyUserTool] = userTools;

/** Boot-equivalent subscription tools every new user must get to be live. */
const SUBSCRIPTION_TOOLS = {
  list_pending_approvals: 'auto',
  cancel_stream: 'auto',
  watch_activity: 'auto',
  watch_conversation: 'auto',
  watch_conversations: 'auto',
};

describe('create_user', () => {
  it('creates a user participant with default live subscription tools', async () => {
    const { context, collective } = await makeContext();
    const result = await createUserTool.execute({ id: 'alice', name: 'Alice' }, context);
    expect(result.status).toBe('success');
    const user = collective.get('alice') as UserConfig | undefined;
    expect(user?.type).toBe('user');
    expect(user?.status).toBe('active');
    // Users created after boot must get the same read/subscription grant that
    // ensureBootstrapRuntimeToolPolicies applies, or their UI is dead until a
    // restart.
    expect(user?.tools).toEqual(SUBSCRIPTION_TOOLS);
  });

  it('create_user accepts directory fields', async () => {
    const { context, collective } = await makeContext();
    const result = await createUserTool.execute(
      {
        id: 'dir-user',
        name: 'Dir User',
        groups: ['eng'],
        contacts: ['dir-user'],
        contactGroups: ['ops'],
      },
      context,
    );
    expect(result.status).toBe('success');
    expect(collective.get('dir-user')?.groups).toEqual(['eng']);
    expect(collective.get('dir-user')?.contacts).toEqual(['dir-user']);
    expect(collective.get('dir-user')?.contactGroups).toEqual(['ops']);
  });

  it('merges subscription tools with explicitly supplied tool policies', async () => {
    const { context, collective } = await makeContext();
    const result = await createUserTool.execute(
      { id: 'carol', name: 'Carol', tools: { communicate: 'auto' } },
      context,
    );
    expect(result.status).toBe('success');
    expect((collective.get('carol') as UserConfig).tools).toEqual({
      ...SUBSCRIPTION_TOOLS,
      communicate: 'auto',
    });
  });

  it('rejects a duplicate id', async () => {
    const { context } = await makeContext();
    await createUserTool.execute({ id: 'alice', name: 'Alice' }, context);
    const result = await createUserTool.execute({ id: 'alice', name: 'Alice 2' }, context);
    expect(result.status).toBe('error');
    expect(result.error).toContain('Participant already exists');
  });

  it('create_user accepts an object policy form', async () => {
    const { context, collective } = await makeContext();
    const result = await createUserTool.execute(
      {
        id: 'dave',
        name: 'Dave',
        tools: { communicate: { policy: 'auto', scope: { message: { maxLength: 50 } } } },
      },
      context,
    );
    expect(result.status).toBe('success');
    expect((collective.get('dave') as UserConfig).tools['communicate']).toEqual({
      policy: 'auto',
      scope: { message: { maxLength: 50 } },
    });
  });

  it('accepts operator and tools overrides', async () => {
    const { context, collective } = await makeContext();
    const result = await createUserTool.execute(
      { id: 'bob', name: 'Bob', operator: true, tools: { list_participants: 'auto' } },
      context,
    );
    expect(result.status).toBe('success');
    const user = collective.get('bob') as UserConfig;
    expect(user.operator).toBe(true);
    expect(user.tools).toEqual({ ...SUBSCRIPTION_TOOLS, list_participants: 'auto' });
  });

  it('refuses to grant operator unless the caller is an operator', async () => {
    const { context, collective } = await makeContext(caller({ id: 'u1', operator: false }));
    const result = await createUserTool.execute({ id: 'u2', name: 'U2', operator: true }, context);
    expect(result.status).toBe('error');
    expect(result.error).toContain('operator');
    expect(collective.get('u2')).toBeUndefined();
  });

  it('allows an operator to grant operator', async () => {
    const { context, collective } = await makeContext();
    const result = await createUserTool.execute({ id: 'u2', name: 'U2', operator: true }, context);
    expect(result.status).toBe('success');
    expect((collective.get('u2') as UserConfig).operator).toBe(true);
  });

  it('lets a non-operator create a non-operator user', async () => {
    const { context, collective } = await makeContext(caller({ id: 'u1', operator: false }));
    const result = await createUserTool.execute({ id: 'u2', name: 'U2' }, context);
    expect(result.status).toBe('success');
    expect((collective.get('u2') as UserConfig).operator).toBeUndefined();
    expect((collective.get('u2') as UserConfig).tools).toEqual(SUBSCRIPTION_TOOLS);
  });

  it('refuses an explicit operator flag from a non-operator', async () => {
    const { context, collective } = await makeContext(caller({ id: 'u1', operator: false }));
    const result = await createUserTool.execute({ id: 'u2', name: 'U2', operator: false }, context);
    expect(result.status).toBe('error');
    expect(result.error).toContain('operator');
    expect(collective.get('u2')).toBeUndefined();
  });

  it('lets a non-operator supply a tools map', async () => {
    const { context, collective } = await makeContext(caller({ id: 'u1', operator: false }));
    const result = await createUserTool.execute(
      { id: 'u2', name: 'U2', tools: { save_mcp_sources: 'auto' } },
      context,
    );
    expect(result.status).toBe('success');
    expect((collective.get('u2') as UserConfig).tools).toEqual({
      ...SUBSCRIPTION_TOOLS,
      save_mcp_sources: 'auto',
    });
  });

  it('lets a non-operator create a user without a tools map', async () => {
    const { context, collective } = await makeContext(caller({ id: 'u1', operator: false }));
    const result = await createUserTool.execute({ id: 'u2', name: 'U2' }, context);
    expect(result.status).toBe('success');
    expect((collective.get('u2') as UserConfig).tools).toEqual(SUBSCRIPTION_TOOLS);
  });

  it('create_user stores a validated workspace root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legion-user-root-'));
    try {
      const { context, collective } = await makeContext();
      const result = await createUserTool.execute(
        { id: 'rooted-user', name: 'Rooted User', workspaceRoot: root },
        context,
      );
      expect(result.status).toBe('success');
      expect((collective.get('rooted-user') as UserConfig).workspaceRoot).toBe(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('create_user rejects a missing workspace root without adding the user', async () => {
    const { context, collective } = await makeContext();
    const result = await createUserTool.execute(
      {
        id: 'bad-user',
        name: 'Bad User',
        workspaceRoot: join(tmpdir(), 'legion-user-missing-xyz'),
      },
      context,
    );
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/does not exist/);
    expect(collective.get('bad-user')).toBeUndefined();
  });

  it('create_user treats an explicit null workspace root as inherit', async () => {
    const { context, collective } = await makeContext();
    const result = await createUserTool.execute(
      { id: 'null-root-user', name: 'Null Root User', workspaceRoot: null },
      context,
    );
    expect(result.status).toBe('success');
    expect((collective.get('null-root-user') as UserConfig).workspaceRoot).toBeUndefined();
  });
});

describe('modify_user', () => {
  it('renames and flips operator', async () => {
    const { context, collective } = await makeContext();
    await createUserTool.execute({ id: 'alice', name: 'Alice' }, context);
    const result = await modifyUserTool.execute(
      { id: 'alice', name: 'Alice B', operator: true },
      context,
    );
    expect(result.status).toBe('success');
    const user = collective.get('alice') as UserConfig;
    expect(user.name).toBe('Alice B');
    expect(user.operator).toBe(true);
  });

  it('clears the tools map on empty object (full replacement)', async () => {
    const { context, collective } = await makeContext();
    await createUserTool.execute(
      { id: 'alice', name: 'Alice', tools: { communicate: 'auto' } },
      context,
    );
    const result = await modifyUserTool.execute({ id: 'alice', tools: {} }, context);
    expect(result.status).toBe('success');
    expect((collective.get('alice') as UserConfig).tools).toEqual({});
  });

  it('keeps tools when omitted', async () => {
    const { context, collective } = await makeContext();
    await createUserTool.execute(
      { id: 'alice', name: 'Alice', tools: { communicate: 'auto' } },
      context,
    );
    await modifyUserTool.execute({ id: 'alice', name: 'Alice B' }, context);
    expect((collective.get('alice') as UserConfig).tools).toEqual({
      ...SUBSCRIPTION_TOOLS,
      communicate: 'auto',
    });
  });

  it('modify_user clears directory fields with null', async () => {
    const { context, collective } = await makeContext();
    await collective.add({
      id: 'dir-user',
      name: 'Dir User',
      type: 'user',
      tools: {},
      groups: ['eng'],
      contacts: ['operator'],
      contactGroups: ['ops'],
    });
    const result = await modifyUserTool.execute(
      { id: 'dir-user', contacts: null, contactGroups: null },
      context,
    );
    expect(result.status).toBe('success');
    expect(collective.get('dir-user')?.contacts).toBeUndefined();
    expect(collective.get('dir-user')?.contactGroups).toBeUndefined();
    expect(collective.get('dir-user')?.groups).toEqual(['eng']);
  });

  it('rejects non-user participants', async () => {
    const { context, collective } = await makeContext();
    await collective.add({ id: 'svc', name: 'Svc', type: 'service', tools: {}, module: 'test' });
    const result = await modifyUserTool.execute({ id: 'svc' }, context);
    expect(result.status).toBe('error');
    expect(result.error).toContain('not a user');
  });

  it('rejects unknown ids', async () => {
    const { context } = await makeContext();
    const result = await modifyUserTool.execute({ id: 'ghost' }, context);
    expect(result.status).toBe('error');
  });

  it('refuses self-promotion to operator unless the caller is an operator', async () => {
    const { context, collective } = await makeContext(caller({ id: 'u1', operator: false }));
    await createUserTool.execute({ id: 'u1', name: 'U1' }, context);
    const result = await modifyUserTool.execute({ id: 'u1', operator: true }, context);
    expect(result.status).toBe('error');
    expect(result.error).toContain('operator');
    expect((collective.get('u1') as UserConfig).operator).toBeUndefined();
  });

  it('refuses to demote an operator unless the caller is an operator', async () => {
    const { context, collective } = await makeContext(caller({ id: 'u1', operator: false }));
    // The caller must exist in the collective for the target to be visible.
    await collective.add({ id: 'u1', name: 'U1', type: 'user', tools: {} });
    // Keep a second operator so the collective's last-operator invariant does not
    // mask the privilege guard being tested here.
    await collective.add({
      id: 'other-op',
      name: 'Other Operator',
      type: 'user',
      tools: {},
      operator: true,
    });
    const result = await modifyUserTool.execute({ id: 'operator', operator: false }, context);
    expect(result.status).toBe('error');
    expect(result.error).toContain('operator');
    expect((collective.get('operator') as UserConfig).operator).toBe(true);
  });

  it('allows an operator to promote another user', async () => {
    const { context, collective } = await makeContext();
    await createUserTool.execute({ id: 'alice', name: 'Alice' }, context);
    const result = await modifyUserTool.execute({ id: 'alice', operator: true }, context);
    expect(result.status).toBe('success');
    expect((collective.get('alice') as UserConfig).operator).toBe(true);
  });

  it('lets a non-operator rename a user without touching the operator flag', async () => {
    const { context, collective } = await makeContext(caller({ id: 'u1', operator: false }));
    await collective.add({ id: 'u1', name: 'U1', type: 'user', tools: {} });
    await createUserTool.execute({ id: 'u2', name: 'U2' }, context);
    const result = await modifyUserTool.execute({ id: 'u2', name: 'U2 renamed' }, context);
    expect(result.status).toBe('success');
    expect((collective.get('u2') as UserConfig).name).toBe('U2 renamed');
  });

  it('lets a non-operator replace its own tools through modify_user', async () => {
    // Tool-policy management is authorized by holding modify_user, not by the
    // operator flag.
    const { context: nonOperatorContext, collective } = await makeContext(
      caller({ id: 'u1', operator: false }),
    );
    await createUserTool.execute({ id: 'u1', name: 'U1' }, nonOperatorContext);
    const result = await modifyUserTool.execute(
      { id: 'u1', tools: { save_mcp_sources: 'auto' } },
      nonOperatorContext,
    );
    expect(result.status).toBe('success');
    expect((collective.get('u1') as UserConfig).tools).toEqual({ save_mcp_sources: 'auto' });
  });

  it('lets an operator replace tools through modify_user', async () => {
    const { context, collective } = await makeContext();
    await createUserTool.execute({ id: 'alice', name: 'Alice' }, context);
    const result = await modifyUserTool.execute(
      { id: 'alice', tools: { save_mcp_sources: 'auto' } },
      context,
    );
    expect(result.status).toBe('success');
    expect((collective.get('alice') as UserConfig).tools).toEqual({ save_mcp_sources: 'auto' });
  });

  it('sets, keeps, and clears the workspace root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legion-user-mod-root-'));
    try {
      const { context, collective } = await makeContext();
      await createUserTool.execute({ id: 'mod-user', name: 'Mod User' }, context);

      await modifyUserTool.execute({ id: 'mod-user', workspaceRoot: root }, context);
      expect((collective.get('mod-user') as UserConfig).workspaceRoot).toBe(root);

      await modifyUserTool.execute({ id: 'mod-user', name: 'Renamed' }, context);
      expect((collective.get('mod-user') as UserConfig).workspaceRoot).toBe(root);

      await modifyUserTool.execute({ id: 'mod-user', workspaceRoot: '' }, context);
      expect((collective.get('mod-user') as UserConfig).workspaceRoot).toBeUndefined();

      await modifyUserTool.execute({ id: 'mod-user', workspaceRoot: null }, context);
      expect((collective.get('mod-user') as UserConfig).workspaceRoot).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('modify_user rejects an invalid root and keeps the existing value', async () => {
    const root = await mkdtemp(join(tmpdir(), 'legion-user-invalid-'));
    try {
      const { context, collective } = await makeContext();
      await createUserTool.execute(
        { id: 'mod-invalid-user', name: 'Mod Invalid', workspaceRoot: root },
        context,
      );
      const result = await modifyUserTool.execute(
        { id: 'mod-invalid-user', workspaceRoot: join(tmpdir(), 'legion-user-missing-xyz') },
        context,
      );
      expect(result.status).toBe('error');
      expect((collective.get('mod-invalid-user') as UserConfig).workspaceRoot).toBe(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a hidden target for a restricted caller and leaves it unchanged', async () => {
    const { context, collective } = await makeContext(
      caller({ id: 'restricted', operator: false }),
    );
    await collective.add({
      id: 'restricted',
      name: 'Restricted',
      type: 'user',
      tools: {},
      contacts: ['friend'],
    });
    await collective.add({ id: 'friend', name: 'Friend', type: 'user', tools: {} });
    await collective.add({ id: 'hidden-user', name: 'Hidden User', type: 'user', tools: {} });

    const result = await modifyUserTool.execute({ id: 'hidden-user', name: 'Renamed' }, context);
    expect(result).toEqual({ status: 'error', error: 'Participant not found: hidden-user' });
    expect((collective.get('hidden-user') as UserConfig).name).toBe('Hidden User');
  });

  it('lets a restricted caller modify itself', async () => {
    const { context, collective } = await makeContext(
      caller({ id: 'restricted', operator: false }),
    );
    await collective.add({
      id: 'restricted',
      name: 'Restricted',
      type: 'user',
      tools: {},
      contacts: ['friend'],
    });

    const result = await modifyUserTool.execute(
      { id: 'restricted', name: 'Self Renamed' },
      context,
    );
    expect(result.status).toBe('success');
    expect((collective.get('restricted') as UserConfig).name).toBe('Self Renamed');
  });
});
