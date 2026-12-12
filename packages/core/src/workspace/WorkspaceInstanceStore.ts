import type { WorkspaceInstance } from '@legion-collective/types';
import type { Storage } from '../storage/Storage.js';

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
        const instance = await this.storage.readJson<WorkspaceInstance>(id);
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
    return this.storage.readJson<WorkspaceInstance>(id);
  }

  async save(instance: WorkspaceInstance): Promise<void> {
    await this.storage.writeJson(instance.id, instance);
  }

  async delete(id: string): Promise<void> {
    await this.storage.delete(id);
  }
}
