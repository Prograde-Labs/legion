import { isAbsolute, resolve } from 'node:path';
import type {
  ParticipantConfig,
  WorkspaceDefaultDescription,
  WorkspaceDefinition,
  WorkspaceInstance,
  WorkspaceProvider,
  WorkspaceSession,
} from '@legion-collective/types';
import { workspaceAclAllows } from '@legion-collective/types';
import type { EventBus } from '../events/EventBus.js';
import { createId, nowIso } from '../util/ids.js';
import type { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import type { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import { WorkspaceCapabilityError, WorkspaceNotFoundError } from './errors.js';

export interface WorkspaceRegistryDeps {
  collectiveRoot: string;
  definitions: WorkspaceDefinitionStore;
  instances: WorkspaceInstanceStore;
  providers: Map<string, WorkspaceProvider>;
  legacyWorkspaceRoot?: string;
  eventBus?: EventBus;
}

const COLLECTIVE_DEFINITION_ID = 'collective';
const COLLECTIVE_INSTANCE_ID = 'collective-local';

export class WorkspaceRegistry {
  private readonly definitions = new Map<string, WorkspaceDefinition>();
  private readonly instances = new Map<string, WorkspaceInstance>();
  private readonly providers: Map<string, WorkspaceProvider>;
  private readonly sessions = new Map<
    string,
    { state: WorkspaceInstance['state']; session: WorkspaceSession }
  >();
  private readonly collectiveDefinition: WorkspaceDefinition;
  private readonly collectiveInstance: WorkspaceInstance;

  constructor(private readonly deps: WorkspaceRegistryDeps) {
    this.providers = deps.providers;
    const now = nowIso();
    this.collectiveDefinition = {
      id: COLLECTIVE_DEFINITION_ID,
      name: 'Collective',
      lifecycle: 'persistent',
      spec: { path: '.' },
      providers: { local: {} },
      defaultProvider: 'local',
    };
    this.collectiveInstance = {
      id: COLLECTIVE_INSTANCE_ID,
      definitionId: COLLECTIVE_DEFINITION_ID,
      provider: 'local',
      state: 'running',
      creatorId: 'system',
      createdAt: now,
      updatedAt: now,
      providerState: { path: resolve(deps.collectiveRoot) },
    };
    this.definitions.set(COLLECTIVE_DEFINITION_ID, this.collectiveDefinition);
    this.instances.set(COLLECTIVE_INSTANCE_ID, this.collectiveInstance);
  }

  registerProvider(provider: WorkspaceProvider): void {
    this.providers.set(provider.name, provider);
  }

  async load(): Promise<void> {
    for (const definition of await this.deps.definitions.list()) {
      this.definitions.set(definition.id, definition);
    }
    for (const instance of await this.deps.instances.list()) {
      this.instances.set(instance.id, instance);
    }
    await this.adoptStaticInstances();
    await this.reconcile();
  }

  /**
   * Persistent definitions own exactly one instance. When a definition was
   * saved outside the registry (or predates it), adopt the instance its static
   * provider already enumerates so resolution can find it.
   */
  private async adoptStaticInstances(): Promise<void> {
    for (const definition of this.definitions.values()) {
      if (definition.lifecycle !== 'persistent') continue;
      if (definition.id === COLLECTIVE_DEFINITION_ID) continue;
      if (this.instanceFor(definition.id)) continue;
      const provider = this.providers.get(definition.defaultProvider);
      if (!provider || !provider.capabilities.static || !provider.list) continue;
      const refs = await provider.list(definition);
      if (refs.length === 0) continue;
      const ref = refs[0];
      const now = nowIso();
      const instance: WorkspaceInstance = {
        id: createId('ws'),
        definitionId: definition.id,
        provider: definition.defaultProvider,
        label: ref.label,
        state: ref.state ?? 'running',
        creatorId: 'system',
        createdAt: now,
        updatedAt: now,
        providerState: ref.providerState,
      };
      await this.deps.instances.save(instance);
      this.instances.set(instance.id, instance);
    }
  }

  async reconcile(): Promise<void> {
    for (const instance of this.instances.values()) {
      if (instance.id === COLLECTIVE_INSTANCE_ID) continue;
      if (instance.state === 'creating' || instance.state === 'destroying') {
        instance.state = 'error';
        instance.error = `Interrupted while ${instance.state}`;
        instance.updatedAt = nowIso();
        await this.deps.instances.save(instance);
        continue;
      }
      if (instance.state !== 'running') continue;
      const provider = this.providers.get(instance.provider);
      if (!provider) {
        instance.state = 'error';
        instance.error = `Provider '${instance.provider}' is not registered`;
        instance.updatedAt = nowIso();
        await this.deps.instances.save(instance);
        continue;
      }
      try {
        await provider.open(instance);
      } catch (err) {
        instance.state = provider.capabilities.start ? 'stopped' : 'error';
        instance.error = err instanceof Error ? err.message : String(err);
        instance.updatedAt = nowIso();
        await this.deps.instances.save(instance);
      }
    }
  }

  private definitionFor(instance: WorkspaceInstance): WorkspaceDefinition | undefined {
    return this.definitions.get(instance.definitionId);
  }

  private visible(
    definition: WorkspaceDefinition | undefined,
    participant: ParticipantConfig,
  ): definition is WorkspaceDefinition {
    return !!definition && workspaceAclAllows(definition.access, participant);
  }

  async listDefinitions(participant: ParticipantConfig): Promise<WorkspaceDefinition[]> {
    return [...this.definitions.values()]
      .filter((definition) => this.visible(definition, participant))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async getDefinition(
    id: string,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition | undefined> {
    const definition = this.definitions.get(id);
    return this.visible(definition, participant) ? definition : undefined;
  }

  async listInstances(
    definitionId: string,
    participant: ParticipantConfig,
  ): Promise<WorkspaceInstance[]> {
    const definition = this.definitions.get(definitionId);
    if (!this.visible(definition, participant)) return [];
    return [...this.instances.values()]
      .filter((instance) => instance.definitionId === definitionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  private instanceFor(definitionId: string): WorkspaceInstance | undefined {
    return [...this.instances.values()].find((instance) => instance.definitionId === definitionId);
  }

  private async open(instance: WorkspaceInstance): Promise<WorkspaceSession> {
    const provider = this.providers.get(instance.provider);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
    }
    const cached = this.sessions.get(instance.id);
    if (cached && cached.state === instance.state) return cached.session;
    const session = await provider.open(instance);
    this.sessions.set(instance.id, { state: instance.state, session });
    return session;
  }

  private async ensureRunning(
    instance: WorkspaceInstance,
    definition: WorkspaceDefinition,
  ): Promise<void> {
    if (instance.state === 'running') return;
    const provider = this.providers.get(instance.provider);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
    }
    if (
      instance.state === 'stopped' &&
      definition.autoStart !== false &&
      provider.capabilities.start
    ) {
      await provider.start?.(instance);
      instance.state = 'running';
      instance.updatedAt = nowIso();
      await this.deps.instances.save(instance);
      this.deps.eventBus?.emit('workspace:instance-started', {
        definitionId: definition.id,
        instanceId: instance.id,
        state: instance.state,
      });
      return;
    }
    throw new WorkspaceCapabilityError(`Workspace instance '${instance.id}' is ${instance.state}`);
  }

  async resolve(participant: ParticipantConfig, requested?: string): Promise<WorkspaceSession> {
    const instance = await this.selectInstance(participant, requested);
    const definition = this.definitionFor(instance);
    if (!definition) throw new WorkspaceNotFoundError(requested ?? instance.id);
    await this.ensureRunning(instance, definition);
    instance.lastUsedAt = nowIso();
    return this.open(instance);
  }

  private async selectInstance(
    participant: ParticipantConfig,
    requested?: string,
  ): Promise<WorkspaceInstance> {
    if (requested) {
      if (requested.startsWith('legacy:')) {
        const absolute = resolve(requested.slice('legacy:'.length));
        const allowed = [participant.workspaceRoot, this.deps.legacyWorkspaceRoot]
          .filter((path): path is string => typeof path === 'string' && path.length > 0)
          .map((path) => this.resolveLegacyPath(path));
        if (allowed.includes(absolute)) return this.legacyInstance(absolute);
        throw new WorkspaceNotFoundError(requested);
      }
      const instance = this.instances.get(requested);
      if (instance) {
        if (!this.visible(this.definitionFor(instance), participant)) {
          throw new WorkspaceNotFoundError(requested);
        }
        return instance;
      }
      const definition = this.definitions.get(requested);
      if (!definition || !this.visible(definition, participant)) {
        throw new WorkspaceNotFoundError(requested);
      }
      const candidates = [...this.instances.values()].filter(
        (candidate) => candidate.definitionId === definition.id,
      );
      if (candidates.length === 1) return candidates[0];
      if (candidates.length === 0) throw new WorkspaceNotFoundError(requested);
      throw new WorkspaceCapabilityError(
        `Workspace definition '${requested}' has multiple instances; specify an instance id`,
      );
    }

    if (participant.defaultWorkspace) {
      const instance = this.instances.get(participant.defaultWorkspace);
      if (!instance) throw new WorkspaceNotFoundError(participant.defaultWorkspace);
      if (!this.visible(this.definitionFor(instance), participant)) {
        throw new WorkspaceNotFoundError(participant.defaultWorkspace);
      }
      return instance;
    }

    if (participant.workspaceRoot) return this.legacyInstance(participant.workspaceRoot);
    if (this.deps.legacyWorkspaceRoot) {
      return this.legacyInstance(this.deps.legacyWorkspaceRoot);
    }
    return this.collectiveInstance;
  }

  private resolveLegacyPath(path: string): string {
    return isAbsolute(path) ? resolve(path) : resolve(this.deps.collectiveRoot, path);
  }

  private legacyInstance(path: string): WorkspaceInstance {
    const absolute = this.resolveLegacyPath(path);
    return {
      id: `legacy:${absolute}`,
      definitionId: COLLECTIVE_DEFINITION_ID,
      provider: 'local',
      state: 'running',
      creatorId: 'system',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      providerState: { path: absolute },
    };
  }

  async describeDefault(participant: ParticipantConfig): Promise<WorkspaceDefaultDescription> {
    const session = await this.resolve(participant);
    const instance = this.instances.get(session.instanceId);
    return {
      instanceId: session.instanceId,
      definitionId: instance?.definitionId,
      rootPath: session.rootPath,
      legacy: !instance,
    };
  }

  async close(): Promise<void> {
    this.sessions.clear();
  }
}
