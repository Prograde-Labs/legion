import type {
  ConnectorConfig,
  EnvironmentConfig,
  MCPServerConfig,
  WorkspaceConfig,
} from '@legion-collective/types';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deepMerge<T extends object>(base: T, override: object): T {
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMerge(existing, value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

function mergeNamedArray<T extends { name: string }>(
  base: T[] | undefined,
  overlay: T[] | undefined,
): T[] | undefined {
  if (overlay === undefined) return base;
  if (overlay.length === 0) return base;
  const merged = new Map<string, T>();
  for (const entry of base ?? []) merged.set(entry.name, entry);
  for (const entry of overlay) {
    const existing = merged.get(entry.name);
    merged.set(entry.name, existing ? (deepMerge(existing, entry) as T) : structuredClone(entry));
  }
  return [...merged.values()];
}

function assertUniqueNames(entries: Array<{ name: string }> | undefined, kind: string): void {
  if (!entries) return;
  const names = new Set<string>();
  for (const entry of entries) {
    if (names.has(entry.name)) {
      throw new Error(`duplicate ${kind} name "${entry.name}" after environment merge`);
    }
    names.add(entry.name);
  }
}

export function mergeEnvironmentConfig(
  base: WorkspaceConfig,
  overlay: EnvironmentConfig,
): WorkspaceConfig {
  const rest = { ...overlay };
  const connectors = rest.connectors;
  const mcpServers = rest.mcpServers;
  delete rest.connectors;
  delete rest.mcpServers;
  delete rest.environments;
  delete rest.routing;
  const merged = deepMerge(base, rest) as WorkspaceConfig;
  if (connectors !== undefined) {
    merged.connectors = mergeNamedArray<ConnectorConfig>(base.connectors, connectors);
  }
  if (mcpServers !== undefined) {
    merged.mcpServers = mergeNamedArray<MCPServerConfig>(base.mcpServers, mcpServers);
  }
  // The env overlay cannot redefine the allow-list; it is read from base config.
  merged.environments = base.environments;
  assertUniqueNames(merged.connectors, 'connector');
  assertUniqueNames(merged.mcpServers, 'MCP server');
  return merged;
}
