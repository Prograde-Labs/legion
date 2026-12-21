import { describe, expect, it } from 'vitest';
import type { AgentConfig } from '@legion-collective/types';
import {
  mergeParticipantPatch,
  validateEffectiveParticipant,
  validateParticipantShape,
} from './participant-merge.js';

const base: AgentConfig = {
  id: 'assistant',
  name: 'Assistant',
  type: 'agent',
  tools: { communicate: 'auto', file_write: 'auto' },
  systemPrompt: 'Base prompt',
  model: { model: 'gpt-4o', temperature: 0.2 },
  maxIterations: 20,
  status: 'active',
  groups: ['core'],
};

describe('mergeParticipantPatch', () => {
  it('replaces top-level fields and arrays', () => {
    const merged = mergeParticipantPatch(base, { name: 'Prod Assistant', groups: ['prod'] });
    expect(merged.name).toBe('Prod Assistant');
    expect(merged.groups).toEqual(['prod']);
    expect(merged.systemPrompt).toBe('Base prompt');
  });

  it('merges tools key-by-key and removes null entries', () => {
    const merged = mergeParticipantPatch(base, {
      tools: { file_write: 'requires_approval', communicate: null, new_tool: 'auto' },
    });
    expect(merged.tools).toEqual({ file_write: 'requires_approval', new_tool: 'auto' });
  });

  it('removes a key with null', () => {
    expect(mergeParticipantPatch(base, { groups: null }).groups).toBeUndefined();
  });

  it('removes the tools field with null', () => {
    expect(mergeParticipantPatch(base, { tools: null }).tools).toBeUndefined();
  });

  it('removes middleware with null and bumps the revision', () => {
    const merged = mergeParticipantPatch(
      { ...base, middleware: [{ id: 'm', type: 't', config: {} }], middlewareRevision: 2 },
      { middleware: null },
    );
    expect(merged.middleware).toBeUndefined();
    expect(merged.middlewareRevision).toBe(3);
  });

  it('clones tool policy objects from the patch', () => {
    const policy = { policy: 'requires_approval' as const };
    const patch = { tools: { file_write: policy } };
    const merged = mergeParticipantPatch(base, patch);
    (merged.tools.file_write as { policy: string }).policy = 'auto';
    expect(policy.policy).toBe('requires_approval');
  });

  it('retires via status', () => {
    expect(mergeParticipantPatch(base, { status: 'retired' }).status).toBe('retired');
  });

  it('creates an env-only participant from a complete patch', () => {
    const merged = mergeParticipantPatch(undefined, {
      id: 'dev-only',
      name: 'Dev Only',
      type: 'agent',
      tools: {},
      systemPrompt: 'dev',
      model: { model: 'gpt-4o' },
      maxIterations: 5,
      status: 'active',
    });
    expect(merged.id).toBe('dev-only');
  });

  it('bumps middleware revision when middleware is patched without a revision', () => {
    const merged = mergeParticipantPatch(
      { ...base, middleware: [], middlewareRevision: 2 },
      { middleware: [{ id: 'm', type: 't', config: {} }] },
    );
    expect(merged.middlewareRevision).toBe(3);
  });

  it('uses the max revision when the patch supplies one', () => {
    const merged = mergeParticipantPatch(
      { ...base, middlewareRevision: 2 },
      { middleware: [{ id: 'm', type: 't', config: {} }], middlewareRevision: 7 },
    );
    expect(merged.middlewareRevision).toBe(7);
  });
});

describe('validateEffectiveParticipant', () => {
  it('accepts a valid agent', () => {
    expect(validateEffectiveParticipant(base)).toEqual([]);
  });

  it('reports missing type-specific fields', () => {
    expect(validateEffectiveParticipant({ ...base, systemPrompt: '' }).join(' ')).toMatch(
      /systemPrompt/,
    );
  });

  it('reports invalid tool policies', () => {
    expect(
      validateEffectiveParticipant({ ...base, tools: { file_write: 'nope' as never } }).join(' '),
    ).toMatch(/tools\.file_write/);
  });
});

describe('external participant validation', () => {
  const base = {
    id: 'external-1',
    name: 'External One',
    type: 'external' as const,
    tools: { communicate: 'auto' as const },
    harness: { adapter: 'opencode', timeoutMs: 60000 },
  };

  it('accepts an external participant with a harness config', () => {
    expect(validateParticipantShape(base)).toEqual([]);
    expect(validateEffectiveParticipant(base)).toEqual([]);
  });

  it('requires harness.adapter and a positive integer timeout', () => {
    expect(validateEffectiveParticipant({ ...base, harness: { adapter: '' } })).toContain(
      'external.harness.adapter is required',
    );
    expect(
      validateEffectiveParticipant({
        ...base,
        harness: { adapter: 'opencode', timeoutMs: 0 },
      }),
    ).toContain('external.harness.timeoutMs must be a positive integer');
  });

  it('accepts configurable prompt, system prompt, and MCP settings', () => {
    expect(
      validateEffectiveParticipant({
        ...base,
        harness: {
          adapter: 'claude-code',
          promptTemplate: '{{history}}\n{{message}}',
          approvalPromptTemplate: 'Decision: {{approvalDecisions}}',
          systemPrompt: 'Be concise.',
          systemPromptMode: 'replace',
          mcp: { serverName: 'tools', instructions: 'Use tools carefully.' },
        },
      }),
    ).toEqual([]);
  });

  it('rejects invalid templates, system prompt modes, and MCP settings', () => {
    expect(
      validateEffectiveParticipant({
        ...base,
        harness: { adapter: 'opencode', promptTemplate: '{{history}}' },
      }).join(' '),
    ).toContain('promptTemplate must contain {{message}}');
    expect(
      validateEffectiveParticipant({
        ...base,
        harness: { adapter: 'opencode', promptTemplate: '{{message}} {{bogus}}' },
      }).join(' '),
    ).toContain('unknown variable {{bogus}}');
    expect(
      validateEffectiveParticipant({
        ...base,
        harness: { adapter: 'opencode', approvalPromptTemplate: '{{history}}' },
      }).join(' '),
    ).toContain('approvalPromptTemplate must contain {{approvalDecisions}}');
    expect(
      validateEffectiveParticipant({
        ...base,
        harness: { adapter: 'opencode', systemPromptMode: 'middle' as never },
      }).join(' '),
    ).toContain('systemPromptMode');
    expect(
      validateEffectiveParticipant({
        ...base,
        harness: { adapter: 'opencode', mcp: { serverName: 'bad name' } },
      }).join(' '),
    ).toContain('mcp.serverName');
  });
});
