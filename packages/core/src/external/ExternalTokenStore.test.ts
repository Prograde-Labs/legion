import { MemoryStorage } from '../storage/MemoryStorage.js';
import { ExternalTokenStore } from './ExternalTokenStore.js';

class MemorySecrets {
  values = new Map<string, Map<string, string>>();
  async getSecret(p: string, k: string) {
    return this.values.get(p)?.get(k) ?? null;
  }
  async setSecret(p: string, k: string, s: string) {
    const map = this.values.get(p) ?? new Map<string, string>();
    map.set(k, s);
    this.values.set(p, map);
  }
  async removeSecret(p: string, k: string) {
    this.values.get(p)?.delete(k);
  }
  async listKeys(p: string) {
    return [...(this.values.get(p)?.keys() ?? [])];
  }
}

describe('ExternalTokenStore', () => {
  it('issues, authenticates, rotates, and revokes tokens without plaintext in records', async () => {
    const storage = new MemoryStorage();
    const secrets = new MemorySecrets();
    const store = new ExternalTokenStore(storage, secrets);
    const first = await store.issue('claude-1');
    expect(first.token).toMatch(/^legion_ext\./);
    expect(await store.authenticate(first.token)).toEqual({
      participantId: 'claude-1',
      tokenId: first.tokenId,
    });
    const raw = await storage.read('external-agents/tokens.json');
    expect(raw).not.toContain(first.token);
    expect(raw).toContain('"hash"');

    const rotated = await store.issue('claude-1');
    expect(await store.authenticate(first.token)).toBeNull();
    expect(await store.authenticate(rotated.token)).toEqual({
      participantId: 'claude-1',
      tokenId: rotated.tokenId,
    });
    expect(await store.revoke('claude-1')).toBe(true);
    expect(await store.authenticate(rotated.token)).toBeNull();
    expect(await store.getToken('claude-1')).toBeNull();
  });

  it('fails issuance when the secret store is unavailable', async () => {
    const store = new ExternalTokenStore(new MemoryStorage());
    await expect(store.issue('claude-1')).rejects.toThrow(/LEGION_SECRETS_KEY/);
  });

  it('keeps the new record and secret when old-secret cleanup fails during rotation', async () => {
    const storage = new MemoryStorage();
    const secrets = new MemorySecrets();
    const store = new ExternalTokenStore(storage, secrets);
    const first = await store.issue('claude-1');
    const remove = secrets.removeSecret.bind(secrets);
    secrets.removeSecret = async (p: string, k: string) => {
      if (k === `external-agent-token:${first.tokenId}`) {
        throw new Error('old secret cleanup failed');
      }
      await remove(p, k);
    };

    await expect(store.issue('claude-1')).rejects.toThrow('old secret cleanup failed');

    const raw = (await storage.read('external-agents/tokens.json')) ?? '{}';
    const records = Object.values(JSON.parse(raw)) as Array<{
      tokenId: string;
      secretKey: string;
    }>;
    expect(records).toHaveLength(1);
    expect(records[0].tokenId).not.toBe(first.tokenId);
    expect(secrets.values.get('claude-1')?.has(records[0].secretKey)).toBe(true);
    const token = await store.getToken('claude-1');
    expect(token).not.toBeNull();
    expect(await store.authenticate(token!)).toEqual({
      participantId: 'claude-1',
      tokenId: records[0].tokenId,
    });
  });
});
