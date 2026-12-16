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
import type { ProcessManager } from '../process/ProcessManager.js';
import { withKeyedLock } from '../storage/keyed-lock.js';
import { createId, nowIso } from '../util/ids.js';
import type { WorkspaceDefinitionStore } from './WorkspaceDefinitionStore.js';
import { validateWorkspaceDefinition } from './WorkspaceDefinitionStore.js';
import type { WorkspaceInstanceStore } from './WorkspaceInstanceStore.js';
import {
  WorkspaceCapabilityError,
  WorkspaceConflictError,
  WorkspaceForbiddenError,
  WorkspaceNotFoundError,
  WorkspaceProviderReconcileError,
  WorkspaceProviderUnavailableError,
  WorkspaceValidationError,
} from './errors.js';

export interface WorkspaceRegistryDeps {
  collectiveRoot: string;
  definitions: WorkspaceDefinitionStore;
  instances: WorkspaceInstanceStore;
  providers: Map<string, WorkspaceProvider>;
  legacyWorkspaceRoot?: string;
  eventBus?: EventBus;
  processManager?: Pick<
    ProcessManager,
    'hasActiveWorkspaceProcesses' | 'withWorkspaceRemoval' | 'list'
  >;
}

const COLLECTIVE_DEFINITION_ID = 'collective';
const COLLECTIVE_INSTANCE_ID = 'collective-local';

export class WorkspaceRegistry implements WorkspaceRegistryLike {
  private readonly definitions = new Map<string, WorkspaceDefinition>();
  private readonly instances = new Map<string, WorkspaceInstance>();
  private readonly archives = new Map<
    string,
    NonNullable<WorkspaceInstance['archivedProcessAccess']>
  >();
  private readonly definitionLocks = new Map<string, Promise<void>>();
  private idleTimer?: ReturnType<typeof setTimeout>;
  private idleSweep?: Promise<void>;
  private closed = false;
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

