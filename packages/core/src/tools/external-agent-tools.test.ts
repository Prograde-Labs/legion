import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import { ToolRegistry } from './ToolRegistry.js';
import {
  createExternalAgentTool,
  issueExternalAgentTokenTool,
  modifyExternalAgentTool,
  revokeExternalAgentTokenTool,
} from './external-agent-tools.js';
import { ExternalTurnRegistry } from '../external/ExternalTurnRegistry.js';
import type { ToolContext } from './Tool.js';
import type { SecretStore } from '../secrets/SecretStore.js';

function memorySecrets(): SecretStore {
  const values = new Map<string, Map<string, string>>();
  return {
    async getSecret(participantId, key) {
      return values.get(participantId)?.get(key) ?? null;
    },
    async setSecret(participantId, key, secret) {
      const entries = values.get(participantId) ?? new Map<string, string>();
      entries.set(key, secret);
      values.set(participantId, entries);
    },
    async removeSecret(participantId, key) {
      values.get(participantId)?.delete(key);
    },
    async listKeys(participantId) {
      return [...(values.get(participantId)?.keys() ?? [])];
    },
  };
}

async function setup() {
  const storage = new MemoryStorage();
  const collective = await Collective.load(storage);
  await collective.seedDefaultsIfEmpty();
  const context = {
    participant: collective.getOrThrow('operator'),
    collective,
    storage,
    toolRegistry: new ToolRegistry(),
    workspaceRoot: '/tmp',
    allowedEnvironments: ['staging'],
  } as unknown as ToolContext;
  return { context, collective };
}

