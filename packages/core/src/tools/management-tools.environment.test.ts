import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import { ToolRegistry } from './ToolRegistry.js';
import type { ToolContext } from './Tool.js';
import {
  createAgentTool,
  modifyAgentTool,
  retireAgentTool,
  setParticipantGroupsTool,
  setParticipantContactsTool,
  setParticipantMiddlewareTool,
  setToolPolicyTool,
  removeToolPolicyTool,
} from './management-tools.js';
import { setApprovalAuthorityTool } from './approval-authority-tool.js';
import { createUserTool, modifyUserTool } from './user-tools.js';

async function makeContext(environment: string | null = null) {
  const storage = new MemoryStorage();
  const collective = await Collective.load(storage, { environment });
  await collective.seedDefaultsIfEmpty();
  const toolRegistry = new ToolRegistry();
  for (const name of ['communicate', 'file_write', 'file_read', 'list_participants']) {
    toolRegistry.register({
      name,
      description: name,
      parameters:
        name === 'file_write'
          ? { type: 'object', properties: { path: { type: 'string' } } }
          : { type: 'object', properties: {} },
      execute: async () => ({ status: 'success', data: null }),
    });
  }
  const context = {
    participant: collective.getOrThrow('operator'),
    collective,
    storage,
    toolRegistry,
    config: { version: '2', environments: ['dev', 'prod'] },
    workspaceRoot: '/tmp',
    collectiveWorkspaceRoot: '/tmp',
  } as unknown as ToolContext;
  return { context, collective, storage };
}