  private validateDefinition(definition: WorkspaceDefinition): void {
    validateWorkspaceDefinition(definition);
    for (const providerName of Object.keys(definition.providers)) {
      this.providers.get(providerName)?.validateDefinition?.(definition, providerName);
    }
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
      if (instance.id === COLLECTIVE_INSTANCE_ID) continue;
      if (instance.archivedProcessAccess && instance.state === 'destroyed') {
        this.archives.set(instance.id, instance.archivedProcessAccess);
      } else if (instance.state === 'destroyed') {
        await this.deps.instances.delete(instance.id);
      } else {
        this.instances.set(instance.id, instance);
      }
    }
    await this.adoptStaticInstances();
    await this.reconcile();
    this.scheduleIdleSweep();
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
      if (
        instance.state === 'creating' ||
        instance.state === 'starting' ||
        instance.state === 'destroying'
      ) {
        instance.error = `Interrupted while ${instance.state}`;
        instance.state = 'error';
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
        instance.state =
          err instanceof WorkspaceProviderReconcileError
            ? err.state
            : err instanceof WorkspaceProviderUnavailableError
              ? 'error'
              : provider.capabilities.start
                ? 'stopped'
                : 'error';
        instance.error =
          err instanceof WorkspaceProviderReconcileError && !err.message
            ? undefined
            : err instanceof Error
              ? err.message
              : String(err);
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
      await this.transition(definition, instance, provider, 'start');
      return;
    }
    throw new WorkspaceCapabilityError(`Workspace instance '${instance.id}' is ${instance.state}`);
  }

  async resolve(participant: ParticipantConfig, requested?: string): Promise<WorkspaceSession> {
    const selected = this.selectInstance(participant, requested);
    return withKeyedLock(this.definitionLocks, selected.definitionId, async () => {
      const instance = this.selectInstance(participant, requested);
      if (instance.id !== selected.id)
        throw new WorkspaceConflictError('Workspace selection changed; retry the call');
      const definition = this.definitionFor(instance);
      if (!definition) throw new WorkspaceNotFoundError(requested ?? instance.id);
      await this.ensureRunning(instance, definition);
      const session = await this.open(instance);
      instance.lastUsedAt = nowIso();
      if (
        definition.lifecycle === 'ephemeral' &&
        (definition.idleTimeoutMs != null || definition.idleTeardownMs != null)
      ) {
        await this.deps.instances.save(instance);
        this.scheduleIdleSweep();
      }
      return session;
    });
  }

  resolveInstanceId(participant: ParticipantConfig, requested?: string): string {
    return this.selectInstance(participant, requested).id;
  }

  canAccessArchivedProcesses(workspaceId: string, participant: ParticipantConfig): boolean {
    const archive = this.archives.get(workspaceId);
    return !!archive && workspaceAclAllows(archive.access, participant);
  }

  private selectInstance(participant: ParticipantConfig, requested?: string): WorkspaceInstance {
    if (requested !== undefined) {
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
    const selected = this.selectInstance(participant, workspace);
    if (selected.state !== 'running')
      throw new WorkspaceCapabilityError(
        `Workspace instance '${selected.id}' is ${selected.state}`,
      );
    const session = await this.open(selected);
    const instance = this.instances.get(selected.id);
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
    this.validateDefinition(definition);
    return withKeyedLock(this.definitionLocks, definition.id, () =>
      this.createDefinitionLocked(definition, participant),
    );
  }

  private async createDefinitionLocked(
    definition: WorkspaceDefinition,
    participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition> {
    if (definition.id === COLLECTIVE_DEFINITION_ID) {
      throw new WorkspaceValidationError(`'${COLLECTIVE_DEFINITION_ID}' is reserved`);
    }
    if (this.definitions.has(definition.id)) {
      throw new WorkspaceConflictError(`Workspace definition '${definition.id}' already exists`);
    }
    const persisted = await this.deps.definitions.read(definition.id);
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
    try {
      if (definition.lifecycle === 'persistent') {
        await this.createInstanceInternal(definition, participant.id);
      }
    } catch (error) {
      await this.deps.definitions.delete(definition.id);
      throw error;
    }
    this.definitions.set(definition.id, definition);
    this.scheduleIdleSweep();
    this.deps.eventBus?.emit('workspace:definition-changed', {
      definitionId: definition.id,
    });
    return definition;
  }

  async modifyDefinition(
    id: string,
    patch: Partial<WorkspaceDefinition>,
    _participant: ParticipantConfig,
  ): Promise<WorkspaceDefinition> {
    return withKeyedLock(this.definitionLocks, id, () => this.modifyDefinitionLocked(id, patch));
  }

  private async modifyDefinitionLocked(
    id: string,
    patch: Partial<WorkspaceDefinition>,
  ): Promise<WorkspaceDefinition> {
    const definition = this.definitions.get(id);
    if (!definition) throw new WorkspaceNotFoundError(id);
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
    if (next.access === null) delete next.access;
    if (next.manage === null) delete next.manage;
    this.validateDefinition(next);
    await this.deps.definitions.save(next);
    this.definitions.set(id, next);
    this.scheduleIdleSweep();
    this.deps.eventBus?.emit('workspace:definition-changed', { definitionId: id });
    return next;
  }

  async deleteDefinition(id: string, _participant: ParticipantConfig): Promise<void> {
    return withKeyedLock(this.definitionLocks, id, () => this.deleteDefinitionLocked(id));
  }

  private async deleteDefinitionLocked(id: string): Promise<void> {
    const definition = this.definitions.get(id);
    if (!definition) throw new WorkspaceNotFoundError(id);
    if (id === COLLECTIVE_DEFINITION_ID) {
      throw new WorkspaceValidationError(`'${COLLECTIVE_DEFINITION_ID}' is reserved`);
    }
    const instances = [...this.instances.values()].filter(
      (instance) => instance.definitionId === id,
    );
    if (
      instances.some(({ id: instanceId }) =>
        this.deps.processManager?.hasActiveWorkspaceProcesses(instanceId),
      )
    ) {
      throw new WorkspaceConflictError('Stop running processes before removing this workspace');
    }
    for (const instance of instances) {
      const provider = this.providers.get(instance.provider);
      if (!provider)
        throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
      await this.removeInstance(definition, instance, provider);
    }
    await this.deps.definitions.delete(id);
    this.definitions.delete(id);
    this.scheduleIdleSweep();
    this.deps.eventBus?.emit('workspace:definition-changed', { definitionId: id });
  }

  async createInstance(
    definitionId: string,
    participant: ParticipantConfig,
    opts?: { provider?: string; label?: string },
  ): Promise<WorkspaceInstance> {
    return withKeyedLock(this.definitionLocks, definitionId, async () => {
      const definition = this.definitions.get(definitionId);
      if (!definition) throw new WorkspaceNotFoundError(definitionId);
      this.requireManage(definition, participant);
      return this.createInstanceInternal(definition, participant.id, opts);
    });
  }

  private async createInstanceInternal(
    definition: WorkspaceDefinition,
    creatorId: string,
    opts?: { provider?: string; label?: string },
  ): Promise<WorkspaceInstance> {
    const providerName = opts?.provider ?? definition.defaultProvider;
    if (!Object.hasOwn(definition.providers, providerName)) {
      throw new WorkspaceValidationError(
        `Provider '${providerName}' is not declared in workspace '${definition.id}'`,
      );
    }
    const provider = this.providers.get(providerName);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${providerName}' is not registered`);
    }
    this.validateDefinition(definition);
    if (definition.lifecycle === 'persistent' && this.instanceFor(definition.id)) {
      throw new WorkspaceCapabilityError(
        `Persistent definition '${definition.id}' already has an instance`,
      );
    }

    if (
      opts?.label &&
      [...this.instances.values()].some(
        (instance) => instance.definitionId === definition.id && instance.label === opts.label,
      )
    )
      throw new WorkspaceConflictError(
        `Workspace instance label '${opts.label}' is already in use`,
      );
    let ref: ProviderInstanceRef;
    if (provider.capabilities.create) {
      const createOpts: CreateOpts = { creatorId, label: opts?.label };
      ref = await provider.create!(definition, createOpts);
    } else if (provider.capabilities.static && definition.lifecycle === 'persistent') {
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
    try {
      await this.deps.instances.save(instance);
    } catch (error) {
      if (provider.capabilities.destroy) {
        try {
          await provider.destroy?.(instance);
        } catch (cleanupError) {
          console.error('workspace_instance_create_rollback_failed', {
            instanceId: instance.id,
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          });
        }
      }
      throw error;
    }
    this.instances.set(instance.id, instance);
    this.scheduleIdleSweep();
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
    return withKeyedLock(this.definitionLocks, instance.definitionId, () =>
      this.destroyInstanceLocked(instanceId, participant),
    );
  }

  private async destroyInstanceLocked(
    instanceId: string,
    participant: ParticipantConfig,
  ): Promise<void> {
    const instance = this.instances.get(instanceId);
    if (!instance) throw new WorkspaceNotFoundError(instanceId);
    const definition = this.definitionFor(instance);
    if (!definition) throw new WorkspaceNotFoundError(instanceId);
    this.requireManage(definition, participant);
    const provider = this.providers.get(instance.provider);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
    }
    if (!provider.capabilities.destroy) {
      throw new WorkspaceCapabilityError(
        `Provider '${instance.provider}' cannot destroy instances`,
      );
    }
    await this.removeInstance(definition, instance, provider);
  }

  private async removeInstance(
    definition: WorkspaceDefinition,
    instance: WorkspaceInstance,
    provider: WorkspaceProvider,
  ): Promise<void> {
    if (this.deps.processManager && provider.capabilities.processes) {
      return this.deps.processManager.withWorkspaceRemoval(instance.id, () =>
        this.removeInstanceLocked(definition, instance, provider),
      );
    }
    return this.removeInstanceLocked(definition, instance, provider);
  }

  private async removeInstanceLocked(
    definition: WorkspaceDefinition,
    instance: WorkspaceInstance,
    provider: WorkspaceProvider,
  ): Promise<void> {
    const instanceId = instance.id;
    if (provider.capabilities.destroy && instance.state !== 'destroyed') {
      await this.persistState(instance, 'destroying');
      try {
        await provider.destroy!(instance);
      } catch (err) {
        await this.persistState(instance, 'error', err);
        this.emitInstanceError(definition, instance, err);
        throw err;
      }
      await this.persistState(instance, 'destroyed');
    }
    const processHistory = provider.capabilities.processes
      ? await this.deps.processManager?.list({ workspaceId: instanceId, limit: 1 })
      : undefined;
    if (processHistory?.length) {
      const archivedProcessAccess = { access: definition.access };
      await this.deps.instances.save({
        ...instance,
        state: 'destroyed',
        updatedAt: nowIso(),
        providerState: undefined,
        archivedProcessAccess,
      });
      this.archives.set(instanceId, archivedProcessAccess);
    } else {
      await this.deps.instances.delete(instanceId);
    }
    this.instances.delete(instanceId);
    this.sessions.delete(instanceId);
    this.scheduleIdleSweep();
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
    return withKeyedLock(this.definitionLocks, instance.definitionId, () =>
      this.lifecycleLocked(instanceId, participant, verb),
    );
  }

  private requireManage(definition: WorkspaceDefinition, participant: ParticipantConfig): void {
    if (!workspaceAclAllows(definition.manage, participant)) {
      throw new WorkspaceForbiddenError(
        `Participant '${participant.id}' cannot manage workspace '${definition.id}'`,
      );
    }
  }

  private async lifecycleLocked(
    instanceId: string,
    participant: ParticipantConfig,
    verb: 'start' | 'stop',
  ): Promise<WorkspaceInstance> {
    const instance = this.instances.get(instanceId);
    if (!instance) throw new WorkspaceNotFoundError(instanceId);
    const definition = this.definitionFor(instance);
    if (!definition) throw new WorkspaceNotFoundError(instanceId);
    this.requireManage(definition, participant);
    const provider = this.providers.get(instance.provider);
    if (!provider) {
      throw new WorkspaceCapabilityError(`Provider '${instance.provider}' is not registered`);
    }
    if (!provider.capabilities[verb]) {
      throw new WorkspaceCapabilityError(
        `Provider '${instance.provider}' cannot ${verb} instances`,
      );
    }
    return this.transition(definition, instance, provider, verb);
  }

  private async transition(
    definition: WorkspaceDefinition,
    instance: WorkspaceInstance,
    provider: WorkspaceProvider,
    verb: 'start' | 'stop',
  ): Promise<WorkspaceInstance> {
    const instanceId = instance.id;
    const next = verb === 'start' ? 'running' : 'stopped';
    if (instance.state === next) return instance;
    const allowedFrom = verb === 'start' ? ['stopped', 'error'] : ['running'];
    if (!allowedFrom.includes(instance.state)) {
      throw new WorkspaceConflictError(`Workspace instance '${instanceId}' is ${instance.state}`);
    }
    if (verb === 'start') this.validateDefinition(definition);
    if (verb === 'start') await this.persistState(instance, 'starting');
    try {
      const result = await provider[verb]?.(instance);
      if (verb === 'start' && result && 'providerState' in result && result.providerState) {
        instance.providerState = result.providerState;
      }
    } catch (err) {
      await this.persistState(instance, 'error', err);
      this.emitInstanceError(definition, instance, err);
      throw err;
    }
    await this.persistState(instance, verb === 'start' ? 'running' : 'stopped');
    this.scheduleIdleSweep();
    this.deps.eventBus?.emit(
      verb === 'start' ? 'workspace:instance-started' : 'workspace:instance-stopped',
      { definitionId: definition.id, instanceId, state: instance.state },
    );
    return instance;
  }

  private async persistState(
    instance: WorkspaceInstance,
    state: WorkspaceInstance['state'],
    error?: unknown,
  ): Promise<void> {
    const now = nowIso();
    const next = {
      ...instance,
      state,
      updatedAt: now,
      ...(state === 'running' ? { lastUsedAt: now } : {}),
      error:
        error === undefined ? undefined : error instanceof Error ? error.message : String(error),
    };
    await this.deps.instances.save(next);
    Object.assign(instance, next);
    this.sessions.delete(instance.id);
  }

  private idleAction(instance: WorkspaceInstance) {
    const definition = this.definitionFor(instance);
    const provider = this.providers.get(instance.provider);
    if (definition?.lifecycle !== 'ephemeral' || !provider) return;
    if (instance.state !== 'running' && instance.state !== 'stopped') return;
    const lastUse = Date.parse(instance.lastUsedAt ?? instance.createdAt);
    const stopAt =
      instance.state === 'running' && provider.capabilities.stop && definition.idleTimeoutMs != null
        ? lastUse + definition.idleTimeoutMs
        : Infinity;
    const destroyAt =
      provider.capabilities.destroy && definition.idleTeardownMs != null
        ? lastUse + definition.idleTeardownMs
        : Infinity;
    if (!Number.isFinite(Math.min(stopAt, destroyAt))) return;
    return { definition, provider, at: Math.min(stopAt, destroyAt), destroy: destroyAt <= stopAt };
  }

  private scheduleIdleSweep(): void {
    if (this.closed || this.idleSweep) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    let next = Infinity;
    for (const instance of this.instances.values()) {
      const action = this.idleAction(instance);
      if (action) next = Math.min(next, action.at);
    }
    if (!Number.isFinite(next)) return;
    this.idleTimer = setTimeout(
      () => {
        this.idleSweep = this.sweepIdle().finally(() => {
          this.idleSweep = undefined;
          this.scheduleIdleSweep();
        });
      },
      Math.min(2 ** 31 - 1, Math.max(10, next - Date.now())),
    );
    this.idleTimer.unref();
  }

  private async sweepIdle(): Promise<void> {
    for (const instance of this.instances.values()) {
      await withKeyedLock(this.definitionLocks, instance.definitionId, async () => {
        if (this.closed || !this.instances.has(instance.id)) return;
        const action = this.idleAction(instance);
        if (!action || action.at > Date.now()) return;
        if (this.deps.processManager?.hasActiveWorkspaceProcesses(instance.id)) {
          instance.lastUsedAt = nowIso();
          return;
        }
        try {
          if (action.destroy)
            await this.removeInstance(action.definition, instance, action.provider);
          else await this.transition(action.definition, instance, action.provider, 'stop');
        } catch (error) {
          // Back off if the state couldn't be saved. Provider failures persist an error state.
          instance.lastUsedAt = nowIso();
          console.error('workspace_idle_cleanup_failed', { instanceId: instance.id, error });
        }
      });
    }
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
    this.closed = true;
    clearTimeout(this.idleTimer);
    await this.idleSweep;
    this.sessions.clear();
  }
}