describe('external agent tools', () => {
  it('creates and updates an external participant', async () => {
    const { context, collective } = await setup();
    const created = await createExternalAgentTool.execute(
      {
        id: 'claude-reviewer',
        name: 'Claude Reviewer',
        harness: { adapter: 'claude-code', model: 'sonnet', timeoutMs: 60000 },
        tools: { communicate: 'auto' },
      },
      context,
    );
    expect(created.status).toBe('success');
    expect(collective.get('claude-reviewer')).toMatchObject({
      type: 'external',
      harness: { adapter: 'claude-code', model: 'sonnet' },
    });
    const modified = await modifyExternalAgentTool.execute(
      { id: 'claude-reviewer', harness: { adapter: 'opencode' }, name: 'Reviewer' },
      context,
    );
    expect(modified.status).toBe('success');
    expect(collective.get('claude-reviewer')).toMatchObject({
      name: 'Reviewer',
      harness: { adapter: 'opencode', model: 'sonnet' },
    });
  });

  it('persists prompt, system-prompt, and MCP settings and merges MCP updates', async () => {
    const { context, collective } = await setup();
    const created = await createExternalAgentTool.execute(
      {
        id: 'configured-external',
        name: 'Configured External',
        harness: {
          adapter: 'claude-code',
          promptTemplate: '{{history}}\n{{message}}',
          approvalPromptTemplate: '{{approvalDecisions}}',
          systemPrompt: 'Be brief.',
          systemPromptMode: 'replace',
          mcp: { serverName: 'tools', instructions: 'Use tools.' },
        },
      },
      context,
    );
    expect(created.status).toBe('success');
    expect(collective.get('configured-external')).toMatchObject({
      harness: {
        promptTemplate: '{{history}}\n{{message}}',
        approvalPromptTemplate: '{{approvalDecisions}}',
        systemPrompt: 'Be brief.',
        systemPromptMode: 'replace',
        mcp: { serverName: 'tools', instructions: 'Use tools.' },
      },
    });
    const modified = await modifyExternalAgentTool.execute(
      {
        id: 'configured-external',
        harness: {
          adapter: 'claude-code',
          mcp: { instructions: 'Updated.' },
        },
      },
      context,
    );
    expect(modified.status).toBe('success');
    expect(collective.get('configured-external')).toMatchObject({
      harness: {
        adapter: 'claude-code',
        promptTemplate: '{{history}}\n{{message}}',
        mcp: { serverName: 'tools', instructions: 'Updated.' },
      },
    });
  });

  it('clears optional harness fields and MCP settings with null in modify', async () => {
    const { context, collective } = await setup();
    await createExternalAgentTool.execute(
      {
        id: 'clear-external',
        name: 'Clear External',
        harness: {
          adapter: 'claude-code',
          command: 'claude',
          model: 'sonnet',
          timeoutMs: 60000,
          promptTemplate: '{{history}}\n{{message}}',
          approvalPromptTemplate: '{{approvalDecisions}}',
          systemPrompt: 'Be brief.',
          systemPromptMode: 'replace',
          mcp: { serverName: 'tools', instructions: 'Use tools.' },
          options: { extraArgs: ['--x'] },
        },
      },
      context,
    );
    const cleared = await modifyExternalAgentTool.execute(
      {
        id: 'clear-external',
        harness: {
          adapter: 'claude-code',
          command: null,
          model: null,
          timeoutMs: null,
          promptTemplate: null,
          approvalPromptTemplate: null,
          systemPrompt: null,
          systemPromptMode: null,
          mcp: null,
          options: null,
        },
      },
      context,
    );
    expect(cleared.status).toBe('success');
    expect(collective.get('clear-external')).toMatchObject({
      harness: { adapter: 'claude-code' },
    });
    const harness = (collective.get('clear-external') as { harness: Record<string, unknown> })
      .harness;
    expect(Object.keys(harness)).toEqual(['adapter']);
  });

  it('accepts middleware configuration when creating an external participant', async () => {
    const { context, collective } = await setup();
    let validated = false;
    context.middlewareValidator = {
      async validate(entries) {
        validated = Array.isArray(entries) && entries.length === 1;
      },
    };
    const created = await createExternalAgentTool.execute(
      {
        id: 'middleware-external',
        name: 'Middleware External',
        harness: { adapter: 'opencode' },
        middleware: [{ id: 'append', type: 'custom:append', config: { text: 'hi' } }],
      },
      context,
    );
    expect(created.status).toBe('success');
    expect(validated).toBe(true);
    expect(collective.get('middleware-external')).toMatchObject({
      middleware: [{ id: 'append', type: 'custom:append', config: { text: 'hi' } }],
      middlewareRevision: 0,
    });
  });

  it('rejects create with invalid harness values and empty name', async () => {
    const { context, collective } = await setup();
    const invalidCases: Array<[string, Record<string, unknown>, string]> = [
      ['timeoutMs 0', { adapter: 'opencode', timeoutMs: 0 }, 'timeoutMs'],
      ['empty command', { adapter: 'opencode', command: '   ' }, 'command'],
      ['empty model', { adapter: 'opencode', model: '' }, 'model'],
      ['non-object options', { adapter: 'opencode', options: [] }, 'options'],
      [
        'missing message placeholder',
        { adapter: 'opencode', promptTemplate: '{{history}}' },
        'message',
      ],
      [
        'missing approval placeholder',
        { adapter: 'opencode', approvalPromptTemplate: '{{history}}' },
        'approvalDecisions',
      ],
      [
        'unknown prompt variable',
        { adapter: 'opencode', promptTemplate: '{{message}} {{bogus}}' },
        'bogus',
      ],
      [
        'invalid mcp server name',
        { adapter: 'opencode', mcp: { serverName: 'bad name' } },
        'serverName',
      ],
      [
        'invalid system prompt mode',
        { adapter: 'opencode', systemPromptMode: 'both' },
        'systemPromptMode',
      ],
    ];
    for (const [label, harness, expected] of invalidCases) {
      const result = await createExternalAgentTool.execute(
        { id: 'invalid-external', name: 'Invalid External', harness },
        context,
      );
      expect(result.status, label).toBe('error');
      expect(String((result as { error?: unknown }).error), label).toContain(expected);
      expect(collective.get('invalid-external'), label).toBeUndefined();
    }

    const emptyName = await createExternalAgentTool.execute(
      { id: 'empty-name', name: '  ', harness: { adapter: 'opencode' } },
      context,
    );
    expect(emptyName.status).toBe('error');
    expect(collective.get('empty-name')).toBeUndefined();
  });

  it('issues a bearer token once and refuses retired participants', async () => {
    const { context, collective } = await setup();
    context.secretStore = memorySecrets();
    await createExternalAgentTool.execute(
      { id: 'ext-1', name: 'External', harness: { adapter: 'opencode' } },
      context,
    );

    const issued = await issueExternalAgentTokenTool.execute({ id: 'ext-1' }, context);
    expect(issued.status).toBe('success');
    const data = issued.data as { token: string; participantId: string };
    expect(data.participantId).toBe('ext-1');
    expect(data.token).toMatch(/^legion_ext\./);
    const participantJson = await context.storage.read('collective/participants/ext-1.json');
    expect(participantJson).not.toContain(data.token);

    await collective.retire('ext-1');
    const retired = await issueExternalAgentTokenTool.execute({ id: 'ext-1' }, context);
    expect(retired.status).toBe('error');
    expect(String(retired.error)).toContain('retired');
  });

  it('fails token issuance with an explicit error when the secret store is unavailable', async () => {
    const { context } = await setup();
    await createExternalAgentTool.execute(
      { id: 'ext-1', name: 'External', harness: { adapter: 'opencode' } },
      context,
    );
    const result = await issueExternalAgentTokenTool.execute({ id: 'ext-1' }, context);
    expect(result.status).toBe('error');
    expect(String(result.error)).toContain('LEGION_SECRETS_KEY');
  });

  it('revokes a token and aborts only that participant’s active turns', async () => {
    const { context } = await setup();
    context.secretStore = memorySecrets();
    const turns = new ExternalTurnRegistry();
    context.externalTurns = turns;
    await createExternalAgentTool.execute(
      { id: 'ext-1', name: 'External One', harness: { adapter: 'opencode' } },
      context,
    );
    await createExternalAgentTool.execute(
      { id: 'ext-2', name: 'External Two', harness: { adapter: 'opencode' } },
      context,
    );
    const first = turns.create({
      participantId: 'ext-1',
      conversationId: 'conv-1',
      context,
      controller: new AbortController(),
    });
    const second = turns.create({
      participantId: 'ext-2',
      conversationId: 'conv-1',
      context,
      controller: new AbortController(),
    });
    await issueExternalAgentTokenTool.execute({ id: 'ext-1' }, context);

    const revoked = await revokeExternalAgentTokenTool.execute({ id: 'ext-1' }, context);
    expect(revoked).toEqual({ status: 'success', data: { participantId: 'ext-1', revoked: true } });
    expect(first.controller.signal.aborted).toBe(true);
    expect(second.controller.signal.aborted).toBe(false);
  });

  it('clears base fields in an environment overlay rather than reverting to base', async () => {
    const { context, collective } = await setup();
    const created = await createExternalAgentTool.execute(
      {
        id: 'env-external',
        name: 'Env External',
        harness: { adapter: 'opencode' },
        approvalAuthority: { tools: '*' },
        defaultWorkspace: 'workspace-1',
        workspaceRoot: '/tmp',
        groups: ['core'],
        contacts: ['operator'],
        contactGroups: ['team'],
      },
      context,
    );
    expect(created.status).toBe('success');

    const modified = await modifyExternalAgentTool.execute(
      {
        id: 'env-external',
        environment: 'staging',
        approvalAuthority: null,
        defaultWorkspace: null,
        workspaceRoot: null,
        groups: null,
        contacts: null,
        contactGroups: null,
      },
      context,
    );
    expect(modified.status).toBe('success');

    const effective = await collective.getEffective('env-external', 'staging');
    expect(effective).toBeDefined();
    expect(effective?.approvalAuthority).toBeUndefined();
    expect(effective?.defaultWorkspace).toBeUndefined();
    expect(effective?.workspaceRoot).toBeUndefined();
    expect(effective?.groups).toBeUndefined();
    expect(effective?.contacts).toBeUndefined();
    expect(effective?.contactGroups).toBeUndefined();

    const base = collective.getBase('env-external');
    expect(base?.groups).toEqual(['core']);
    expect(base?.contacts).toEqual(['operator']);
    expect(base?.contactGroups).toEqual(['team']);
    expect(base?.workspaceRoot).toBe('/tmp');
  });
});
