import type { ModelPricing, PricingSource } from './PricingSource.js';
import { createFallbackPricing, normalizeModelId, PricingCache } from './pricing-cache.js';

const MODELS_DEV_URL = 'https://models.dev/api.json';
const CACHE_FILENAME = 'models-dev.json';
const FALLBACK_PRICING = createFallbackPricing();

interface ModelsDevCost {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

interface ModelsDevModel {
  id?: string;
  cost?: ModelsDevCost;
}

interface ModelsDevProvider {
  id?: string;
  models?: Record<string, ModelsDevModel>;
}

type ModelsDevResponse = Record<string, ModelsDevProvider>;

function normalizeKey(s: string): string {
  return s.toLowerCase().replace(/[\s\-_.]/g, '');
}

function mapCost(c: ModelsDevCost | undefined): ModelPricing | undefined {
  if (!c || (c.input === undefined && c.output === undefined)) return undefined;
  return {
    input: c.input ?? 0,
    output: c.output ?? 0,
    cache: {
      read: c.cache_read ?? 0,
      write: c.cache_write ?? 0,
    },
  };
}

export class ModelsDevPricingSource implements PricingSource {
  private readonly cache: PricingCache<ModelsDevResponse>;

  constructor(cacheDir: string) {
    this.cache = new PricingCache(cacheDir, CACHE_FILENAME, MODELS_DEV_URL);
  }

  async resolve(providerId: string, modelId: string): Promise<ModelPricing | undefined> {
    const normalizedModel = normalizeModelId(modelId);
    const data = await this.cache.get();
    if (data) {
      const normalizedProvider = normalizeKey(providerId);
      const providers = Object.entries(data);

      const providerMatch = providers.find(([key]) => normalizeKey(key) === normalizedProvider);
      if (providerMatch) {
        const pricing = this.findInProvider(providerMatch[1], normalizedModel);
        if (pricing) return pricing;
      }

      for (const [, provider] of providers) {
        const pricing = this.findInProvider(provider, normalizedModel);
        if (pricing) return pricing;
      }
    }
    return FALLBACK_PRICING[normalizedModel];
  }

  async refresh(): Promise<void> {
    await this.cache.refresh();
  }

  private findInProvider(
    provider: ModelsDevProvider,
    normalizedModel: string,
  ): ModelPricing | undefined {
    const models = provider.models;
    if (!models) return undefined;
    for (const [key, model] of Object.entries(models)) {
      if (
        normalizeModelId(key) === normalizedModel ||
        normalizeModelId(model.id ?? '') === normalizedModel
      ) {
        return mapCost(model.cost);
      }
    }
    return undefined;
  }
}
