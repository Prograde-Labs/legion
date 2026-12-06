import { normalizeToolPolicy, type ToolPolicy, type ToolScope } from '@legion-collective/types';

export interface ToolOverride {
  tool: string;
  source: string;
  enabled: boolean;
  requireApproval: boolean;
  scope?: ToolScope;
}

export function toToolOverrides(policies: Record<string, ToolPolicy>): ToolOverride[] {
  return Object.entries(policies).flatMap(([tool, value]) => {
    const normalized = normalizeToolPolicy(value);
    if (!normalized) return [];
    return [
      {
        tool,
        source: 'built-in',
        enabled: true,
        requireApproval: normalized.policy === 'requires_approval',
        ...(normalized.scope ? { scope: normalized.scope } : {}),
      },
    ];
  });
}

export function toToolPolicies(overrides: ToolOverride[]): Record<string, ToolPolicy> {
  return Object.fromEntries(
    overrides
      .filter((override) => override.enabled)
      .map((override) => {
        const policy = override.requireApproval ? 'requires_approval' : 'auto';
        const scope = override.scope;
        return [override.tool, scope && Object.keys(scope).length > 0 ? { policy, scope } : policy];
      }),
  );
}
