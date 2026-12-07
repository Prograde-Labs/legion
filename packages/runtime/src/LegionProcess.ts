import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolPolicy } from '@legion-collective/types';
import {
  // Core engine
  Collective,
  resolveParticipantWorkspaceRoot,
  ConversationThread,
  EventBus,
  FileConversationStore,
  FileCredentialStore,
  FileSecretStore,
  FileStorage,
  RuntimeRegistry,
  MessageRouter,
  ToolRegistry,
  AuthEngine,
  PendingApprovalRegistry,
  ProcessManager,
  ConnectorRegistry,
  UserDeliveryRuntime,
  AgentRuntime,
  MockRuntime,
  ServiceManager,
  CodexAuthStore,
  SystemProviderStore,
  ModelRouter,
  ModelsDevPricingSource,
  UsageCalculator,
  MiddlewareRegistry,
  MiddlewareRunner,
  MiddlewareLifecycle,
  loadWorkspaceMiddleware,
  registerBuiltinMiddleware,
  SkillRegistry,
  // External connectors
  loadExternalConnectors,
  // Global tools
  communicateTool,
  approvalResponseTool,
  managementTools,
  userTools,
  USER_SUBSCRIPTION_TOOL_NAMES,
  setApprovalAuthorityTool,
  fileTools,
  processTools,
  // Streaming / subscription tools
  cancelStreamTool,
  watchConversationsTool,
  watchParticipantsTool,
  watchActivityTool,
  watchConversationTool,
  watchProcessTool,
  createListMiddlewareTool,
  // MCP
  loadMCPSources,
  type ToolSource,
  // Environment
  deepMerge,
  mergeEnvironmentConfig,
  validateEnvironmentConfig,
  resolveEnvironment,
  validateEnvironmentAllowList,
  // Types
  type WorkspaceConfig,
  type ToolContext,
  type Connector,
  type ConnectorContext,
  type ConnectorRuntimeDeps,
  type SecretStore,
  type MiddlewareLogger,
  BOOTSTRAP_OPERATOR_ID,
} from '@legion-collective/core';
import type {
  ConnectorConfig,
  EnvironmentConfig,
  LocalConfig,
  MCPServerConfig,
  ParticipantConfig,
  RoutingConfig,
  StreamChunk,
  SystemConfig,
  MiddlewareDiagnostic,
} from '@legion-collective/types';
import { WebConnector } from './server/WebConnector.js';
import { createRuntimeTools } from './server/runtime-tools.js';

export interface StartOptions {
  dev?: boolean;
  /** Environment label to activate. Falls back to `LEGION_ENV` when omitted. */
  environment?: string | null;
}

/** The assembled Legion runtime. Returned by `LegionProcess.start()`. */
export class LegionProcess {
  private constructor(
    readonly router: MessageRouter,
    readonly collective: Collective,
    readonly store: FileConversationStore,
    readonly credentials: FileCredentialStore,
    readonly services: ServiceManager,
    readonly connectors: ConnectorRegistry,
    readonly eventBus: EventBus,
    readonly skillRegistry: SkillRegistry,
    readonly toolRegistry: ToolRegistry,
    readonly middlewareRegistry: MiddlewareRegistry,
    readonly middlewareDiagnostics: readonly MiddlewareDiagnostic[],
    private readonly mcpSources: ToolSource[],
    private readonly processManager: ProcessManager,
    readonly connectorContext: ConnectorContext,
    private readonly connectorTools: Map<string, string[]>,
    readonly environment: string | null,
    readonly config: WorkspaceConfig,
  ) {}

