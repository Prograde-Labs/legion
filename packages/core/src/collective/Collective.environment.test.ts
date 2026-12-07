import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from './Collective.js';
import type { AgentConfig, UserConfig } from '@legion-collective/types';

const baseAgent: AgentConfig = {
  id: 'assistant',
  name: 'Assistant',
  type: 'agent',
  status: 'active',
  tools: { communicate: 'auto', file_write: 'auto' },
  systemPrompt: 'Base prompt',
  model: { model: 'gpt-4o' },
  maxIterations: 20,
};

const baseUser: UserConfig = {
  id: 'operator',
  name: 'Operator',
  type: 'user',
  status: 'active',
  tools: {},
  operator: true,
  protected: true,
};

async function seed(): Promise<MemoryStorage> {
  const storage = new MemoryStorage();
  await storage.writeJson('collective/participants/assistant.json', baseAgent);
  await storage.writeJson('collective/participants/operator.json', baseUser);
  await storage.writeJson('collective/participants/assistant.dev.json', {
    tools: { file_write: 'requires_approval' },
  });
  await storage.writeJson('collective/participants/assistant.prod.json', {
    tools: { file_write: 'auto' },
  });
  return storage;
}

describe('Collective environment loading', () => {
  it('applies only the active environment patch', async () => {
    const storage = await seed();
    const dev = await Collective.load(storage, { environment: 'dev' });
    expect(dev.get('assistant')?.tools.file_write).toBe('requires_approval');

    const prod = await Collective.load(storage, { environment: 'prod' });
    expect(prod.get('assistant')?.tools.file_write).toBe('auto');

    const none = await Collective.load(storage);
    expect(none.get('assistant')?.tools.file_write).toBe('auto');
  });

  it('creates env-only participants from patches without a base', async () => {
    const storage = await seed();
    await storage.writeJson('collective/participants/dev-only.dev.json', {
      id: 'dev-only',
      name: 'Dev Only',
      type: 'agent',
      status: 'active',
      tools: {},
      systemPrompt: 'dev only',
      model: { model: 'gpt-4o' },
      maxIterations: 5,
    });
    const dev = await Collective.load(storage, { environment: 'dev' });
    expect(dev.get('dev-only')?.name).toBe('Dev Only');
    expect(dev.getBase('dev-only')).toBeUndefined();
    expect(dev.hasAnyPatch('dev-only')).toBe(true);
  });

  it('rejects an invalid merged participant', async () => {
    const storage = await seed();
    await storage.writeJson('collective/participants/assistant.dev.json', {
      systemPrompt: '',
    });
    await expect(Collective.load(storage, { environment: 'dev' })).rejects.toThrow(
      /Invalid participant 'assistant'/,
    );
  });
});

describe('Collective environment writes', () => {
  let storage: MemoryStorage;
  let collective: Collective;

  beforeEach(async () => {
    storage = await seed();
    collective = await Collective.load(storage, { environment: 'dev' });
  });

  it('base updates persist the base record, not the merged record', async () => {
    await collective.update('assistant', { systemPrompt: 'New base prompt' });
    const base = await storage.readJson<AgentConfig>('collective/participants/assistant.json');
    expect(base?.systemPrompt).toBe('New base prompt');
    expect(base?.tools.file_write).toBe('auto');
    expect(collective.get('assistant')?.tools.file_write).toBe('requires_approval');
  });

  it('env updates write only the supplied fields into the patch file', async () => {
    await collective.update('assistant', { tools: { file_write: 'auto' } }, { environment: 'dev' });
    const patch = await storage.readJson<Record<string, unknown>>(
      'collective/participants/assistant.dev.json',
    );
    expect(patch).toEqual({ tools: { file_write: 'auto' } });
    expect(collective.get('assistant')?.tools.file_write).toBe('auto');
  });

  it('env updates can remove a tool with null', async () => {
    await collective.update('assistant', { tools: { communicate: null } }, { environment: 'dev' });
    expect(collective.get('assistant')?.tools.communicate).toBeUndefined();
    expect(collective.get('assistant')?.tools.file_write).toBe('requires_approval');
  });

  it('refuses a base update for an env-only participant', async () => {
    await storage.writeJson('collective/participants/dev-only.dev.json', {
      id: 'dev-only',
      name: 'Dev Only',
      type: 'agent',
      status: 'active',
      tools: {},
      systemPrompt: 'dev only',
      model: { model: 'gpt-4o' },
      maxIterations: 5,
    });
    collective = await Collective.load(storage, { environment: 'dev' });
    await expect(collective.update('dev-only', { name: 'x' })).rejects.toThrow(/no base file/);
  });

  it('addEnv conflicts when the id exists in base or any patch', async () => {
    await expect(collective.addEnv({ ...baseAgent, id: 'assistant' }, 'dev')).rejects.toThrow(
      /already exists/,
    );
    await expect(
      collective.addEnv({ ...baseAgent, id: 'new-agent' }, 'dev'),
    ).resolves.toBeUndefined();
    await expect(collective.addEnv({ ...baseAgent, id: 'new-agent' }, 'prod')).rejects.toThrow(
      /already exists/,
    );
  });

  it('env retire writes a status patch and does not change the base', async () => {
    await collective.retire('assistant', { environment: 'dev' });
    const base = await storage.readJson<AgentConfig>('collective/participants/assistant.json');
    const patch = await storage.readJson<Record<string, unknown>>(
      'collective/participants/assistant.dev.json',
    );
    expect(base?.status).toBe('active');
    expect(patch?.status).toBe('retired');
    expect(collective.get('assistant')?.status).toBe('retired');
  });

  it('env middleware writes middleware and an incremented revision', async () => {
    const updated = await collective.replaceMiddleware(
      'assistant',
      [{ id: 'm1', type: 'test', config: {} }],
      { environment: 'dev' },
    );
    expect(updated.middlewareRevision).toBe(1);
    const patch = await storage.readJson<Record<string, unknown>>(
      'collective/participants/assistant.dev.json',
    );
    expect(patch?.middleware).toEqual([{ id: 'm1', type: 'test', config: {} }]);
    expect(patch?.middlewareRevision).toBe(1);
  });
});

