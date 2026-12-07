import type { Storage } from '../storage/Storage.js';
import type { MiddlewareInstanceConfig, ParticipantConfig } from '@legion-collective/types';
import { ConflictError, InvariantError, ParticipantNotFoundError } from '../errors/LegionError.js';
import { createDefaultParticipants } from './default-participants.js';
import { EventBus } from '../events/EventBus.js';
import {
  mergeParticipantPatch,
  validateEffectiveParticipant,
  type ParticipantPatch,
} from './participant-merge.js';
import { ENVIRONMENT_LABEL_PATTERN, RESERVED_ENVIRONMENTS } from '../environment/environment.js';

const PARTICIPANTS_PREFIX = 'collective/participants';
const PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface CollectiveLoadOptions {
  environment?: string | null;
}

export interface CollectiveWriteOptions {
  environment?: string | null;
}

export class Collective {
  private participants = new Map<string, ParticipantConfig>();
  private baseParticipants = new Map<string, ParticipantConfig>();
  private envPatches = new Map<string, ParticipantPatch>();
  private allPatchIds = new Set<string>();
  private _environment: string | null = null;
  private participantMutationTails = new Map<string, Promise<void>>();
  private participantCreationTail = Promise.resolve();
  private _eventBus?: EventBus;
  private storage?: Storage;

  get environment(): string | null {
    return this._environment;
  }

  get eventBus(): EventBus | undefined {
    return this._eventBus;
  }
  set eventBus(v: EventBus | undefined) {
    this._eventBus = v;
  }

  get storageForWriting(): Storage | undefined {
    return this.storage;
  }

  constructor(eventBus: EventBus);
  constructor(storage: Storage, participants: ParticipantConfig[]);
  constructor(storageOrEventBus: Storage | EventBus, participants?: ParticipantConfig[]) {
    if (storageOrEventBus instanceof EventBus) {
      this._eventBus = storageOrEventBus;
    } else {
      this.storage = storageOrEventBus;
      for (const p of participants!) {
        this.participants.set(p.id, p);
        this.baseParticipants.set(p.id, p);
      }
    }
  }

  static async load(storage: Storage, options: CollectiveLoadOptions = {}): Promise<Collective> {
    const environment = options.environment ?? null;
    const files = await storage.list(PARTICIPANTS_PREFIX);
    const base = new Map<string, ParticipantConfig>();
    const patches = new Map<string, ParticipantPatch>();
    const patchIds = new Set<string>();

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const stem = file.slice(0, -'.json'.length);
      const parts = stem.split('.');
      if (parts.length === 1) {
        const id = parts[0];
        if (!PARTICIPANT_ID_PATTERN.test(id)) {
          console.warn(`[legion] ignoring participant file with invalid id: ${file}`);
          continue;
        }
        const config = await storage.readJson<ParticipantConfig>(`${PARTICIPANTS_PREFIX}/${file}`);
        if (config) base.set(id, config);
      } else if (parts.length === 2) {
        const [id, patchEnvironment] = parts;
        if (
          !PARTICIPANT_ID_PATTERN.test(id) ||
          !ENVIRONMENT_LABEL_PATTERN.test(patchEnvironment) ||
          RESERVED_ENVIRONMENTS.has(patchEnvironment)
        ) {
          console.warn(`[legion] ignoring participant file with invalid patch shape: ${file}`);
          continue;
        }
        patchIds.add(id);
        if (environment === patchEnvironment) {
          const patch = await storage.readJson<ParticipantPatch>(`${PARTICIPANTS_PREFIX}/${file}`);
          if (patch) patches.set(id, patch);
        }
      } else {
        console.warn(`[legion] ignoring participant file with unexpected name: ${file}`);
      }
    }

    const participants = new Map<string, ParticipantConfig>();
    for (const id of new Set([...base.keys(), ...patches.keys()])) {
      const baseConfig = base.get(id);
      const patch = patches.get(id);
      const effective = patch ? mergeParticipantPatch(baseConfig, patch) : baseConfig!;
      if (patch) {
        const errors = validateEffectiveParticipant(effective);
        if (errors.length > 0) {
          const paths = [
            baseConfig ? `${PARTICIPANTS_PREFIX}/${id}.json` : undefined,
            `${PARTICIPANTS_PREFIX}/${id}.${environment}.json`,
          ]
            .filter(Boolean)
            .join(' + ');
          throw new Error(
            `Invalid participant '${id}' after applying environment '${environment}' (${paths}): ${errors.join('; ')}`,
          );
        }
      }
      participants.set(id, effective);
    }

