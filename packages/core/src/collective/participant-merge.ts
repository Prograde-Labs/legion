import type { ParticipantConfig, ToolPolicy } from '@legion-collective/types';
import { validateToolPolicy } from '../auth/validateToolPolicy.js';
import { validateExternalTemplate } from '../external/prompt.js';

export type ParticipantPatch = Record<string, unknown>;

const PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const PARTICIPANT_TYPES = new Set(['agent', 'service', 'user', 'mock', 'external']);

export function mergeParticipantPatch(
  base: ParticipantConfig | undefined,
  patch: ParticipantPatch,
): ParticipantConfig {
  const result: Record<string, unknown> = base
    ? (structuredClone(base) as unknown as Record<string, unknown>)
    : {};
  const baseRevision = base?.middlewareRevision ?? 0;

  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[key];
    } else if (key === 'tools') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('participant patch tools must be an object');
      }
      const merged: Record<string, ToolPolicy> = {
        ...((result.tools as Record<string, ToolPolicy>) ?? {}),
      };
      for (const [tool, policy] of Object.entries((value ?? {}) as Record<string, unknown>)) {
        if (policy === null) delete merged[tool];
        else merged[tool] = structuredClone(policy) as ToolPolicy;
      }
      result.tools = merged;
    } else {
      result[key] = structuredClone(value);
    }
  }

  if (Object.hasOwn(patch, 'middleware') || Object.hasOwn(patch, 'middlewareRevision')) {
    const patchRevision =
      typeof patch.middlewareRevision === 'number' ? patch.middlewareRevision : undefined;
    if (Object.hasOwn(patch, 'middleware') && patchRevision === undefined) {
      result.middlewareRevision = baseRevision + 1;
    } else if (patchRevision !== undefined) {
      result.middlewareRevision = Math.max(baseRevision, patchRevision);
    }
  }

  return result as unknown as ParticipantConfig;
}

/**
 * Shape checks that apply to every record, including legacy base files whose
 * optional agent/service fields may be absent. Effective participants get the
 * stricter `validateEffectiveParticipant`.
 */
export function validateParticipantShape(config: ParticipantConfig): string[] {
  const errors: string[] = [];

  if (typeof config.id !== 'string' || !PARTICIPANT_ID_PATTERN.test(config.id)) {
    errors.push('id must match ^[A-Za-z0-9][A-Za-z0-9_-]*$ (letters, digits, "-", "_"; no dots)');
  }
  if (typeof config.name !== 'string' || config.name.trim() === '') {
    errors.push('name must be a non-empty string');
  }
  if (!PARTICIPANT_TYPES.has(config.type)) {
    errors.push('type must be one of agent, service, user, mock, external');
  }
  if (typeof config.tools !== 'object' || config.tools === null || Array.isArray(config.tools)) {
    errors.push('tools must be an object');
  } else {
    for (const [tool, policy] of Object.entries(config.tools)) {
      const result = validateToolPolicy(undefined, policy);
      if (!result.ok) errors.push(`tools.${tool}: ${result.error}`);
    }
  }
  return errors;
}

export function validateEffectiveParticipant(config: ParticipantConfig): string[] {
  const errors = validateParticipantShape(config);
  if (config.type === 'agent') {
    if (typeof config.model?.model !== 'string' || config.model.model.trim() === '') {
      errors.push('agent.model.model is required');
    }
    if (typeof config.systemPrompt !== 'string' || config.systemPrompt.trim() === '') {
      errors.push('agent.systemPrompt is required');
    }
    if (!Number.isInteger(config.maxIterations) || config.maxIterations < 1) {
      errors.push('agent.maxIterations must be a positive integer');
    }
  }
  if (config.type === 'service') {
    if (typeof config.module !== 'string' || config.module.trim() === '') {
      errors.push('service.module is required');
    }
  }
  if (config.type === 'mock') {
    if (!Array.isArray(config.responses)) errors.push('mock.responses must be an array');
  }
  if (config.type === 'external') {
    const harness = config.harness;
    if (typeof harness?.adapter !== 'string' || harness.adapter.trim() === '') {
      errors.push('external.harness.adapter is required');
    }
    if (
      harness?.command !== undefined &&
      (typeof harness.command !== 'string' || harness.command.trim() === '')
    ) {
      errors.push('external.harness.command must be a non-empty string');
    }
    if (
      harness?.model !== undefined &&
      (typeof harness.model !== 'string' || harness.model.trim() === '')
    ) {
      errors.push('external.harness.model must be a non-empty string');
    }
    if (
      harness?.timeoutMs !== undefined &&
      (!Number.isInteger(harness.timeoutMs) || harness.timeoutMs < 1)
    ) {
      errors.push('external.harness.timeoutMs must be a positive integer');
    }
    if (
      harness?.options !== undefined &&
      (typeof harness.options !== 'object' ||
        harness.options === null ||
        Array.isArray(harness.options))
    ) {
      errors.push('external.harness.options must be an object');
    }
    if (harness?.promptTemplate !== undefined) {
      if (typeof harness.promptTemplate !== 'string') {
        errors.push('external.harness.promptTemplate must be a non-empty string');
      } else {
        const problem = validateExternalTemplate(harness.promptTemplate, 'prompt');
        if (problem) errors.push(`external.harness.${problem}`);
      }
    }
    if (harness?.approvalPromptTemplate !== undefined) {
      if (typeof harness.approvalPromptTemplate !== 'string') {
        errors.push('external.harness.approvalPromptTemplate must be a non-empty string');
      } else {
        const problem = validateExternalTemplate(harness.approvalPromptTemplate, 'approval');
        if (problem) errors.push(`external.harness.${problem}`);
      }
    }
    if (harness?.systemPrompt !== undefined && typeof harness.systemPrompt !== 'string') {
      errors.push('external.harness.systemPrompt must be a string');
    }
    if (
      harness?.systemPromptMode !== undefined &&
      harness.systemPromptMode !== 'append' &&
      harness.systemPromptMode !== 'replace'
    ) {
      errors.push('external.harness.systemPromptMode must be "append" or "replace"');
    }
    if (harness?.mcp !== undefined) {
      if (typeof harness.mcp !== 'object' || harness.mcp === null || Array.isArray(harness.mcp)) {
        errors.push('external.harness.mcp must be an object');
      } else {
        if (
          harness.mcp.serverName !== undefined &&
          (typeof harness.mcp.serverName !== 'string' ||
            !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(harness.mcp.serverName.trim()))
        ) {
          errors.push('external.harness.mcp.serverName must match ^[A-Za-z0-9][A-Za-z0-9_-]*$');
        }
        if (
          harness.mcp.instructions !== undefined &&
          typeof harness.mcp.instructions !== 'string'
        ) {
          errors.push('external.harness.mcp.instructions must be a string');
        }
      }
    }
  }

  return errors;
}