  /**
   * Start the Legion process from `workspaceRoot`.
   * Follows the 11-step startup sequence from spec §8.
   */
  static async start(workspaceRoot: string, options: StartOptions = {}): Promise<LegionProcess> {
    // ── Step 1: Read system, workspace, and workspace-local config ───────────
    const systemConfigDir = join(homedir(), '.config', 'legion');
    const systemConfig = await loadSystemConfig();
    const workspaceConfig = await loadWorkspaceConfig(workspaceRoot);
    const allowedEnvironments = validateEnvironmentAllowList(workspaceConfig.environments);
    const environment = resolveEnvironment(
      options.environment === undefined ? process.env.LEGION_ENV : options.environment,
      allowedEnvironments,
    );
    const localConfig = await loadLocalConfig(workspaceRoot);
    const { routing: localRouting, ...localWorkspaceConfig } = localConfig;
    const envConfig = environment
      ? await loadEnvironmentConfig(workspaceRoot, environment)
      : undefined;
    const baseWithEnv = envConfig
      ? mergeEnvironmentConfig(workspaceConfig, envConfig)
      : workspaceConfig;
    const mergedConfig = deepMerge(baseWithEnv, localWorkspaceConfig) as WorkspaceConfig;
    const workspaceRouting = deepMerge(
      envConfig?.routing ?? {},
      localRouting ?? {},
    ) as RoutingConfig;
    const legionRoot = join(workspaceRoot, '.legion');
    await ensureGitignored(legionRoot, 'config.local.json');

    // ── Step 2: Load collective; seed bootstrap operator if empty ────────────
    const storage = new FileStorage(legionRoot);
    const collective = await Collective.load(storage, { environment });
    const credentials = new FileCredentialStore(storage);
    let secrets: FileSecretStore | undefined;
    const secretsKey = process.env.LEGION_SECRETS_KEY;
    if (secretsKey) {
      try {
        secrets = new FileSecretStore(storage.scope('secrets'), secretsKey);
      } catch (err) {
        console.warn(
          `[legion] secret store unavailable: ${err instanceof Error ? err.message : String(err)}`,
        );
        secrets = undefined;
      }
    } else {
      console.warn(
        '[legion] LEGION_SECRETS_KEY not set — participant secrets (e.g. Telegram bot tokens) unavailable',
      );
    }
    const seeded = await collective.seedDefaultsIfEmpty();
    if (seeded.length > 0) {
      const password = process.env.LEGION_BOOTSTRAP_PASSWORD ?? randomUUID();
      await credentials.setCredential(BOOTSTRAP_OPERATOR_ID, password);
      console.log(
        '\n  ┌─ Legion bootstrap ──────────────────────────────────────────────┐' +
          '\n  │  Username: ' +
          BOOTSTRAP_OPERATOR_ID +
          '                                          │' +
          '\n  │  Password: ' +
          password +
          '                                         │' +
          '\n  │  Store this password — it will not be shown again.              │' +
          '\n  └─────────────────────────────────────────────────────────────────┘\n',
      );
    }
    await ensureBootstrapRuntimeToolPolicies(collective);

    // ── Step 3: Initialise event bus, ConversationStore, and CredentialStore ─
    const eventBus = new EventBus();
    const store = new FileConversationStore(storage, eventBus);

    // ── Step 4: Register runtime factories ───────────────────────────────────
    const connectorRegistry = new ConnectorRegistry();
    const runtimeRegistry = new RuntimeRegistry();
    runtimeRegistry.registerFactory('user', (id) => new UserDeliveryRuntime(id, connectorRegistry));
    runtimeRegistry.registerFactory('mock', (id) => new MockRuntime(id));
    // agent and service factories registered after their dependencies are created (steps 5–8)

    // ── Step 5: Create core engine components ────────────────────────────────
    collective.eventBus = eventBus;
    const toolRegistry = new ToolRegistry();
    const authEngine = new AuthEngine();
    const pendingApprovalRegistry = await PendingApprovalRegistry.load(storage);
    await pendingApprovalRegistry.reconcileAutomationHelpers(store);

    const middlewareRegistry = new MiddlewareRegistry();
    const skillRegistry = await SkillRegistry.discover(workspaceRoot, homedir());
    let modelRouter!: ModelRouter;
    const builtins = registerBuiltinMiddleware({
      middlewareRegistry,
      skillRegistry,
      conversationStore: store,
      getModelMetadata: (modelId) => modelRouter.getModelMetadata(modelId),
    });
    const middlewareDiagnostics = await loadWorkspaceMiddleware(
      workspaceRoot,
      mergedConfig.middlewareModules ?? [],
      middlewareRegistry,
    );
    validateMiddlewareConfiguration(collective, middlewareRegistry, middlewareDiagnostics);

    let router!: MessageRouter;
    const middlewareRunner = new MiddlewareRunner({
      registry: middlewareRegistry,
      authEngine,
      toolRegistry,
      pendingApprovals: pendingApprovalRegistry,
      eventBus,
      logger: middlewareLogger,
      conversationStore: store,
      collective,
      workspaceRoot,
      environment,
      resolveWorkspaceRoot: (participant) =>
        resolveParticipantWorkspaceRoot(participant, mergedConfig, workspaceRoot),
      buildToolContext: (participant, conversation, signal) =>
        buildMiddlewareToolContext({
          participant,
          conversation,
          collective,
          toolRegistry,
          config: mergedConfig,
          eventBus,
          storage,
          collectiveWorkspaceRoot: workspaceRoot,
          authEngine,
          pendingApprovalRegistry,
          messageRouter: router,
          conversationStore: store,
          middlewareValidator: middlewareRegistry,
          secrets,
          signal,
          environment,
          allowedEnvironments: workspaceConfig.environments,
        }),
    });
    const middlewareLifecycle = new MiddlewareLifecycle(middlewareRunner, eventBus);
    router = new MessageRouter(
      store,
      runtimeRegistry,
      collective,
      eventBus,
      middlewareLifecycle,
      middlewareRunner,
      mergedConfig.communication,
    );

    // ── Step 5b: Create system provider store + model router ─────────────────
    const systemStorage = new FileStorage(systemConfigDir);
    const codexAuth = new CodexAuthStore(join(systemConfigDir, 'providers', '.codex-auth'));
    const systemStore = new SystemProviderStore(systemStorage, codexAuth);
    const systemRouting = deepMerge({}, systemConfig.routing ?? {}) as RoutingConfig;
    modelRouter = new ModelRouter(systemStore, systemRouting, workspaceRouting);
    const saveSystemRouting = async (routing: RoutingConfig): Promise<void> => {
      const current = await loadSystemConfig();
      await writeJsonFile(join(systemConfigDir, 'config.json'), deepMerge(current, { routing }));
    };
    const saveWorkspaceRouting = async (routing: RoutingConfig): Promise<void> => {
      const current = await loadLocalConfig(workspaceRoot);
      await writeJsonFile(join(legionRoot, 'config.local.json'), deepMerge(current, { routing }));
    };

    // ── Step 5c: Create ProcessManager and reconcile stale processes ──────────
    const processManager = new ProcessManager({ storage, workspaceRoot });
    await processManager.reconcileOnStartup();

    // ── Step 6: Register global tools ────────────────────────────────────────
    toolRegistry.register(communicateTool);
    for (const tool of builtins.tools) {
      toolRegistry.register(tool);
    }
    toolRegistry.register(approvalResponseTool);
    for (const tool of managementTools) {
      toolRegistry.register(tool);
    }
    for (const tool of userTools) {
      toolRegistry.register(tool);
    }
    toolRegistry.register(setApprovalAuthorityTool);
    for (const tool of fileTools) {
      toolRegistry.register(tool);
    }
    for (const tool of processTools) {
      toolRegistry.register(tool);
    }
    // Streaming / subscription tools
    toolRegistry.register(cancelStreamTool);
    toolRegistry.register(watchConversationsTool);
    toolRegistry.register(watchParticipantsTool);
    toolRegistry.register(watchActivityTool);
    toolRegistry.register(watchConversationTool);
    toolRegistry.register(watchProcessTool);
    toolRegistry.register(
      createListMiddlewareTool({
        definitions: middlewareRegistry.list(),
        diagnostics: middlewareDiagnostics,
      }),
    );
    const runtimeTools = createRuntimeTools({
      systemStore,
      systemRouting,
      workspaceRouting,
      saveSystemRouting,
      saveWorkspaceRouting,
      pendingApprovalRegistry,
      authEngine,
      codexAuth,
      // Read live workspace state, not the startup snapshot: save_mcp_sources
      // writes .legion/config.json, and list_mcp_sources must read back what
      // was saved (spec §6 read-back contract).
      getMCPServers: async () => {
        const { config } = await loadEffectiveWorkspaceConfig(workspaceRoot, environment);
        return config.mcpServers ?? [];
      },
      saveMCPServers: async (servers: MCPServerConfig[]) => {
        const configPath = join(workspaceRoot, '.legion', 'config.json');
        const current = await loadWorkspaceConfig(workspaceRoot);
        current.mcpServers = servers;
        await writeJsonFile(configPath, current);
      },
    });
    for (const tool of runtimeTools) {
      toolRegistry.register(tool);
    }

    // ── Step 7: Load MCP tool sources ────────────────────────────────────────
    const mcpSources = await loadMCPSources(mergedConfig.mcpServers ?? [], toolRegistry);

    // ── Step 8: Create ServiceManager + register service runtime factory ─────
    const serviceManager = new ServiceManager({
      collective,
      store,
      toolRegistry,
      authEngine,
      pendingApprovalRegistry,
      middlewareConfigurationValidator: middlewareRegistry,
      messageRouter: router,
      eventBus,
      storage,
      workspaceConfig: mergedConfig,
      workspaceRoot,
      environment,
    });

    // Load all service participants
    for (const participant of collective.listActive()) {
      if (participant.type === 'service') {
        await serviceManager.loadService(participant);
      }
    }

    // Register service runtime factory using the cached ServiceRuntime instances
    runtimeRegistry.registerFactory('service', (id) => serviceManager.getRuntime(id));

    // Register agent factory
    const pricingSource = new ModelsDevPricingSource(join(systemConfigDir, 'cache', 'models-dev'));
    const usageCalculator = new UsageCalculator(pricingSource, (providerId: string) =>
      systemStore.get(providerId).then((p) => p ?? undefined),
    );
    runtimeRegistry.registerFactory('agent', (id) => {
      return new AgentRuntime(id, modelRouter, usageCalculator);
    });

    // ── Step 9: Initialise web connector ─────────────────────────────────────
    const port = process.env.PORT
      ? parseInt(process.env.PORT, 10)
      : (mergedConfig.server?.port ?? 3000);
    if (isNaN(port)) {
      throw new Error(`Invalid PORT env var: "${process.env.PORT}" — must be a number`);
    }
    const webConnectorConfig = { ...(mergedConfig.server ?? {}), port };
    const _dirname = fileURLToPath(new URL('.', import.meta.url));

    const dev = options.dev ?? false;
    // In dev mode, point Vite at the web package source root (contains index.html + src/).
    // In production, serve the pre-built static files from web/dist/.
    const webSrcPath = dev
      ? join(_dirname, '..', '..', 'web') // packages/runtime/src/ → packages/web/
      : undefined;
    const webDistPath = dev ? undefined : join(_dirname, '..', '..', 'web', 'dist'); // packages/runtime/dist/ → packages/web/dist/

    const webConnector = new WebConnector({
      collective,
      credentials,
      eventBus,
      processManager,
      serverConfig: webConnectorConfig,
      webDistPath,
      webSrcPath,
      dev,
      environment,
    });

    connectorRegistry.register(webConnector);

    const connectorContext: ConnectorContext = buildConnectorContext({
      router,
      toolRegistry,
      authEngine,
      connectorRegistry,
      collective,
      store,
      pendingApprovalRegistry,
      eventBus,
      storage,
      config: mergedConfig,
      workspaceRoot,
      serviceManager,
      processManager,
      middlewareRegistry,
      secrets,
      credentials,
      environment,
      allowedEnvironments: workspaceConfig.environments,
    });

    const connectorTools = new Map<string, string[]>();
    await webConnector.start(connectorContext);
    try {
      const webTools = registerConnectorTools(webConnector, toolRegistry);
      if (webTools.length > 0) connectorTools.set(webConnector.name, webTools);
    } catch (error) {
      console.warn(
        `[legion] web connector tools failed to register: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // Load and start configured external connectors (spec §4.3) — started with the
    // same shared ConnectorContext as builtins, then registered for routing/stop().
    if ((mergedConfig.connectors?.length ?? 0) > 0) {
      const { toolsByConnector } = await startExternalConnectors({
        entries: mergedConfig.connectors ?? [],
        workspaceRoot,
        connectorRegistry,
        toolRegistry,
        runtimeDeps: { collective, secrets },
        context: connectorContext,
      });
      for (const [name, names] of toolsByConnector) connectorTools.set(name, names);
    }

    // ── Step 10: Auto-start services ─────────────────────────────────────────
    await serviceManager.autoStart();

    // ── Step 11: Emit process:ready ───────────────────────────────────────────
    eventBus.emit('process:ready', { workspaceRoot, environment });

    return new LegionProcess(
      router,
      collective,
      store,
      credentials,
      serviceManager,
      connectorRegistry,
      eventBus,
      skillRegistry,
      toolRegistry,
      middlewareRegistry,
      middlewareDiagnostics,
      mcpSources,
      processManager,
      connectorContext,
      connectorTools,
      environment,
      mergedConfig,
    );
  }

  /** Graceful shutdown: stop all services, connectors, and MCP sources. */
  async stop(): Promise<void> {
    // Kill all running processes
    await this.processManager.shutdown().catch(() => undefined);
    // Stop all running services
    for (const { participantId } of this.services.getAll()) {
      try {
        await this.services.stopService(participantId);
      } catch {
        // Best-effort; log but don't prevent other shutdowns.
      }
    }
    // Stop all connectors
    await shutdownConnectors({
      connectors: this.connectors,
      toolRegistry: this.toolRegistry,
      connectorTools: this.connectorTools,
    });
    // Unload MCP sources
    for (const source of this.mcpSources) {
      try {
        await source.unload?.();
      } catch {
        // Best-effort.
      }
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const RUNTIME_TOOL_NAMES = [
  'list_providers',
  'save_provider',
  'delete_provider',
  'list_models',
  'get_routing',
  'save_routing',
  'list_pending_approvals',
  'list_mcp_sources',
  'save_mcp_sources',
  'list_middleware',
  'list_skills',
  'openai_login_start',
  'openai_login_poll',
  'openai_auth_status',
  'openai_logout',
  'openai_usage',
] as const;

const SUBSCRIPTION_TOOL_NAMES = [
  'cancel_stream',
  'watch_conversations',
  'watch_participants',
  'watch_activity',
  'watch_conversation',
  'watch_process',
] as const;

const OLD_RUNTIME_TOOL_NAMES = [
  'configure_provider',
  'list_credentials',
  'set_credential_with_meta',
] as const;

// USER_SUBSCRIPTION_TOOL_NAMES lives in core (user-tools) so create_user and the
// boot grant cannot drift: approval events, conversation-list updates,
// per-conversation messages, stream cancel, and the authoritative
// pending-approval list (already scoped server-side). None of these can mutate
// tool policies, credentials, or provider/MCP config.

function withRuntimeGrants(
  tools: Record<string, ToolPolicy>,
  names: readonly string[],
  removeOldRuntimeNames = false,
): {
  tools: Record<string, ToolPolicy>;
  changed: boolean;
} {
  const next = { ...tools };
  let changed = false;
  for (const name of names) {
    if (!(name in next)) {
      next[name] = 'auto';
      changed = true;
    }
  }
  if (removeOldRuntimeNames) {
    for (const name of OLD_RUNTIME_TOOL_NAMES) {
      if (name in next) {
        delete next[name];
        changed = true;
      }
    }
  }
  return { tools: next, changed };
}

const OPERATOR_GRANTS = [...RUNTIME_TOOL_NAMES, ...SUBSCRIPTION_TOOL_NAMES];

/**
 * Grant the runtime/subscription tools at boot. Edits are derived from the
 * record being written (base for base writes, the active env patch for env-only
 * users), never from the effective view, so environment overrides are not baked
 * into base files.
 */
export async function ensureBootstrapRuntimeToolPolicies(collective: Collective): Promise<void> {
  const environment = collective.environment;
  const operatorBase = collective.getBase(BOOTSTRAP_OPERATOR_ID);
  if (operatorBase) {
    const { tools, changed } = withRuntimeGrants(operatorBase.tools, OPERATOR_GRANTS, true);
    if (changed) await collective.update(BOOTSTRAP_OPERATOR_ID, { tools });
  } else {
    const operator = collective.get(BOOTSTRAP_OPERATOR_ID);
    if (operator) {
      const { tools, changed } = withRuntimeGrants(operator.tools, OPERATOR_GRANTS, true);
      if (changed) await collective.update(BOOTSTRAP_OPERATOR_ID, { tools }, { environment });
    }
  }

  // Non-operator users (approvers/participants) get only the read/subscription
  // tools, so the shell and thread can stream approvals/messages without the
  // participant needing watch_activity granted explicitly.
  for (const participant of collective.listBase()) {
    if (participant.type !== 'user') continue;
    const { tools, changed } = withRuntimeGrants(participant.tools, USER_SUBSCRIPTION_TOOL_NAMES);
    if (changed) await collective.update(participant.id, { tools });
  }
  if (environment) {
    for (const id of collective.allParticipantIds()) {
      if (collective.getBase(id)) continue;
      const participant = collective.get(id);
      if (!participant || participant.type !== 'user') continue;
      const { tools, changed } = withRuntimeGrants(participant.tools, USER_SUBSCRIPTION_TOOL_NAMES);
      if (changed) await collective.update(id, { tools }, { environment });
    }
  }
}

function validateMiddlewareConfiguration(
  collective: Collective,
  registry: MiddlewareRegistry,
  diagnostics: MiddlewareDiagnostic[],
): void {
  for (const participant of collective.list()) {
    const ids = new Set<string>();
    for (const instance of participant.middleware ?? []) {
      const errors: string[] = [];
      if (ids.has(instance.id)) errors.push('duplicate middleware instance id');
      ids.add(instance.id);
      errors.push(...registry.validateConfig(instance.type, instance.config));
      if (errors.length === 0) continue;

      let diagnostic = diagnostics.find((entry) => entry.type === instance.type);
      if (!diagnostic) {
        diagnostic = {
          type: instance.type,
          source: 'workspace:<unavailable>',
          status: 'error',
          error: 'Middleware type unavailable',
          configurationErrors: [],
        };
        diagnostics.push(diagnostic);
      }
      diagnostic.configurationErrors.push({
        participantId: participant.id,
        instanceId: instance.id,
        errors: [...errors],
      });
      if (instance.enabled !== false) {
        throw new Error(
          `Invalid middleware '${instance.id}' on '${participant.id}': ${errors.join('; ')}`,
        );
      }
    }
  }
}

/** Deps for the extracted external-connector boot seam (unit-tested directly). */
export interface StartExternalConnectorsDeps {
  entries: ConnectorConfig[];
  workspaceRoot: string;
  connectorRegistry: ConnectorRegistry;
  toolRegistry: ToolRegistry;
  runtimeDeps: ConnectorRuntimeDeps;
  context: ConnectorContext;
}

export interface StartExternalConnectorsResult {
  connectors: string[];
  toolsByConnector: Map<string, string[]>;
}

/**
 * Load, start, register, and contribute tools for every configured external
 * connector. Never throws: per-entry failures are reported by the loader and
 * logged here so the process boots without them (spec §4.3 log-and-skip).
 */
export async function startExternalConnectors(
  deps: StartExternalConnectorsDeps,
): Promise<StartExternalConnectorsResult> {
  const { loaded, failures } = await loadExternalConnectors(
    deps.entries,
    deps.workspaceRoot,
    deps.runtimeDeps,
    deps.context,
  );
  const registered: string[] = [];
  const toolsByConnector = new Map<string, string[]>();

  for (const { connector } of loaded) {
    try {
      deps.connectorRegistry.register(connector);
    } catch (err) {
      // Duplicate name (e.g. an external shadowing a builtin) is a config error,
      // not a boot failure — warn and skip so "never throws" holds (spec §4.3).
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[legion] external connector '${connector.name}' could not register: ${msg} — skipped`,
      );
      try {
        await connector.stop();
      } catch {
        // A broken stop() must not turn a registration skip into a boot failure.
      }
      continue;
    }

    let names: string[] = [];
    try {
      names = registerConnectorTools(connector, deps.toolRegistry);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[legion] external connector '${connector.name}' tools failed: ${msg} — skipped`,
      );
      unregisterConnectorTools(deps.toolRegistry, names);
      deps.connectorRegistry.deregister(connector.name);
      try {
        await connector.stop();
      } catch {
        // Best-effort.
      }
      continue;
    }

    toolsByConnector.set(connector.name, names);
    console.log(`[legion] external connector '${connector.name}' started`);
    registered.push(connector.name);
  }

  if (failures.length > 0) {
    console.warn(`[legion] ${failures.length} external connector(s) failed to load`);
  }
  return { connectors: registered, toolsByConnector };
}

export async function shutdownConnectors(deps: {
  connectors: ConnectorRegistry;
  toolRegistry: ToolRegistry;
  connectorTools: Map<string, string[]>;
}): Promise<void> {
  for (const connector of deps.connectors.getAll()) {
    const names = deps.connectorTools.get(connector.name);
    if (names) {
      unregisterConnectorTools(deps.toolRegistry, names);
      deps.connectorTools.delete(connector.name);
    }
    try {
      await connector.stop();
    } catch {
      // Best-effort.
    }
  }
}

export function registerConnectorTools(connector: Connector, toolRegistry: ToolRegistry): string[] {
  const provider = connector.tools;
  if (!provider) return [];

  const tools = provider.call(connector);
  if (!Array.isArray(tools)) {
    throw new Error(`connector '${connector.name}' tools() did not return an array`);
  }

  const prefix = `${connector.name}__`;
  const names: string[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || tool.name.length === 0) {
      throw new Error(`connector '${connector.name}' returned a tool without a name`);
    }
    if (!tool.name.startsWith(prefix)) {
      throw new Error(
        `tool '${tool.name}' from connector '${connector.name}' must start with '${prefix}'`,
      );
    }
    if (names.includes(tool.name)) {
      throw new Error(`duplicate tool '${tool.name}' from connector '${connector.name}'`);
    }
    names.push(tool.name);
  }

  const registered: string[] = [];
  try {
    for (const tool of tools) {
      toolRegistry.register(tool);
      registered.push(tool.name);
    }
  } catch (error) {
    unregisterConnectorTools(toolRegistry, registered);
    throw error;
  }
  return registered;
}

export function unregisterConnectorTools(
  toolRegistry: ToolRegistry,
  names: readonly string[],
): void {
  for (const name of [...names].reverse()) {
    toolRegistry.unregister(name);
  }
}

interface MiddlewareToolContextDeps {
  participant: ToolContext['participant'];
  conversation: ConversationThread;
  collective: Collective;
  toolRegistry: ToolRegistry;
  config: WorkspaceConfig;
  eventBus: EventBus;
  storage: FileStorage;
  collectiveWorkspaceRoot: string;
  authEngine: AuthEngine;
  pendingApprovalRegistry: PendingApprovalRegistry;
  messageRouter: MessageRouter;
  conversationStore: FileConversationStore;
  middlewareValidator: MiddlewareRegistry;
  secrets?: SecretStore;
  signal: AbortSignal;
  environment: string | null;
  allowedEnvironments?: string[];
}

function buildMiddlewareToolContext(deps: MiddlewareToolContextDeps): ToolContext {
  return {
    participant: deps.participant,
    conversationId: deps.conversation.id,
    conversation: deps.conversation,
    collective: deps.collective,
    communicationDepth: 0,
    toolRegistry: deps.toolRegistry,
    config: deps.config,
    eventBus: deps.eventBus,
    storage: deps.storage,
    workspaceRoot: resolveParticipantWorkspaceRoot(
      deps.participant,
      deps.config,
      deps.collectiveWorkspaceRoot,
    ),
    collectiveWorkspaceRoot: deps.collectiveWorkspaceRoot,
    authEngine: deps.authEngine,
    pendingApprovalRegistry: deps.pendingApprovalRegistry,
    messageRouter: deps.messageRouter,
    conversationStore: deps.conversationStore,
    middlewareValidator: deps.middlewareValidator,
    secretStore: deps.secrets,
    signal: deps.signal,
    environment: deps.environment,
    allowedEnvironments: deps.allowedEnvironments,
  };
}

const middlewareLogger: MiddlewareLogger = {
  debug: (message, fields) => console.debug(message, safeMiddlewareLogFields(fields)),
  info: (message, fields) => console.info(message, safeMiddlewareLogFields(fields)),
  warn: (message, fields) => console.warn(message, safeMiddlewareLogFields(fields)),
  error: (message, fields) => console.error(message, safeMiddlewareLogFields(fields)),
};

function safeMiddlewareLogFields(
  fields: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const allowed = new Set([
    'operationId',
    'conversationId',
    'participantId',
    'instanceId',
    'middlewareType',
    'phase',
    'tool',
    'requestId',
    'approvalId',
    'checkpointId',
    'duration',
    'status',
    'failureMode',
  ]);
  return Object.fromEntries(
    Object.entries(fields ?? {}).filter(
      ([key, value]) =>
        allowed.has(key) &&
        (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'),
    ),
  );
}

/** Read and parse `~/.config/legion/config.json`. Returns empty config on errors. */
async function loadSystemConfig(): Promise<SystemConfig> {
  const configPath = join(homedir(), '.config', 'legion', 'config.json');
  try {
    const raw = await readFile(configPath, 'utf-8');
    return JSON.parse(raw) as SystemConfig;
  } catch {
    return {};
  }
}

/** Read and parse `.legion/config.json`. Returns a default config if the file is absent. */
async function loadWorkspaceConfig(workspaceRoot: string): Promise<WorkspaceConfig> {
  const configPath = join(workspaceRoot, '.legion', 'config.json');
  try {
    const raw = await readFile(configPath, 'utf-8');
    return JSON.parse(raw) as WorkspaceConfig;
  } catch {
    return { version: '2' };
  }
}

/** Read and parse `.legion/config.local.json`. Returns empty config on errors. */
async function loadLocalConfig(workspaceRoot: string): Promise<LocalConfig> {
  const configPath = join(workspaceRoot, '.legion', 'config.local.json');
  try {
    const raw = await readFile(configPath, 'utf-8');
    return JSON.parse(raw) as LocalConfig;
  } catch {
    return {};
  }
}

async function loadEnvironmentConfig(
  workspaceRoot: string,
  environment: string,
): Promise<EnvironmentConfig | undefined> {
  const configPath = join(workspaceRoot, '.legion', `config.${environment}.json`);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(
      `Failed to read environment config ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    return validateEnvironmentConfig(JSON.parse(raw), configPath);
  } catch (err) {
    throw new Error(
      `Invalid environment config ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function loadEffectiveWorkspaceConfig(
  workspaceRoot: string,
  environment: string | null,
): Promise<{ config: WorkspaceConfig; routing: RoutingConfig }> {
  const base = await loadWorkspaceConfig(workspaceRoot);
  const local = await loadLocalConfig(workspaceRoot);
  const { routing: localRouting, ...localWorkspaceConfig } = local;
  const envConfig = environment
    ? await loadEnvironmentConfig(workspaceRoot, environment)
    : undefined;
  const baseWithEnv = envConfig ? mergeEnvironmentConfig(base, envConfig) : base;
  const config = deepMerge(baseWithEnv, localWorkspaceConfig) as WorkspaceConfig;
  const routing = deepMerge(envConfig?.routing ?? {}, localRouting ?? {}) as RoutingConfig;
  return { config, routing };
}

async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
}

async function ensureGitignored(legionRoot: string, filename: string): Promise<void> {
  await mkdir(legionRoot, { recursive: true });
  const gitignorePath = join(legionRoot, '.gitignore');
  let existing = '';
  try {
    existing = await readFile(gitignorePath, 'utf-8');
  } catch {
    // Missing or unreadable .gitignore gets appended to with required local ignore.
  }

  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(filename)) return;

  const prefix = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  await writeFile(gitignorePath, `${prefix}${filename}\n`, 'utf-8');
}

interface ConnectorContextDeps {
  router: MessageRouter;
  toolRegistry: ToolRegistry;
  authEngine: AuthEngine;
  connectorRegistry: ConnectorRegistry;
  collective: Collective;
  store: FileConversationStore;
  pendingApprovalRegistry: PendingApprovalRegistry;
  eventBus: EventBus;
  storage: FileStorage;
  config: WorkspaceConfig;
  workspaceRoot: string;
  serviceManager: ServiceManager;
  processManager: ProcessManager;
  middlewareRegistry: MiddlewareRegistry;
  secrets?: SecretStore;
  credentials: FileCredentialStore;
  environment: string | null;
  allowedEnvironments?: string[];
}

/** Build the `ConnectorContext` passed to every connector's `start()`. */
function buildConnectorContext(deps: ConnectorContextDeps): ConnectorContext {
  const {
    router,
    toolRegistry,
    authEngine,
    connectorRegistry,
    collective,
    store,
    pendingApprovalRegistry,
    eventBus,
    storage,
    config,
    workspaceRoot,
    serviceManager,
    processManager,
    middlewareRegistry,
    secrets,
    credentials,
    environment,
    allowedEnvironments,
  } = deps;

  function buildToolContext(
    participant: ParticipantConfig,
    effectiveRoot: string,
    conversationId: string,
    conversation?: ConversationThread,
  ): ToolContext {
    return {
      participant,
      conversationId,
      conversation,
      collective,
      communicationDepth: 0,
      toolRegistry,
      config,
      eventBus,
      storage,
      workspaceRoot: effectiveRoot,
      collectiveWorkspaceRoot: workspaceRoot,
      authEngine,
      pendingApprovalRegistry,
      messageRouter: router,
      serviceManager,
      conversationStore: store,
      processManager,
      middlewareValidator: middlewareRegistry,
      secretStore: secrets,
      credentialStore: credentials,
      environment,
      allowedEnvironments,
    };
  }

  function authorize(participantId: string, toolName: string, args: unknown) {
    const participant = collective.get(participantId);
    if (!participant)
      return { ok: false, error: `Participant not found: ${participantId}` } as const;
    if ((participant.status ?? 'active') !== 'active')
      return { ok: false, error: `Participant '${participantId}' is retired` } as const;

    const effectiveRoot = resolveParticipantWorkspaceRoot(participant, config, workspaceRoot);
    const result = authEngine.authorize(participantId, toolName, args, participant.tools, {
      workspaceRoot: effectiveRoot,
    });
    if (result.authorized) return { ok: true, participant, effectiveRoot } as const;

    const error =
      result.reason === 'scope'
        ? (result.detail ?? `argument scope violation: ${toolName}`)
        : (result.reason ?? 'Not authorized');
    return { ok: false, error } as const;
  }

  async function openToolConversation(conversationId: string | undefined) {
    const empty = { schemaVersion: '2.0' as const, activeBranchHead: '', messages: {} };
    if (conversationId === undefined) {
      return new ConversationThread(await store.create(empty), store);
    }
    if (conversationId === '') {
      // Connector management calls use an ephemeral thread.
      const now = new Date().toISOString();
      return new ConversationThread({ ...empty, id: '', createdAt: now, updatedAt: now }, store);
    }
    const existing = await store.load(conversationId);
    return existing ? new ConversationThread(existing, store) : null;
  }

  async function* streamError(error: string): AsyncGenerator<StreamChunk> {
    yield { type: 'stream:error', error };
  }

  return {
    async submit(msg) {
      const sender = collective.get(msg.senderId);
      if (!sender) throw new Error(`Participant not found: ${msg.senderId}`);
      if ((sender.status ?? 'active') !== 'active') {
        throw new Error(`Participant '${msg.senderId}' is retired`);
      }
      return router.send({
        senderId: msg.senderId,
        recipientId: msg.recipientId,
        message: msg.content,
        conversationId: msg.conversationId,
        replyTo: msg.replyTo,
        context: buildToolContext(
          sender,
          resolveParticipantWorkspaceRoot(sender, config, workspaceRoot),
          msg.conversationId ?? '',
        ),
      });
    },

    async callTool(participantId, toolName, args, opts) {
      const caller = authorize(participantId, toolName, args);
      if (!caller.ok) {
        return {
          result: { status: 'error', error: caller.error },
          conversationId: '',
        };
      }

      const tool = toolRegistry.get(toolName);
      if (!tool) {
        return {
          result: { status: 'error', error: `Tool not found: ${toolName}` },
          conversationId: '',
        };
      }

      const requestedId = opts?.conversationId;
      const thread = await openToolConversation(requestedId);
      if (!thread) {
        return {
          result: { status: 'error', error: `Conversation not found: ${requestedId}` },
          conversationId: requestedId ?? '',
        };
      }

      const conversationId = requestedId ?? thread.id;
      const context = {
        ...buildToolContext(caller.participant, caller.effectiveRoot, conversationId, thread),
        cancelStream: opts?.cancelStream,
      };
      const result = await toolRegistry.execute(toolName, args, context);
      return { result, conversationId };
    },

    async streamTool(participantId, toolName, args, opts) {
      const caller = authorize(participantId, toolName, args);
      if (!caller.ok) {
        return { gen: streamError(caller.error), conversationId: '' };
      }

      const requestedId = opts?.conversationId;
      const thread = await openToolConversation(requestedId);
      if (!thread) {
        return {
          gen: streamError(`Conversation not found: ${requestedId}`),
          conversationId: requestedId ?? '',
        };
      }

      const conversationId = requestedId ?? thread.id;
      const context = {
        ...buildToolContext(caller.participant, caller.effectiveRoot, conversationId, thread),
        signal: opts?.signal,
        cancelStream: opts?.cancelStream,
      };
      const gen = toolRegistry.stream(toolName, args, context);
      return { gen, conversationId };
    },

    environment,
    registry: connectorRegistry,
  };
}
