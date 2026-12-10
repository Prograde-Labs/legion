import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from './Storage.js';

export interface StorageHandle {
  storage: Storage;
  close(): Promise<void>;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function runStorageContract(name: string, makeStorage: () => Promise<StorageHandle>): void {
  describe(`Storage contract: ${name}`, () => {
    let handle: StorageHandle;

    beforeEach(async () => {
      handle = await makeStorage();
    });

    afterEach(async () => {
      await handle.close();
    });

    it('reads absent keys as null and writes, reads, deletes values', async () => {
      const { storage } = handle;
      expect(await storage.read('a.txt')).toBeNull();
      await storage.write('nested/a.txt', 'hello');
      expect(await storage.read('nested/a.txt')).toBe('hello');
      expect(await storage.exists('nested/a.txt')).toBe(true);
      await storage.delete('nested/a.txt');
      expect(await storage.exists('nested/a.txt')).toBe(false);
      await storage.delete('nested/a.txt');
    });

    it('lists immediate children non-recursively', async () => {
      const { storage } = handle;
      await storage.write('d/a.json', '1');
      await storage.write('d/b.json', '2');
      await storage.write('d/sub/c.json', '3');
      expect((await storage.list('d')).sort()).toEqual(['a.json', 'b.json', 'sub']);
      expect((await storage.list('d/')).sort()).toEqual(['a.json', 'b.json', 'sub']);
    });

    it('lists root children and returns an empty list for a missing prefix', async () => {
      const { storage } = handle;
      await storage.write('a.txt', '1');
      await storage.write('d/b.txt', '2');
      expect((await storage.list('')).sort()).toEqual(['a.txt', 'd']);
      expect(await storage.list('missing')).toEqual([]);
    });

    it('lists case-sensitively', async () => {
      const { storage } = handle;
      await storage.write('d/b.txt', '1');
      await storage.write('D/a.txt', '2');
      expect((await storage.list('d')).sort()).toEqual(['b.txt']);
      expect((await storage.list('D')).sort()).toEqual(['a.txt']);
    });

    it('round-trips JSON with pretty printing', async () => {
      const { storage } = handle;
      await storage.writeJson('obj.json', { x: 1 });
      expect(await storage.read('obj.json')).toBe('{\n  "x": 1\n}');
      expect(await storage.readJson<{ x: number }>('obj.json')).toEqual({ x: 1 });
    });

    it('scopes keys under a prefix', async () => {
      const { storage } = handle;
      const scoped = storage.scope('services/svc-1');
      await scoped.write('state.json', 'x');
      expect(await storage.read('services/svc-1/state.json')).toBe('x');
    });

    it('serializes operations on the same key', async () => {
      const { storage } = handle;
      const order: string[] = [];
      const first = storage.withLock('k', async () => {
        order.push('a:start');
        await delay(10);
        order.push('a:end');
      });
      await delay(1);
      const second = storage.withLock('k', async () => {
        order.push('b:start');
        await delay(10);
        order.push('b:end');
      });
      await Promise.all([first, second]);
      expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    });

    it('shares a lock across scope aliases', async () => {
      const { storage } = handle;
      const scoped = storage.scope('shared');
      const order: string[] = [];
      const first = storage.withLock('shared/k', async () => {
        order.push('a:start');
        await delay(10);
        order.push('a:end');
      });
      await delay(1);
      const second = scoped.withLock('k', async () => {
        order.push('b:start');
        await delay(10);
        order.push('b:end');
      });
      await Promise.all([first, second]);
      expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    });

    it('releases a lock when an operation throws', async () => {
      const { storage } = handle;
      await expect(
        storage.withLock('k', async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      await storage.withLock('k', async () => undefined);
    });
  });
}
