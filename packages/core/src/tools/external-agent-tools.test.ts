import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import { ToolRegistry } from './ToolRegistry.js';
import { createExternalAgentTool, modifyExternalAgentTool } from './external-agent-tools.js';
import type { ToolContext } from './Tool.js';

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

  it('rejects create with invalid harness values and empty name', async () => {
    const { context, collective } = await setup();
    const invalidCases: Array<[string, Record<string, unknown>, string]> = [
      ['timeoutMs 0', { adapter: 'opencode', timeoutMs: 0 }, 'timeoutMs'],
      ['empty command', { adapter: 'opencode', command: '   ' }, 'command'],
      ['empty model', { adapter: 'opencode', model: '' }, 'model'],
      ['non-object options', { adapter: 'opencode', options: [] }, 'options'],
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
