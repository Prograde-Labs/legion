import { isAbsolute, resolve } from 'node:path';
import type {
  CreateOpts,
  ParticipantConfig,
  ProviderInstanceRef,
  WorkspaceDefaultDescription,
  WorkspaceDefinition,
  WorkspaceInstance,
  WorkspaceProvider,
  WorkspaceRegistryLike,
  WorkspaceSession,
} from '@legion-collective/types';
import { workspaceAclAllows } from '@legion-collective/types';
import type { EventBus } from '../events/EventBus.js';
import { createId, nowIso } from '../util/ids.js';
import type { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { validateWorkspaceDefinition } from './WorkspaceDefinitionStore.js';
import type { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import {
  WorkspaceCapabilityError,
  WorkspaceConflictError,
  WorkspaceForbiddenError,
  WorkspaceNotFoundError,
  WorkspaceValidationError,
} from './errors.js';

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

export class WorkspaceRegistry implements WorkspaceRegistryLike {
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
      providerState: { path: resolve(deps.collectiveRoot), confineCwd: false },
    };
    this.definitions.set(COLLECTIVE_DEFINITION_ID, this.collectiveDefinition);
    this.instances.set(COLLECTIVE_INSTANCE_ID, this.collectiveInstance);
  }

  registerProvider(provider: WorkspaceProvider): void {
    this.providers.set(provider.name, provider);
  }

  listProviders() {
    return Array.from(this.providers.values(), ({ name, kind, capabilities }) => ({
      name,
      kind,
      capabilities,
    }));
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
   * saved outside the registry (or predates it), create or adopt that single
   * instance so resolution can find it. Static providers enumerate an existing
   * instance; create-capable providers provision a new one. Failures (e.g. an
   * unregistered provider) leave the definition without an instance.
   */
  private async adoptStaticInstances(): Promise<void> {
    for (const definition of this.definitions.values()) {
      if (definition.id === COLLECTIVE_DEFINITION_ID) continue;
      if (definition.lifecycle !== 'persistent') continue;
      if (this.instanceFor(definition.id)) continue;
      await this.createInstanceInternal(definition, 'system').catch(() => undefined);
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
      providerState: { path: absolute, confineCwd: false },
    };
  }

  async describeDefault(
    participant: ParticipantConfig,
    workspace?: string,
  ): Promise<WorkspaceDefaultDescription> {
    const session = await this.resolve(participant, workspace);
    const instance = this.instances.get(session.instanceId);
    return {
      instanceId: session.instanceId,
      definitionId: instance?.definitionId,
      rootPath: session.rootPath,
      legacy: !instance,
    };
  }

  async createDefinition(
    definition: WorkspaceDefinition,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition> {
    if (definition.id === COLLECTIVE_DEFINITION_ID) {
      throw new WorkspaceValidationError(`'${COLLECTIVE_DEFINITION_ID}' is reserved`);
    }
    validateWorkspaceDefinition(definition);
    if (this.definitions.has(definition.id)) {
      throw new WorkspaceConflictError(`Workspace definition '${definition.id}' already exists`);
    }
    const persisted = await this.deps.definitions.read(definition.id).catch(() => null);
    if (persisted) {
      throw new WorkspaceConflictError(`Workspace definition '${definition.id}' already exists`);
    }
    if (definition.lifecycle === 'ephemeral') {
      const hasCreate = Object.keys(definition.providers).some(
        (name) => this.providers.get(name)?.capabilities.create,
      );
      if (!hasCreate) {
        throw new WorkspaceCapabilityError(
          'ephemeral definitions require a provider with create capability',
        );
      }
    }
    await this.deps.definitions.save(definition);
    this.definitions.set(definition.id, definition);
    if (definition.lifecycle === 'persistent') {
      await this.createInstanceInternal(definition, participant.id);
    }
    this.deps.eventBus?.emit('workspace:definition-changed', {
      definitionId: definition.id,
    });
    return definition;
  }

  async modifyDefinition(
    id: string,
    patch: Partial<WorkspaceDefinition>,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition> {
    const definition = this.definitions.get(id);
    if (!this.visible(definition, participant)) throw new WorkspaceNotFoundError(id);
    if (id === COLLECTIVE_DEFINITION_ID) {
      throw new WorkspaceValidationError(`'${COLLECTIVE_DEFINITION_ID}' is reserved`);
    }
    if (patch.lifecycle !== undefined && patch.lifecycle !== definition.lifecycle) {
      throw new WorkspaceValidationError(
        `Workspace definition '${id}' lifecycle cannot be changed`,
      );
    }
    if (this.instanceFor(id)) {
      const specChanged =
        patch.spec !== undefined && JSON.stringify(patch.spec) !== JSON.stringify(definition.spec);
      const providersChanged =
        patch.providers !== undefined &&
        JSON.stringify(patch.providers) !== JSON.stringify(definition.providers);
      const defaultProviderChanged =
        patch.defaultProvider !== undefined && patch.defaultProvider !== definition.defaultProvider;
      if (specChanged || providersChanged || defaultProviderChanged) {
        throw new WorkspaceConflictError(
          `Workspace definition '${id}' spec, providers, or defaultProvider cannot change while an instance exists; destroy the instance first`,
        );
      }
    }
    const next = { ...definition, ...patch, id: definition.id };
    validateWorkspaceDefinition(next);
    await this.deps.definitions.save(next);
    this.definitions.set(id, next);
    this.deps.eventBus?.emit('workspace:definition-changed', { definitionId: id });
    return next;
  }

  async deleteDefinition(id: string, participant: ParticipantConfig): Promise<void> {
    const definition = this.definitions.get(id);
    if (!this.visible(definition, participant)) throw new WorkspaceNotFoundError(id);
    if (id === COLLECTIVE_DEFINITION_ID) {
      throw new WorkspaceValidationError(`'${COLLECTIVE_DEFINITION_ID}' is reserved`);
    }
    for (const instance of [...this.instances.values()]) {
      if (instance.definitionId !== id) continue;
      const provider = this.providers.get(instance.provider);
      if (provider?.capabilities.destroy) {
        try {
          await provider.destroy?.(instance);
        } catch (err) {
          // Deletion must converge even when teardown fails.
          this.emitInstanceError(definition, instance, err);
        }
      }
      await this.deps.instances.delete(instance.id);
      this.instances.delete(instance.id);
      this.sessions.delete(instance.id);
      this.deps.eventBus?.emit('workspace:instance-destroyed', {
        definitionId: id,
        instanceId: instance.id,
        state: 'destroyed',
      });
    }
    await this.deps.definitions.delete(id);
    this.definitions.delete(id);
    this.deps.eventBus?.emit('workspace:definition-changed', { definitionId: id });
  }

  async createInstance(
    definitionId: string,
    participant: ParticipantConfig,
    opts?: { provider?: string; label?: string },
  ): Promise<WorkspaceInstance> {
    const definition = this.definitions.get(definitionId);
    if (!this.visible(definition, participant)) {
      throw new WorkspaceNotFoundError(definitionId);
    }
    if (!workspaceAclAllows(definition.manage, participant)) {
      throw new WorkspaceForbiddenError(
        `Participant '${participant.id}' cannot manage workspace '${definitionId}'`,
      );
    }
    return this.createInstanceInternal(definition, participant.id, opts);
  }

  private async createInstanceInternal(
    definition: WorkspaceDefinition,
    creatorId: string,
    opts?: { provider?: string; label?: string },
  ): Promise<WorkspaceInstance> {
    const providerName = opts?.provider ?? definition.defaultProvider;
    if (!(providerName in definition.providers)) {
      throw new WorkspaceValidationError(
        `Provider '${providerName}' is not declared in workspace '${definition.id}'`,
      );
    }
    const provider = this.providers.get(providerName);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${providerName}' is not registered`);
    }
    if (definition.lifecycle === 'persistent' && this.instanceFor(definition.id)) {
      throw new WorkspaceCapabilityError(
        `Persistent definition '${definition.id}' already has an instance`,
      );
    }

    let ref: ProviderInstanceRef;
    if (provider.capabilities.create) {
      const createOpts: CreateOpts = { creatorId, label: opts?.label };
      ref = await provider.create!(definition, createOpts);
    } else if (provider.capabilities.static) {
      const refs = (await provider.list?.(definition)) ?? [];
      if (refs.length === 0) {
        throw new WorkspaceCapabilityError(`Provider '${providerName}' returned no instance`);
      }
      ref = refs[0];
    } else {
      throw new WorkspaceCapabilityError(`Provider '${providerName}' cannot create instances`);
    }

    const now = nowIso();
    const instance: WorkspaceInstance = {
      id: createId('ws'),
      definitionId: definition.id,
      provider: providerName,
      label: opts?.label ?? ref.label,
      state: ref.state ?? (provider.capabilities.static ? 'running' : 'stopped'),
      creatorId,
      createdAt: now,
      updatedAt: now,
      providerState: ref.providerState,
    };
    await this.deps.instances.save(instance);
    this.instances.set(instance.id, instance);
    this.deps.eventBus?.emit('workspace:instance-created', {
      definitionId: definition.id,
      instanceId: instance.id,
      state: instance.state,
    });
    return instance;
  }

  async destroyInstance(instanceId: string, participant: ParticipantConfig): Promise<void> {
    const instance = this.instances.get(instanceId);
    if (!instance) throw new WorkspaceNotFoundError(instanceId);
    const definition = this.definitionFor(instance);
    if (!this.visible(definition, participant)) throw new WorkspaceNotFoundError(instanceId);
    if (!workspaceAclAllows(definition.manage, participant)) {
      throw new WorkspaceForbiddenError(
        `Participant '${participant.id}' cannot manage workspace '${definition.id}'`,
      );
    }
    const provider = this.providers.get(instance.provider);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
    }
    if (!provider.capabilities.destroy) {
      throw new WorkspaceCapabilityError(
        `Provider '${instance.provider}' cannot destroy instances`,
      );
    }
    try {
      await provider.destroy?.(instance);
    } catch (err) {
      this.emitInstanceError(definition, instance, err);
      throw err;
    }
    instance.state = 'destroyed';
    instance.updatedAt = nowIso();
    await this.deps.instances.delete(instanceId);
    this.instances.delete(instanceId);
    this.sessions.delete(instanceId);
    this.deps.eventBus?.emit('workspace:instance-destroyed', {
      definitionId: definition.id,
      instanceId,
      state: 'destroyed',
    });
  }

  async startInstance(
    instanceId: string,
    participant: ParticipantConfig,
  ): Promise<WorkspaceInstance> {
    return this.lifecycle(instanceId, participant, 'start');
  }

  async stopInstance(
    instanceId: string,
    participant: ParticipantConfig,
  ): Promise<WorkspaceInstance> {
    return this.lifecycle(instanceId, participant, 'stop');
  }

  private async lifecycle(
    instanceId: string,
    participant: ParticipantConfig,
    verb: 'start' | 'stop',
  ): Promise<WorkspaceInstance> {
    const instance = this.instances.get(instanceId);
    if (!instance) throw new WorkspaceNotFoundError(instanceId);
    const definition = this.definitionFor(instance);
    if (!this.visible(definition, participant)) throw new WorkspaceNotFoundError(instanceId);
    if (!workspaceAclAllows(definition.manage, participant)) {
      throw new WorkspaceForbiddenError(
        `Participant '${participant.id}' cannot manage workspace '${definition.id}'`,
      );
    }
    const provider = this.providers.get(instance.provider);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
    }
    if (!provider.capabilities[verb]) {
      throw new WorkspaceCapabilityError(
        `Provider '${instance.provider}' cannot ${verb} instances`,
      );
    }
    try {
      await provider[verb]?.(instance);
    } catch (err) {
      this.emitInstanceError(definition, instance, err);
      throw err;
    }
    instance.state = verb === 'start' ? 'running' : 'stopped';
    instance.error = undefined;
    instance.updatedAt = nowIso();
    await this.deps.instances.save(instance);
    this.sessions.delete(instanceId);
    this.deps.eventBus?.emit(
      verb === 'start' ? 'workspace:instance-started' : 'workspace:instance-stopped',
      { definitionId: definition.id, instanceId, state: instance.state },
    );
    return instance;
  }

  private emitInstanceError(
    definition: WorkspaceDefinition,
    instance: WorkspaceInstance,
    err: unknown,
  ): void {
    this.deps.eventBus?.emit('workspace:instance-error', {
      definitionId: definition.id,
      instanceId: instance.id,
      state: instance.state,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  async close(): Promise<void> {
    this.sessions.clear();
  }
}
