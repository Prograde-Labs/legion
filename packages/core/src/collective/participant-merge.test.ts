import { describe, expect, it } from 'vitest';
import type { AgentConfig } from '@legion-collective/types';
import { mergeParticipantPatch, validateEffectiveParticipant } from './participant-merge.js';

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
