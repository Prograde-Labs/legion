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
});