describe('management tools: environment targets', () => {
  it('rejects empty or non-string environment targets instead of treating them as base', async () => {
    const { context } = await makeContext();
    for (const environment of ['', 1, null]) {
      const result = await modifyAgentTool.execute(
        { id: 'operator', name: 'x', environment },
        context,
      );
      expect(result.status).toBe('error');
      expect((result as { error: string }).error).toMatch(
        /environment must be a (non-empty )?string/,
      );
    }
  });

  it('rejects a target outside the base allow-list', async () => {
    const { context } = await makeContext();
    const result = await modifyAgentTool.execute(
      { id: 'operator', name: 'x', environment: 'staging' },
      context,
    );
    expect(result.status).toBe('error');
    expect((result as { error: string }).error).toMatch(/allowed: dev, prod/);
  });

  it('base update of an env-only participant asks for an environment', async () => {
    const { context } = await makeContext();
    await createAgentTool.execute(
      {
        id: 'dev-only',
        name: 'Dev Only',
        systemPrompt: 'dev',
        model: { model: 'gpt-4o' },
        environment: 'dev',
      },
      context,
    );
    const result = await modifyAgentTool.execute({ id: 'dev-only', name: 'x' }, context);
    expect(result.status).toBe('error');
    expect((result as { error: string }).error).toMatch(/pass environment/);
  });

  it('retire_agent honours restricted-viewer visibility', async () => {
    const { context, collective } = await makeContext();
    await createAgentTool.execute(
      { id: 'hidden-agent', name: 'Hidden', systemPrompt: 'x', model: { model: 'gpt-4o' } },
      context,
    );
    await createUserTool.execute({ id: 'viewer', name: 'Viewer', contacts: [] }, context);
    context.participant = collective.getOrThrow('viewer');
    const result = await retireAgentTool.execute({ id: 'hidden-agent' }, context);
    expect(result.status).toBe('error');
    expect((result as { error: string }).error).toMatch(/not found/i);
  });
  it('create_agent writes an env-only participant', async () => {
    const { context, storage } = await makeContext();
    const result = await createAgentTool.execute(
      {
        id: 'dev-only',
        name: 'Dev Only',
        systemPrompt: 'dev',
        model: { model: 'gpt-4o' },
        environment: 'dev',
      },
      context,
    );
    expect(result.status).toBe('success');
    const patch = await storage.readJson<Record<string, unknown>>(
      'collective/participants/dev-only.dev.json',
    );
    expect(patch?.id).toBe('dev-only');
    expect(await storage.exists('collective/participants/dev-only.json')).toBe(false);
  });

  it('set_tool_policy writes only the changed tool', async () => {
    const { context, storage } = await makeContext();
    const result = await setToolPolicyTool.execute(
      {
        participantId: 'operator',
        tool: 'file_write',
        policy: 'requires_approval',
        environment: 'dev',
      },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      tools: { file_write: 'requires_approval' },
    });
  });

  it('remove_tool_policy writes a null removal marker', async () => {
    const { context, storage } = await makeContext();
    const result = await removeToolPolicyTool.execute(
      { participantId: 'operator', tool: 'file_write', environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      tools: { file_write: null },
    });
  });

  it('retire_agent writes a status patch', async () => {
    const { context, storage } = await makeContext();
    await createAgentTool.execute(
      { id: 'agent', name: 'Agent', systemPrompt: 'x', model: { model: 'gpt-4o' } },
      context,
    );
    const result = await retireAgentTool.execute({ id: 'agent', environment: 'dev' }, context);
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/agent.dev.json')).toEqual({
      status: 'retired',
    });
  });

  it('groups and contacts write only their field', async () => {
    const { context, storage } = await makeContext();
    await setParticipantGroupsTool.execute(
      { participantId: 'operator', groups: ['dev'], environment: 'dev' },
      context,
    );
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      groups: ['dev'],
    });

    await setParticipantContactsTool.execute(
      { participantId: 'operator', contacts: null, environment: 'dev' },
      context,
    );
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      groups: ['dev'],
      contacts: null,
    });
  });

  it('set_approval_authority writes the authority patch', async () => {
    const { context, storage } = await makeContext();
    const result = await setApprovalAuthorityTool.execute(
      { participantId: 'operator', authority: { tools: '*' }, environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      approvalAuthority: { tools: '*' },
    });
  });

  it('modify_agent writes only the supplied fields', async () => {
    const { context, storage } = await makeContext();
    await createAgentTool.execute(
      { id: 'agent', name: 'Agent', systemPrompt: 'base', model: { model: 'gpt-4o' } },
      context,
    );
    const result = await modifyAgentTool.execute(
      { id: 'agent', systemPrompt: 'dev prompt', environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/agent.dev.json')).toEqual({
      systemPrompt: 'dev prompt',
    });
  });

  it('create_user and modify_user support environment targets', async () => {
    const { context, storage } = await makeContext();
    await createUserTool.execute({ id: 'user1', name: 'User', environment: 'dev' }, context);
    expect(await storage.exists('collective/participants/user1.dev.json')).toBe(true);

    await createUserTool.execute({ id: 'user2', name: 'User 2' }, context);
    const result = await modifyUserTool.execute(
      { id: 'user2', name: 'Dev User', environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/user2.dev.json')).toEqual({
      name: 'Dev User',
    });
  });

  it('rejects a label outside the allow-list', async () => {
    const { context } = await makeContext();
    const result = await setToolPolicyTool.execute(
      {
        participantId: 'operator',
        tool: 'file_write',
        policy: 'auto',
        environment: 'staging',
      },
      context,
    );
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/allowed: dev, prod/);
  });

  it('base writes still persist the base record', async () => {
    const { context, storage } = await makeContext();
    const result = await setToolPolicyTool.execute(
      { participantId: 'operator', tool: 'file_write', policy: 'requires_approval' },
      context,
    );
    expect(result.status).toBe('success');
    const base = await storage.readJson<Record<string, any>>(
      'collective/participants/operator.json',
    );
    expect(base?.tools.file_write).toBe('requires_approval');
  });

  it('modifies and retires an env-only participant across environments', async () => {
    const { context, storage } = await makeContext();
    await createAgentTool.execute(
      {
        id: 'dev-only',
        name: 'Dev Only',
        systemPrompt: 'base',
        model: { model: 'gpt-4o' },
        environment: 'dev',
      },
      context,
    );
    expect(await storage.exists('collective/participants/dev-only.json')).toBe(false);

    const modify = await modifyAgentTool.execute(
      { id: 'dev-only', systemPrompt: 'dev prompt', environment: 'dev' },
      context,
    );
    expect(modify.status).toBe('success');
    expect((modify.data as Record<string, unknown>).systemPrompt).toBe('dev prompt');

    const retire = await retireAgentTool.execute({ id: 'dev-only', environment: 'dev' }, context);
    expect(retire.status).toBe('success');
    const patch = await storage.readJson<Record<string, any>>(
      'collective/participants/dev-only.dev.json',
    );
    expect(patch?.status).toBe('retired');
    expect(await storage.exists('collective/participants/dev-only.json')).toBe(false);
  });

  it('modifies an env-only user across environments', async () => {
    const { context, storage } = await makeContext();
    await createUserTool.execute({ id: 'dev-user', name: 'Dev User', environment: 'dev' }, context);
    expect(await storage.exists('collective/participants/dev-user.json')).toBe(false);

    const result = await modifyUserTool.execute(
      { id: 'dev-user', name: 'Dev Renamed', environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    const patch = await storage.readJson<Record<string, any>>(
      'collective/participants/dev-user.dev.json',
    );
    expect(patch?.name).toBe('Dev Renamed');
    expect(await storage.exists('collective/participants/dev-user.json')).toBe(false);
  });

  it('set_tool_policy base writes do not inherit the active overlay scope', async () => {
    const { context, storage } = await makeContext('dev');
    await setToolPolicyTool.execute(
      {
        participantId: 'operator',
        tool: 'file_write',
        policy: 'auto',
        scope: { path: { pathPrefix: 'base' } },
      },
      context,
    );
    await setToolPolicyTool.execute(
      {
        participantId: 'operator',
        tool: 'file_write',
        policy: 'auto',
        scope: { path: { pathPrefix: 'dev' } },
        environment: 'dev',
      },
      context,
    );
    const result = await setToolPolicyTool.execute(
      { participantId: 'operator', tool: 'file_write', policy: 'requires_approval' },
      context,
    );
    expect(result.status).toBe('success');

    const base = await storage.readJson<Record<string, any>>(
      'collective/participants/operator.json',
    );
    expect(base?.tools.file_write).toEqual({
      policy: 'requires_approval',
      scope: { path: { pathPrefix: 'base' } },
    });
    const patch = await storage.readJson<Record<string, any>>(
      'collective/participants/operator.dev.json',
    );
    expect(patch?.tools.file_write).toEqual({
      policy: 'auto',
      scope: { path: { pathPrefix: 'dev' } },
    });
  });

  it('set_participant_middleware env write on an unknown id leaves no patch', async () => {
    const { context, storage } = await makeContext();
    const result = await setParticipantMiddlewareTool.execute(
      { participantId: 'ghost', middleware: [], environment: 'dev' },
      context,
    );
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/Participant not found: ghost/);
    expect(await storage.exists('collective/participants/ghost.dev.json')).toBe(false);
  });

  it('modify_agent environment tools merge into the overlay', async () => {
    const { context, storage } = await makeContext();
    await createAgentTool.execute(
      {
        id: 'agent',
        name: 'Agent',
        systemPrompt: 'base',
        model: { model: 'gpt-4o' },
        tools: { file_read: 'auto' },
      },
      context,
    );
    const first = await modifyAgentTool.execute(
      { id: 'agent', tools: { file_write: 'requires_approval' }, environment: 'dev' },
      context,
    );
    expect(first.status).toBe('success');
    expect(await storage.readJson('collective/participants/agent.dev.json')).toEqual({
      tools: { file_write: 'requires_approval' },
    });

    const second = await modifyAgentTool.execute(
      { id: 'agent', tools: { file_read: 'requires_approval' }, environment: 'dev' },
      context,
    );
    expect(second.status).toBe('success');
    expect(await storage.readJson('collective/participants/agent.dev.json')).toEqual({
      tools: { file_write: 'requires_approval', file_read: 'requires_approval' },
    });
  });

  it('accepts env-only participant ids in contacts', async () => {
    const { context, storage } = await makeContext();
    await createAgentTool.execute(
      {
        id: 'dev-only',
        name: 'Dev Only',
        systemPrompt: 'x',
        model: { model: 'gpt-4o' },
        environment: 'dev',
      },
      context,
    );
    const result = await setParticipantContactsTool.execute(
      { participantId: 'operator', contacts: ['dev-only'], environment: 'dev' },
      context,
    );
    expect(result.status).toBe('success');
    expect(await storage.readJson('collective/participants/operator.dev.json')).toEqual({
      contacts: ['dev-only'],
    });
  });
});
