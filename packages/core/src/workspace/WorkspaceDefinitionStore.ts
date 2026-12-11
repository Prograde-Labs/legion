import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkspaceAcl, WorkspaceDefinition } from '@legion-collective/types';
import { WorkspaceValidationError } from './errors.js';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function validateAcl(value: unknown, field: string): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkspaceValidationError(`${field} must be an object`);
  }
  const acl = value as WorkspaceAcl;
  for (const key of ['participants', 'groups'] as const) {
    const list = acl[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string' && entry.trim())) {
      throw new WorkspaceValidationError(`${field}.${key} must be an array of non-empty strings`);
    }
  }
}

export function validateWorkspaceDefinition(definition: WorkspaceDefinition): void {
  if (typeof definition.id !== 'string' || !ID_PATTERN.test(definition.id)) {
    throw new WorkspaceValidationError(`Invalid workspace definition id: ${definition.id}`);
  }
  if (typeof definition.name !== 'string' || !definition.name.trim()) {
    throw new WorkspaceValidationError('Workspace definition name must be non-empty');
  }
  if (definition.lifecycle !== 'persistent' && definition.lifecycle !== 'ephemeral') {
    throw new WorkspaceValidationError(`Invalid lifecycle: ${definition.lifecycle}`);
  }
  if (!definition.spec || typeof definition.spec !== 'object') {
    throw new WorkspaceValidationError('Workspace definition spec must be an object');
  }
  if (!definition.providers || typeof definition.providers !== 'object') {
    throw new WorkspaceValidationError('Workspace definition providers must be an object');
  }
  if (
    typeof definition.defaultProvider !== 'string' ||
    !(definition.defaultProvider in definition.providers)
  ) {
    throw new WorkspaceValidationError(
      `defaultProvider '${definition.defaultProvider}' is not declared in providers`,
    );
  }
  validateAcl(definition.access, 'access');
  validateAcl(definition.manage, 'manage');
  for (const field of ['idleTimeoutMs', 'idleTeardownMs'] as const) {
    const value = definition[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new WorkspaceValidationError(`${field} must be a non-negative number or null`);
    }
  }
}

export class WorkspaceDefinitionStore {
  private readonly dir: string;

  constructor(private readonly collectiveRoot: string) {
    this.dir = join(this.collectiveRoot, '.legion', 'workspaces', 'definitions');
  }

  private file(id: string): string {
    if (!ID_PATTERN.test(id)) {
      throw new WorkspaceValidationError(`Invalid workspace definition id: ${id}`);
    }
    return join(this.dir, `${id}.json`);
  }

  async list(): Promise<WorkspaceDefinition[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const definitions: WorkspaceDefinition[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const definition = await this.read(name.slice(0, -5));
      if (definition) definitions.push(definition);
    }
    return definitions.sort((a, b) => a.id.localeCompare(b.id));
  }

  async read(id: string): Promise<WorkspaceDefinition | null> {
    let raw: string;
    try {
      raw = await readFile(this.file(id), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new WorkspaceValidationError(`Invalid JSON in workspace definition ${id}`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new WorkspaceValidationError(`Workspace definition ${id} must be a JSON object`);
    }
    const definition = parsed as WorkspaceDefinition;
    validateWorkspaceDefinition(definition);
    if (definition.id !== id) {
      throw new WorkspaceValidationError(
        `Workspace definition ${id} declares mismatched id '${definition.id}'`,
      );
    }
    return definition;
  }

  async save(definition: WorkspaceDefinition): Promise<void> {
    validateWorkspaceDefinition(definition);
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file(definition.id), `${JSON.stringify(definition, null, 2)}\n`, 'utf8');
  }

  async delete(id: string): Promise<void> {
    await rm(this.file(id), { force: true });
  }
}
