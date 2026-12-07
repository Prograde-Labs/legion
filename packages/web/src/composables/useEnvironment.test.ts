import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from './useAuth.js';
import { useEnvironment } from './useEnvironment.js';

beforeEach(async () => {
  const mod = await import('./useAuth.js');
  mod.useAuth().logout();
  useEnvironment().environment.value = null;
  vi.restoreAllMocks();
});

describe('useEnvironment', () => {
  it('loads the environment from /api/auth/me', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ token: 'tok-1', participantId: 'p1', expiresAt: 9999999999 }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ environment: 'prod' }),
      } as Response);
    await useAuth().login('admin', 'secret');
    const { environment, load } = useEnvironment();
    await load();
    expect(environment.value).toBe('prod');
  });

  it('clears when there is no token', async () => {
    const { environment, load } = useEnvironment();
    environment.value = 'prod';
    await load();
    expect(environment.value).toBeNull();
  });

  it('clears when /api/auth/me fails', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ token: 'tok-1', participantId: 'p1', expiresAt: 9999999999 }),
      } as Response)
      .mockRejectedValueOnce(new Error('offline'));
    await useAuth().login('admin', 'secret');
    const { environment, load } = useEnvironment();
    await load();
    expect(environment.value).toBeNull();
  });
});

it('clears the label when the network rejects or the JSON body is invalid', async () => {
  globalThis.fetch = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ token: 'tok-1', participantId: 'p1', expiresAt: 9999999999 }),
    } as Response)
    .mockResolvedValueOnce({
      ok: true,
      json: async () => {
        throw new SyntaxError('bad json');
      },
    } as unknown as Response);
  await useAuth().login('admin', 'secret');
  const { environment, load } = useEnvironment();
  environment.value = 'prod';
  await load();
  expect(environment.value).toBeNull();
});

it('clears the label when fetch rejects', async () => {
  globalThis.fetch = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ token: 'tok-1', participantId: 'p1', expiresAt: 9999999999 }),
    } as Response)
    .mockRejectedValueOnce(new Error('offline'));
  await useAuth().login('admin', 'secret');
  const { environment, load } = useEnvironment();
  environment.value = 'prod';
  await expect(load()).resolves.toBeUndefined();
  expect(environment.value).toBeNull();
});
