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
  setToolPolicyTool,
  removeToolPolicyTool,
} from './management-tools.js';
import { setApprovalAuthorityTool } from './approval-authority-tool.js';
import { createUserTool, modifyUserTool } from './user-tools.js';

async function makeContext() {
  const storage = new MemoryStorage();
  const collective = await Collective.load(storage);
  await collective.seedDefaultsIfEmpty();
  const toolRegistry = new ToolRegistry();
  for (const name of ['communicate', 'file_write', 'file_read', 'list_participants']) {
    toolRegistry.register({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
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
});
