import type { EnvironmentConfig, MCPServerConfig, WorkspaceConfig } from '../src/index.js';

type Equal<TLeft, TRight> =
  (<T>() => T extends TLeft ? 1 : 2) extends <T>() => T extends TRight ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type EnvironmentsIsOptional = Expect<
  Equal<{} extends Pick<WorkspaceConfig, 'environments'> ? true : false, true>
>;
type McpEnabledIsOptional = Expect<
  Equal<{} extends Pick<MCPServerConfig, 'enabled'> ? true : false, true>
>;

const workspace = { version: '2', environments: ['dev', 'prod'] } satisfies WorkspaceConfig;
const env: EnvironmentConfig = { logging: { level: 'debug' }, routing: { models: {} } };

void [
  workspace,
  env,
  null as unknown as EnvironmentsIsOptional,
  null as unknown as McpEnabledIsOptional,
];