it('rejects invalid candidates before publishing or writing any target', async () => {
  const storage = await seed();
  const collective = await Collective.load(storage, { environment: 'dev' });
  for (const environment of [null, 'dev', 'prod']) {
    const key = `collective/participants/assistant${environment ? '.' + environment : ''}.json`;
    const before = await storage.read(key);
    await expect(collective.update('assistant', { name: '' }, { environment })).rejects.toThrow();
    expect(await storage.read(key)).toBe(before);
    expect(collective.get('assistant')?.name).toBe('Assistant');
    await Collective.load(storage, { environment });
  }
  await expect(
    collective.replaceMiddleware('missing', [], { environment: 'prod' }),
  ).rejects.toThrow();
  await expect(
    collective.update('missing', { name: 'ghost' }, { environment: 'prod' }),
  ).rejects.toThrow();
});
it.each([null, [], 1, { id: 'wrong' }, { tools: [] }])(
  'rejects malformed patch %j with path',
  async (patch) => {
    const storage = await seed();
    await storage.writeJson('collective/participants/assistant.dev.json', patch);
    await expect(Collective.load(storage, { environment: 'dev' })).rejects.toThrow(
      /assistant\.dev\.json/,
    );
  },
);
it('checks operator counts in the write target even across concurrent demotions', async () => {
  const collective = await Collective.load(await seed(), { environment: 'dev' });
  await collective.addEnv({ ...baseUser, id: 'second' }, 'dev');
  await expect(collective.update('operator', { operator: false })).rejects.toThrow(/last operator/);
  const results = await Promise.allSettled(
    ['operator', 'second'].map((id) =>
      collective.update(id, { operator: false }, { environment: 'dev' }),
    ),
  );
  expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
});

describe('Collective active-view mutations', () => {
  it('conflicts on creation with an id that exists only as an inactive patch', async () => {
    const storage = await seed();
    await storage.writeJson('collective/participants/ghost.prod.json', {
      id: 'ghost',
      name: 'Ghost',
      type: 'user',
      tools: {},
    });
    const collective = await Collective.load(storage, { environment: 'dev' });
    await expect(
      collective.add({ id: 'ghost', name: 'New', type: 'user', tools: {} }),
    ).rejects.toThrow(/already exists/);
  });

  it('uses the target environment revision for cross-environment middleware', async () => {
    const storage = await seed();
    await storage.writeJson('collective/participants/assistant.json', {
      ...baseAgent,
      middlewareRevision: 2,
    });
    await storage.writeJson('collective/participants/assistant.dev.json', {
      middlewareRevision: 5,
    });
    const collective = await Collective.load(storage, { environment: 'dev' });
    const updated = await collective.replaceMiddleware(
      'assistant',
      [{ id: 'm', type: 'test', config: {} }],
      { environment: 'prod' },
    );
    expect(updated.middlewareRevision).toBe(3);
    const patch = await storage.readJson<Record<string, unknown>>(
      'collective/participants/assistant.prod.json',
    );
    expect(patch?.middlewareRevision).toBe(3);
  });

  it('counts operators in the write target for a base demotion', async () => {
    const storage = await seed();
    await storage.writeJson('collective/participants/second.dev.json', {
      id: 'second',
      name: 'Second',
      type: 'user',
      tools: {},
      operator: true,
    });
    const collective = await Collective.load(storage, { environment: 'dev' });
    await expect(collective.update('operator', { operator: false })).rejects.toThrow(
      /last operator/,
    );
  });

  it('emits lifecycle events only on an active-view transition', async () => {
    const storage = await seed();
    await storage.writeJson('collective/participants/assistant.dev.json', { status: 'active' });
    const collective = await Collective.load(storage, { environment: 'dev' });
    const seen: string[] = [];
    collective.eventBus = {
      emit: (event: string) => seen.push(event),
    } as never;
    await collective.retire('assistant');
    expect(seen).toEqual([]);
    await collective.retire('assistant', { environment: 'dev' });
    expect(seen).toEqual(['participant:retired']);
  });

  it('rejects an id that does not match its filename', async () => {
    const storage = new MemoryStorage();
    await storage.writeJson('collective/participants/assistant.json', {
      ...baseAgent,
      id: 'other',
    });
    await expect(Collective.load(storage)).rejects.toThrow(/assistant\.json/);
    const patched = new MemoryStorage();
    await patched.writeJson('collective/participants/assistant.json', baseAgent);
    await patched.writeJson('collective/participants/assistant.dev.json', { id: 'other' });
    await expect(Collective.load(patched, { environment: 'dev' })).rejects.toThrow(
      /assistant\.dev\.json/,
    );
  });
});
