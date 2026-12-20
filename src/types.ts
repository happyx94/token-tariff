/** Prices are USD per 1M tokens. */
export interface PriceTier {
  /** Tier applies when prompt tokens (input + cache read + cache write) exceed this. */
  above: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

/** Prices are USD per 1M tokens. */
export interface Pricing {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Only set when the provider lists a separate reasoning price. */
  reasoning?: number;
  tiers?: PriceTier[];
}

export interface ModelLimits {
  /** Total context window (input + output). */
  context?: number;
  /** Max input tokens, when the provider lists one separately. */
  input?: number;
  /** Max output tokens. */
  output?: number;
}

export interface ModelInfo {
  /** Canonical id, "provider:model". */
  id: string;
  provider: string;
  model: string;
  name?: string;
  limits: ModelLimits;
  pricing?: Pricing;
  status?: string;
}

/** A catalog built by this package. Create one with `createCatalog` or `fromModelsDev`. */
export interface Catalog {
  readonly kind: "token-tariff-catalog";
  readonly providers: Readonly<Record<string, Readonly<Record<string, ModelInfo>>>>;
}

/** Minimal models.dev shapes (https://models.dev/api.json). */
export interface ModelsDevModel {
  id?: string;
  name?: string;
  status?: string;
  limit?: { context?: number; input?: number; output?: number };
  cost?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
    reasoning?: number;
    tiers?: Array<{
      input?: number;
      output?: number;
      cache_read?: number;
      cache_write?: number;
      reasoning?: number;
      tier?: { type?: string; size?: number };
    }>;
    context_over_200k?: {
      input?: number;
      output?: number;
      cache_read?: number;
      cache_write?: number;
    };
  };
  [key: string]: unknown;
}

export interface ModelsDevProvider {
  id: string;
  name?: string;
  models: Record<string, ModelsDevModel>;
  [key: string]: unknown;
}

export type ModelsDevCatalog = Record<string, ModelsDevProvider>;

/** Anything accepted where a catalog is expected. */
export type CatalogLike = Catalog | ModelsDevCatalog | ModelsDevProvider;

export interface CatalogOptions {
  /** Catalog to use instead of the bundled one. */
  catalog?: CatalogLike;
  /** Same as `catalog` (tokenlens naming). */
  providers?: CatalogLike;
}

/** Token counts split into separately billed buckets. They add up; nothing is counted twice. */
export interface TokenBuckets {
  /** Uncached input tokens. */
  input: number;
  /** Output tokens, excluding reasoning tokens. */
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Usage accepted by the cost and context helpers. Supported shapes:
 * - explicit buckets: `{ input, output, cacheReads, cacheWrites, reasoningTokens }` (tokenlens style, additive)
 * - AI SDK `LanguageModelUsage` (v5 and later)
 * - raw OpenAI (chat and responses), Anthropic and Gemini usage objects
 */
export type UsageInput = object | null | undefined;

export interface CostBreakdown {
  inputUSD?: number;
  outputUSD?: number;
  reasoningUSD?: number;
  cacheReadUSD?: number;
  cacheWriteUSD?: number;
  totalUSD?: number;
}

/** CostBreakdown plus the extra field names tokenlens' getTokenCosts returned. */
export interface TokenCosts extends CostBreakdown {
  inputTokenUSD?: number;
  outputTokenUSD?: number;
  reasoningTokenUSD?: number;
  cacheReadsUSD?: number;
  cacheWritesUSD?: number;
}

export interface ContextData {
  inputMax?: number;
  outputMax?: number;
  combinedMax?: number;
  totalMax?: number;
  maxInput?: number;
  maxOutput?: number;
  maxTotal?: number;
}

export interface UsageData {
  context: ContextData;
  costUSD: TokenCosts;
}
