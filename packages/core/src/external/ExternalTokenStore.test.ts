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
});
