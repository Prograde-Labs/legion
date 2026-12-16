import type { WorkspaceInstance } from '@legion-collective/types';
import type { Storage } from '../storage/Storage.js';
import { validateWorkspaceAcl } from './WorkspaceDefinitionStore.js';

const states = new Set([
  'creating',
  'starting',
  'running',
  'stopped',
  'destroying',
  'destroyed',
  'error',
]);

function validateRecord(id: string, value: WorkspaceInstance): void {
  if (
    value.id !== id ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(id) ||
    typeof value.definitionId !== 'string' ||
    typeof value.provider !== 'string' ||
    typeof value.creatorId !== 'string' ||
    !states.has(value.state) ||
    typeof value.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    typeof value.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.updatedAt)) ||
    (value.lastUsedAt !== undefined &&
      (typeof value.lastUsedAt !== 'string' || !Number.isFinite(Date.parse(value.lastUsedAt))))
  ) {
    throw new Error('Invalid workspace instance record');
  }
  const archive = value.archivedProcessAccess;
  if (archive !== undefined) {
    if (
      !archive ||
      typeof archive !== 'object' ||
      Array.isArray(archive) ||
      value.state !== 'destroyed'
    ) {
      throw new Error('Invalid workspace process archive');
    }
    validateWorkspaceAcl(archive.access, 'archived process access');
  }
}

export class WorkspaceInstanceStore {
  private readonly storage: Storage;

  constructor(storage: Storage) {
    this.storage = storage.scope('workspaces/instances');
  }

  async list(): Promise<WorkspaceInstance[]> {
    const ids = await this.storage.list('');
    const instances: WorkspaceInstance[] = [];
    for (const id of ids) {
      try {
        const instance = await this.get(id);
        if (instance) instances.push(instance);
      } catch (err) {
        console.error('workspace_instance_store_skip', {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return instances.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<WorkspaceInstance | null> {
    const instance = await this.storage.readJson<WorkspaceInstance>(id);
    if (instance !== null) validateRecord(id, instance);
    return instance;
  }

  async save(instance: WorkspaceInstance): Promise<void> {
    await this.storage.writeJson(instance.id, instance);
  }

  async delete(id: string): Promise<void> {
    await this.storage.delete(id);
  }
}
