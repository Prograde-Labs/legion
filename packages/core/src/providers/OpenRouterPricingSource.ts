import type { ModelPricing, PricingSource } from './PricingSource.js';
import { createFallbackPricing, normalizeModelId, PricingCache } from './pricing-cache.js';

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const CACHE_FILENAME = 'openrouter-models.json';
const FALLBACK_PRICING = createFallbackPricing();

interface OpenRouterPricing {
  prompt?: string;
  completion?: string;
  input_cache_read?: string;
  input_cache_write?: string;
}

interface OpenRouterModel {
  id: string;
  pricing?: OpenRouterPricing;
}

interface OpenRouterResponse {
  data?: OpenRouterModel[];
}

function toNum(s: string | undefined): number {
  if (s === undefined) return 0;
  const n = Number(s);
  return isNaN(n) ? 0 : n;
}

function mapPricing(p: OpenRouterPricing | undefined): ModelPricing | undefined {
  if (!p || (p.prompt === undefined && p.completion === undefined)) return undefined;
  return {
    input: toNum(p.prompt),
    output: toNum(p.completion),
    cache: {
      read: toNum(p.input_cache_read),
      write: toNum(p.input_cache_write),
    },
  };
}

export class OpenRouterPricingSource implements PricingSource {
  private readonly cache: PricingCache<OpenRouterResponse>;

  constructor(cacheDir: string) {
    this.cache = new PricingCache(cacheDir, CACHE_FILENAME, OPENROUTER_MODELS_URL);
  }

  async resolve(_providerId: string, modelId: string): Promise<ModelPricing | undefined> {
    const normalized = normalizeModelId(modelId);
    const data = await this.cache.get();
    if (data?.data) {
      const model = data.data.find((m) => m.id.toLowerCase() === normalized);
      if (model) {
        const pricing = mapPricing(model.pricing);
        if (pricing) return pricing;
      }
    }
    return FALLBACK_PRICING[normalized];
  }

  async refresh(): Promise<void> {
    await this.cache.refresh();
  }
}
