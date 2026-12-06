import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelPricing } from './PricingSource.js';

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function createFallbackPricing(): Record<string, ModelPricing> {
  return {
    'gpt-4o': { input: 2.5, output: 10, cache: { read: 1.25, write: 2.5 } },
    'gpt-4o-mini': { input: 0.15, output: 0.6, cache: { read: 0.075, write: 0.15 } },
    'gpt-4-turbo': { input: 10, output: 30, cache: { read: 5, write: 10 } },
    o1: { input: 15, output: 60, cache: { read: 7.5, write: 15 } },
    'o1-mini': { input: 1.1, output: 4.4, cache: { read: 0.55, write: 1.1 } },
    'claude-opus-4-5': { input: 15, output: 75, cache: { read: 1.5, write: 18.75 } },
    'claude-sonnet-4-5': { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
    'claude-haiku-4-5': { input: 0.8, output: 4, cache: { read: 0.08, write: 1 } },
    'gemini-2.5-pro': { input: 1.25, output: 10, cache: { read: 0.3125, write: 0 } },
    'gemini-2.5-flash': { input: 0.075, output: 0.3, cache: { read: 0.01875, write: 0 } },
  };
}

export function normalizeModelId(modelId: string): string {
  return modelId.replace(/^(us|eu|global)\./i, '').toLowerCase();
}

interface CachedData<T> {
  fetchedAt: number;
  data: T;
}

export class PricingCache<T> {
  private cached: CachedData<T> | null = null;

  constructor(
    private readonly directory: string,
    private readonly filename: string,
    private readonly url: string,
  ) {}

  async get(): Promise<T | null> {
    if (this.cached) return this.cached.data;

    const cachePath = join(this.directory, this.filename);
    if (existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(readFileSync(cachePath, 'utf-8')) as CachedData<T>;
        if (Date.now() - parsed.fetchedAt < CACHE_TTL_MS) {
          this.cached = parsed;
          return parsed.data;
        }
      } catch {
        // Corrupt cache — fall through to refetch.
      }
    }

    return this.fetchAndCache();
  }

  async refresh(): Promise<void> {
    this.cached = null;
    await this.fetchAndCache();
  }

  private async fetchAndCache(): Promise<T | null> {
    try {
      const response = await fetch(this.url);
      if (!response.ok) return null;
      const data = (await response.json()) as T;
      this.cached = { fetchedAt: Date.now(), data };
      try {
        mkdirSync(this.directory, { recursive: true });
        writeFileSync(join(this.directory, this.filename), JSON.stringify(this.cached));
      } catch {
        // Keep using the in-memory cache if writing to disk fails.
      }
      return data;
    } catch {
      return null;
    }
  }
}