    const collective = new Collective(storage, [...participants.values()]);
    collective._environment = environment;
    collective.baseParticipants = base;
    collective.envPatches = patches;
    collective.allPatchIds = patchIds;
    return collective;
  }

  getBase(id: string): ParticipantConfig | undefined {
    const participant = this.baseParticipants.get(id);
    return participant ? structuredClone(participant) : undefined;
  }

  hasAnyPatch(id: string): boolean {
    return this.allPatchIds.has(id);
  }

  /**
   * Resolve a participant as it would appear in `environment` without changing
   * active state. `null` means the base record; the active environment uses the
   * in-memory effective record; any other environment merges the stored patch
   * over the base (or the patch alone for an env-only participant).
   */
  async getEffective(
    id: string,
    environment: string | null,
  ): Promise<ParticipantConfig | undefined> {
    if (environment === null) return this.getBase(id);
    if (environment === this._environment) return this.get(id);
    const base = this.baseParticipants.get(id);
    const patch = await this.readPatch(id, environment);
    if (!base && !patch) return undefined;
    if (!patch) return base ? structuredClone(base) : undefined;
    return structuredClone(mergeParticipantPatch(base, patch));
  }

  /** Base participant ids plus ids that exist only as environment patches. */
  allParticipantIds(): Set<string> {
    return new Set([...this.baseParticipants.keys(), ...this.allPatchIds]);
  }

  get(id: string): ParticipantConfig | undefined {
    const participant = this.getStored(id);
    return participant ? structuredClone(participant) : undefined;
  }

  getOrThrow(id: string): ParticipantConfig {
    return structuredClone(this.getStoredOrThrow(id));
  }

  list(): ParticipantConfig[] {
    return this.listStored().map((participant) => structuredClone(participant));
  }

  listActive(): ParticipantConfig[] {
    return this.listStored()
      .filter((participant) => (participant.status ?? 'active') === 'active')
      .map((participant) => structuredClone(participant));
  }

  findByIdentity(connector: string, externalId: string): ParticipantConfig | undefined {
    const participant = this.listStored().find((candidate) =>
      candidate.identities?.some(
        (identity) => identity.connector === connector && identity.externalId === externalId,
      ),
    );
    return participant ? structuredClone(participant) : undefined;
  }

  operators(): ParticipantConfig[] {
    return this.operatorsStored().map((participant) => structuredClone(participant));
  }

  private getStored(id: string): ParticipantConfig | undefined {
    return this.participants.get(id);
  }

  private getStoredOrThrow(id: string): ParticipantConfig {
    const participant = this.getStored(id);
    if (!participant) throw new ParticipantNotFoundError(id);
    return participant;
  }

  private listStored(): ParticipantConfig[] {
    return [...this.participants.values()];
  }

  private operatorsStored(): ParticipantConfig[] {
    return this.listStored().filter(
      (participant) =>
        (participant.status ?? 'active') === 'active' && participant.operator === true,
    );
  }

  private async activeOperatorIds(
    environment: string | null,
    excludeId: string,
  ): Promise<string[]> {
    const ids = new Set([...this.baseParticipants.keys(), ...this.allPatchIds]);
    const operators: string[] = [];
    for (const id of ids) {
      if (id === excludeId) continue;
      const participant = await this.getEffective(id, environment);
      if (
        participant &&
        (participant.status ?? 'active') === 'active' &&
        participant.operator === true
      ) {
        operators.push(id);
      }
    }
    return operators;
  }

  private async persistBase(config: ParticipantConfig): Promise<void> {
    if (!this.storage) return;
    await this.storage.writeJson(`${PARTICIPANTS_PREFIX}/${config.id}.json`, config);
  }

  private async persistPatch(
    id: string,
    environment: string,
    patch: ParticipantPatch,
  ): Promise<void> {
    if (!this.storage) return;
    await this.storage.writeJson(`${PARTICIPANTS_PREFIX}/${id}.${environment}.json`, patch);
  }

  private async readPatch(id: string, environment: string): Promise<ParticipantPatch | null> {
    if (!this.storage) return null;
    return this.storage.readJson<ParticipantPatch>(
      `${PARTICIPANTS_PREFIX}/${id}.${environment}.json`,
    );
  }

  private recompute(id: string): void {
    const base = this.baseParticipants.get(id);
    const patch = this.envPatches.get(id);
    if (!base && !patch) {
      this.participants.delete(id);
      return;
    }
    if (!patch) {
      this.participants.set(id, base!);
      return;
    }
    const effective = mergeParticipantPatch(base, patch);
    const errors = validateEffectiveParticipant(effective);
    if (errors.length > 0) {
      throw new Error(
        `Invalid participant '${id}' after applying environment '${this._environment}': ${errors.join('; ')}`,
      );
    }
    this.participants.set(id, effective);
  }

  private async persistAndPublish(config: ParticipantConfig): Promise<void> {
    await this.persistBase(config);
    this.baseParticipants.set(config.id, config);
    this.recompute(config.id);
  }

  private async withParticipantMutation<T>(id: string, mutate: () => Promise<T>): Promise<T> {
    const previous = this.participantMutationTails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.participantMutationTails.set(id, current);
    await previous;
    try {
      return await mutate();
    } finally {
      release();
      if (this.participantMutationTails.get(id) === current) {
        this.participantMutationTails.delete(id);
      }
    }
  }

  private async withParticipantCreation<T>(create: () => Promise<T>): Promise<T> {
    const previous = this.participantCreationTail;
    let release!: () => void;
    this.participantCreationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await create();
    } finally {
      release();
    }
  }

  private async addWithoutCreationLock(config: ParticipantConfig): Promise<void> {
    await this.withParticipantMutation(config.id, async () => {
      if (this.participants.has(config.id)) {
        throw new ConflictError(`Participant already exists: ${config.id}`);
      }
      const withStatus: ParticipantConfig = { status: 'active', ...config };
      await this.persistAndPublish(withStatus);
    });
  }

  private async addEnvWithoutCreationLock(
    config: ParticipantConfig,
    environment: string,
  ): Promise<void> {
    await this.withParticipantMutation(config.id, async () => {
      if (this.baseParticipants.has(config.id) || this.allPatchIds.has(config.id)) {
        throw new ConflictError(`Participant already exists: ${config.id}`);
      }
      const withStatus: ParticipantConfig = { status: 'active', ...config };
      const errors = validateEffectiveParticipant(withStatus);
      if (errors.length > 0) {
        throw new InvariantError(`Invalid participant '${config.id}': ${errors.join('; ')}`);
      }
      const patch = structuredClone(withStatus) as unknown as ParticipantPatch;
      await this.persistPatch(config.id, environment, patch);
      this.allPatchIds.add(config.id);
      if (environment === this._environment) {
        this.envPatches.set(config.id, patch);
        this.recompute(config.id);
      }
    });
  }

  private async seedWithoutCreationLock(participants: ParticipantConfig[]): Promise<void> {
    for (const participant of participants) {
      await this.withParticipantMutation(participant.id, async () => {
        const withStatus: ParticipantConfig = { status: 'active', ...participant };
        await this.persistAndPublish(withStatus);
        this.eventBus?.emit('participant:active', { participantId: withStatus.id });
      });
    }
  }

  async add(config: ParticipantConfig): Promise<void> {
    const detached = structuredClone(config);
    await this.withParticipantCreation(() => this.addWithoutCreationLock(detached));
  }

  async addEnv(config: ParticipantConfig, environment: string): Promise<void> {
    const detached = structuredClone(config);
    await this.withParticipantCreation(() => this.addEnvWithoutCreationLock(detached, environment));
  }

  async update(
    id: string,
    patch: Partial<ParticipantConfig> | ParticipantPatch,
    options: CollectiveWriteOptions = {},
  ): Promise<void> {
    const environment = options.environment ?? null;
    await this.withParticipantMutation(id, async () => {
      if (environment === null) {
        const existing = this.baseParticipants.get(id);
        if (!existing) {
          throw new InvariantError(
            `Participant '${id}' has no base file; pass environment to edit an environment overlay`,
          );
        }
        const basePatch = patch as Partial<ParticipantConfig>;
        const updated = { ...existing, ...basePatch } as ParticipantConfig;
        for (const key of Object.keys(updated) as (keyof ParticipantConfig)[]) {
          if (updated[key] === undefined) delete updated[key];
        }
        if (Object.hasOwn(basePatch, 'middleware')) {
          updated.middleware =
            basePatch.middleware === undefined ? undefined : structuredClone(basePatch.middleware);
          updated.middlewareRevision = (existing.middlewareRevision ?? 0) + 1;
        } else if (basePatch.middlewareRevision !== undefined) {
          updated.middlewareRevision = Math.max(
            existing.middlewareRevision ?? 0,
            basePatch.middlewareRevision,
          );
        }
        if (existing.operator === true && updated.operator === false) {
          const otherOperators = this.operatorsStored().filter(
            (participant) => participant.id !== id,
          );
          if (otherOperators.length === 0) {
            throw new InvariantError('Cannot strip operator authority from the last operator');
          }
        }
        await this.persistAndPublish(updated);
        return;
      }

      const existingPatch = (await this.readPatch(id, environment)) ?? {};
      const nextPatch = applyPatchToEnvPatch(existingPatch, patch as ParticipantPatch);
      await this.persistPatch(id, environment, nextPatch);
      this.allPatchIds.add(id);
      if (environment === this._environment) {
        this.envPatches.set(id, nextPatch);
        this.recompute(id);
      }
    });
  }

  async replaceMiddleware(
    participantId: string,
    middleware: MiddlewareInstanceConfig[],
    options: CollectiveWriteOptions = {},
  ): Promise<ParticipantConfig> {
    const environment = options.environment ?? null;
    const detachedMiddleware = structuredClone(middleware);
    return this.withParticipantMutation(participantId, async () => {
      if (environment === null) {
        const existing = this.baseParticipants.get(participantId);
        if (!existing) {
          throw new InvariantError(
            `Participant '${participantId}' has no base file; pass environment to edit an environment overlay`,
          );
        }
        const updated = {
          ...existing,
          middleware: detachedMiddleware,
          middlewareRevision: (existing.middlewareRevision ?? 0) + 1,
        } as ParticipantConfig;
        await this.persistAndPublish(updated);
        return structuredClone(this.participants.get(participantId)!);
      }

      const effective =
        this.participants.get(participantId) ?? this.baseParticipants.get(participantId);
      const revision = (effective?.middlewareRevision ?? 0) + 1;
      const existingPatch = (await this.readPatch(participantId, environment)) ?? {};
      const nextPatch = {
        ...existingPatch,
        middleware: detachedMiddleware,
        middlewareRevision: revision,
      };
      await this.persistPatch(participantId, environment, nextPatch);
      this.allPatchIds.add(participantId);
      if (environment === this._environment) {
        this.envPatches.set(participantId, nextPatch);
        this.recompute(participantId);
      }
      const base = this.baseParticipants.get(participantId);
      return structuredClone(
        environment === this._environment
          ? this.participants.get(participantId)!
          : mergeParticipantPatch(base, nextPatch),
      );
    });
  }

  async retire(id: string, options: CollectiveWriteOptions = {}): Promise<void> {
    const environment = options.environment ?? null;
    await this.withParticipantMutation(id, async () => {
      const existing =
        environment === null ? this.getStoredOrThrow(id) : await this.getEffective(id, environment);
      if (!existing) throw new ParticipantNotFoundError(id);
      if (existing.protected) {
        throw new InvariantError(`Cannot retire protected participant: ${id}`);
      }
      if (existing.operator === true) {
        const otherActiveOperators =
          environment === null
            ? this.operatorsStored().filter((participant) => participant.id !== id)
            : await this.activeOperatorIds(environment, id);
        if (otherActiveOperators.length === 0) {
          throw new InvariantError('Cannot retire the last active operator');
        }
      }

      if (environment === null) {
        const base = this.baseParticipants.get(id);
        if (!base) {
          throw new InvariantError(
            `Participant '${id}' has no base file; pass environment to edit an environment overlay`,
          );
        }
        await this.persistAndPublish({ ...base, status: 'retired' as const });
      } else {
        const existingPatch = (await this.readPatch(id, environment)) ?? {};
        const nextPatch = { ...existingPatch, status: 'retired' as const };
        await this.persistPatch(id, environment, nextPatch);
        this.allPatchIds.add(id);
        if (environment === this._environment) {
          this.envPatches.set(id, nextPatch);
          this.recompute(id);
        }
      }
      this.eventBus?.emit('participant:retired', { participantId: id });
    });
  }

  async seed(participants: ParticipantConfig[]): Promise<void> {
    const detachedParticipants = structuredClone(participants);
    await this.withParticipantCreation(() => this.seedWithoutCreationLock(detachedParticipants));
  }

  async seedDefaultsIfEmpty(): Promise<string[]> {
    return this.withParticipantCreation(async () => {
      if (this.participants.size > 0) return [];
      const defaults = createDefaultParticipants();
      for (const config of defaults) await this.addWithoutCreationLock(config);
      return defaults.map((participant) => participant.id);
    });
  }
}

function applyPatchToEnvPatch(
  existing: ParticipantPatch,
  patch: ParticipantPatch,
): ParticipantPatch {
  const next = structuredClone(existing);
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'tools') {
      const tools = { ...((next.tools as Record<string, unknown>) ?? {}) };
      for (const [tool, policy] of Object.entries((value ?? {}) as Record<string, unknown>)) {
        if (policy === undefined) continue;
        tools[tool] = policy;
      }
      next.tools = tools;
    } else if (value === undefined) {
      delete next[key];
    } else {
      next[key] = structuredClone(value);
    }
  }
  return next;
}
