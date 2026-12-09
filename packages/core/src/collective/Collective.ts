import type { Storage } from '../storage/Storage.js';
import type { MiddlewareInstanceConfig, ParticipantConfig } from '@legion-collective/types';
import { ConflictError, InvariantError, ParticipantNotFoundError } from '../errors/LegionError.js';
import { createDefaultParticipants } from './default-participants.js';
import { EventBus } from '../events/EventBus.js';
import {
  mergeParticipantPatch,
  validateEffectiveParticipant,
  validateParticipantShape,
  type ParticipantPatch,
} from './participant-merge.js';
import {
  ENVIRONMENT_LABEL_PATTERN,
  RESERVED_ENVIRONMENTS,
  validateEnvironmentLabel,
} from '../environment/environment.js';

const PARTICIPANTS_PREFIX = 'collective/participants';
const PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function assertId(id: string): void {
  if (typeof id !== 'string' || !PARTICIPANT_ID_PATTERN.test(id))
    throw new Error(`Invalid participant id: ${id}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readRecord(storage: Storage, path: string): Promise<ParticipantPatch | undefined> {
  const raw = await storage.read(path);
  if (raw === null) return undefined;
  try {
    const record: unknown = JSON.parse(raw);
    if (!isObject(record)) throw new Error('expected a JSON object');
    return record;
  } catch (error) {
    throw new Error(`${path}: ${error}`);
  }
}

function candidate(
  id: string,
  base: ParticipantConfig | undefined,
  patch?: ParticipantPatch,
  environment?: string | null,
): ParticipantConfig {
  const paths = [
    base && `${PARTICIPANTS_PREFIX}/${id}.json`,
    patch && `${PARTICIPANTS_PREFIX}/${id}.${environment}.json`,
  ]
    .filter(Boolean)
    .join(' + ');
  try {
    const effective = patch ? mergeParticipantPatch(base, patch) : base!;
    // Legacy base-only records may omit type-specific fields (the runtime
    // defaults them); patched effective records must be complete.
    const errors = patch
      ? validateEffectiveParticipant(effective)
      : validateParticipantShape(effective);
    if (effective.id !== id) errors.push(`id must match filename: ${id}`);
    if (errors.length) throw new Error(errors.join('; '));
    return effective;
  } catch (error) {
    throw new InvariantError(`Invalid participant '${id}' (${paths}): ${error}`);
  }
}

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
  private mutationTail = Promise.resolve();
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
    if (environment !== null) validateEnvironmentLabel(environment);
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
        const config = (await readRecord(
          storage,
          `${PARTICIPANTS_PREFIX}/${file}`,
        )) as unknown as ParticipantConfig;
        if (config) base.set(id, config);
      } else if (parts.length === 2) {
        const [id, patchEnvironment] = parts;
        if (
          !PARTICIPANT_ID_PATTERN.test(id) ||
          patchEnvironment.length > 32 ||
          !ENVIRONMENT_LABEL_PATTERN.test(patchEnvironment) ||
          RESERVED_ENVIRONMENTS.has(patchEnvironment)
        ) {
          console.warn(`[legion] ignoring participant file with invalid patch shape: ${file}`);
          continue;
        }
        patchIds.add(id);
        if (environment === patchEnvironment) {
          const patch = await readRecord(storage, `${PARTICIPANTS_PREFIX}/${file}`);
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
      if (patch) {
        participants.set(id, candidate(id, baseConfig, patch, environment));
      } else {
        if (baseConfig!.id !== id)
          throw new InvariantError(
            `Invalid participant '${id}' (${PARTICIPANTS_PREFIX}/${id}.json): id must match filename`,
          );
        participants.set(id, baseConfig!);
      }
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
    assertId(id);
    if (environment === null) return this.getBase(id);
    validateEnvironmentLabel(environment);
    if (environment === this._environment) return this.get(id);
    const base = this.baseParticipants.get(id);
    const patch = await this.readPatch(id, environment);
    if (!base && !patch) return undefined;
    if (!patch) return base ? structuredClone(base) : undefined;
    return structuredClone(candidate(id, base, patch, environment));
  }

  /** Base participant ids plus ids that exist only as environment patches. */
  allParticipantIds(): Set<string> {
    return new Set([...this.baseParticipants.keys(), ...this.allPatchIds]);
  }

  /** Base records only, detached. Env-only participants are absent. */
  listBase(): ParticipantConfig[] {
    return [...this.baseParticipants.values()].map((participant) => structuredClone(participant));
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
    assertId(id);
    validateEnvironmentLabel(environment);
    if (environment === this._environment) return this.envPatches.get(id) ?? null;
    if (!this.storage) return null;
    return (
      (await readRecord(this.storage, `${PARTICIPANTS_PREFIX}/${id}.${environment}.json`)) ?? null
    );
  }

  private publish(config: ParticipantConfig): void {
    const previous = this.participants.get(config.id);
    this.participants.set(config.id, config);
    const wasActive = !!previous && (previous.status ?? 'active') === 'active';
    const active = (config.status ?? 'active') === 'active';
    if (wasActive !== active)
      this.eventBus?.emit(active ? 'participant:active' : 'participant:retired', {
        participantId: config.id,
      });
  }

  private async persistAndPublish(config: ParticipantConfig): Promise<void> {
    assertId(config.id);
    const effective = this.envPatches.has(config.id)
      ? candidate(config.id, config, this.envPatches.get(config.id), this.environment)
      : config;
    await this.persistBase(config);
    this.baseParticipants.set(config.id, config);
    this.publish(effective);
  }

  private async writePatch(
    id: string,
    environment: string,
    patch: ParticipantPatch,
  ): Promise<ParticipantConfig> {
    const effective = candidate(id, this.baseParticipants.get(id), patch, environment);
    await this.persistPatch(id, environment, patch);
    this.allPatchIds.add(id);
    if (environment === this.environment) {
      this.envPatches.set(id, patch);
      this.publish(effective);
    }
    return structuredClone(effective);
  }

  getActive(id: string): ParticipantConfig | undefined {
    const record = this.getStored(id);
    return record && (record.status ?? 'active') === 'active' ? structuredClone(record) : undefined;
  }

  hasIdentityOverlay(id: string): boolean {
    return this.envPatches.has(id) && Object.hasOwn(this.envPatches.get(id)!, 'identities');
  }

  private async withParticipantMutation<T>(id: string, mutate: () => Promise<T>): Promise<T> {
    assertId(id);
    // Operator-count invariants span multiple participant IDs.
    const result = this.mutationTail.then(mutate);
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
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
      if (this.allParticipantIds().has(config.id)) {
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
      assertId(config.id);
      validateEnvironmentLabel(environment);
      await this.writePatch(
        config.id,
        environment,
        structuredClone(withStatus) as unknown as ParticipantPatch,
      );
    });
  }

  private async seedWithoutCreationLock(participants: ParticipantConfig[]): Promise<void> {
    for (const participant of participants) {
      await this.withParticipantMutation(participant.id, async () => {
        const withStatus: ParticipantConfig = { status: 'active', ...participant };
        await this.persistAndPublish(withStatus);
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
      const target = await this.getEffective(id, environment);
      if (!target) {
        if (environment === null && this.get(id))
          throw new InvariantError(
            `Participant '${id}' has no base file; pass environment to edit an environment overlay`,
          );
        throw new ParticipantNotFoundError(id);
      }
      if (Object.hasOwn(patch, 'id') && patch.id !== id)
        throw new InvariantError(`id must match filename: ${id}`);
      if (patch.status === 'retired' && target.protected)
        throw new InvariantError(`Cannot retire protected participant: ${id}`);
      const retiring = patch.status === 'retired';
      if (
        target.operator &&
        (target.status ?? 'active') === 'active' &&
        (retiring || (Object.hasOwn(patch, 'operator') && patch.operator !== true)) &&
        !(await this.activeOperatorIds(environment, id)).length
      ) {
        throw new InvariantError(
          retiring
            ? 'Cannot retire the last active operator'
            : 'Cannot strip operator authority from the last operator',
        );
      }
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
        await this.persistAndPublish(candidate(id, updated, undefined, environment));
        return;
      }

      const existingPatch = (await this.readPatch(id, environment)) ?? {};
      const nextPatch = applyPatchToEnvPatch(existingPatch, patch as ParticipantPatch);
      await this.writePatch(id, environment, nextPatch);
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
        await this.persistAndPublish(candidate(participantId, updated));
        return structuredClone(this.participants.get(participantId)!);
      }

      const effective = await this.getEffective(participantId, environment);
      if (!effective) throw new ParticipantNotFoundError(participantId);
      const revision = (effective.middlewareRevision ?? 0) + 1;
      const existingPatch = (await this.readPatch(participantId, environment)) ?? {};
      const nextPatch = {
        ...existingPatch,
        middleware: detachedMiddleware,
        middlewareRevision: revision,
      };
      return this.writePatch(participantId, environment, nextPatch);
    });
  }

  async retire(id: string, options: CollectiveWriteOptions = {}): Promise<void> {
    await this.update(id, { status: 'retired' }, options);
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
  if (patch.tools !== undefined && patch.tools !== null && !isObject(patch.tools))
    throw new Error('tools must be an object');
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
