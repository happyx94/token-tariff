/** Prices are USD per 1M tokens. */
export interface PriceTier {
  /** Tier applies when prompt tokens (input + cache read + cache write) exceed this. */
  above: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  cacheWrite12h?: number;
  reasoning?: number;
  inputAudio?: number;
  outputAudio?: number;
}

/**
 * A condition on a call, in models.dev's format. Keys in one object must all hold; `all`, `any` and
 * `not` combine conditions. token-tariff evaluates `utc_days` ("mon".."sun"), `utc_hours` ("HH:MM", UTC),
 * `date` ("YYYY-MM-DD", UTC), `holiday` (a country code, see `ModeOptions.isHoliday`) and `region`, with
 * the operators `equals`, `in`, `lt`, `lte`, `gt` and `gte`.
 */
export interface PriceCondition {
  utc_days?: { equals?: string; in?: string[] };
  utc_hours?: { equals?: string; lt?: string; lte?: string; gt?: string; gte?: string };
  date?: { equals?: string; lt?: string; lte?: string; gt?: string; gte?: string };
  holiday?: { equals?: string; in?: string[] };
  region?: { equals?: string; in?: string[] };
  all?: PriceCondition[];
  any?: PriceCondition[];
  not?: PriceCondition;
}

/** A factor for one side of a modality: a number for every price on that side, or per price. */
export type PriceFactorInput = number | { price?: number; cache?: { read?: number; write?: number } };
export type PriceFactorOutput = number | { price?: number; reasoning?: number };

/**
 * How much a matching multiplier scales the price: a number for every token price, or per modality
 * (`text`, `audio`) and per price. A price a factor doesn't name is left as is, except reasoning, which
 * follows the output factor.
 */
export type PriceFactor =
  | number
  | {
      text?: number | { input?: PriceFactorInput; output?: PriceFactorOutput };
      audio?: number | { input?: PriceFactorInput; output?: PriceFactorOutput };
    };

/**
 * A price that changes with when or where the call ran, from models.dev: DeepSeek's peak hours (2x),
 * regional endpoints (1.1x outside `global` on some providers), dated promos. See `ModeOptions.at`.
 */
export interface PriceMultiplier {
  when: PriceCondition;
  factor: PriceFactor;
}

/** Prices are USD per 1M tokens. */
export interface Pricing {
  input?: number;
  output?: number;
  cacheRead?: number;
  /** Cache writes with the default lifetime (Anthropic 5m, OpenAI 30m). */
  cacheWrite?: number;
  /** Anthropic 1h cache writes. Defaults to 2x `input`. Like `cacheWrite`, a model-level value doesn't follow tiers. */
  cacheWrite1h?: number;
  /** OpenAI 12h cache writes. Defaults to 2.5x `input` when `cacheWrite` is listed, else `input`. */
  cacheWrite12h?: number;
  /** Only set when the provider lists a separate reasoning price. */
  reasoning?: number;
  /** Uncached audio input. Only set when listed; audio input uses `input` otherwise. */
  inputAudio?: number;
  /** Audio output. Only set when listed; audio output uses `output` otherwise. */
  outputAudio?: number;
  tiers?: PriceTier[];
  /**
   * Price multipliers for the time or region of the call. They apply only when `at` or `region` is
   * passed, on top of the model's or mode's prices and any batch discount. models.dev's batch and
   * service tier multipliers aren't kept here: `batch` and the model's modes price those.
   */
  multipliers?: PriceMultiplier[];
}

export interface ModelLimits {
  /** Total context window (input + output). */
  context?: number;
  /** Max input tokens, when the provider lists one separately. */
  input?: number;
  /** Max output tokens. */
  output?: number;
}

/** A speed or service mode a model can run in (OpenAI priority and flex, Anthropic fast, ...). */
export interface ModelMode {
  /** The `service_tier` value that turns the mode on, when the provider uses one. */
  serviceTier?: string;
  /**
   * Flat prices for the mode. Unset when models.dev lists the mode with no price, in which case
   * a cost in this mode can't be worked out. Long-context tiers don't apply to modes.
   */
  pricing?: Omit<Pricing, "tiers">;
}

export interface ModelInfo {
  /** Canonical id, "provider:model". */
  id: string;
  provider: string;
  model: string;
  name?: string;
  limits: ModelLimits;
  pricing?: Pricing;
  /** Modes keyed by name, e.g. `fast`, `flex`. Only set when the model has any. */
  modes?: Record<string, ModelMode>;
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
    input_audio?: number;
    output_audio?: number;
    tiers?: Array<{
      input?: number;
      output?: number;
      cache_read?: number;
      cache_write?: number;
      reasoning?: number;
      input_audio?: number;
      output_audio?: number;
      tier?: { type?: string; size?: number };
    }>;
    context_over_200k?: {
      input?: number;
      output?: number;
      cache_read?: number;
      cache_write?: number;
    };
    /** Not in models.dev's v1 API; token-tariff's bundled data carries v2's time and region multipliers here. */
    multipliers?: unknown[];
  };
  experimental?: {
    modes?: Record<
      string,
      {
        cost?: {
          input?: number;
          output?: number;
          cache_read?: number;
          cache_write?: number;
          reasoning?: number;
          input_audio?: number;
          output_audio?: number;
        };
        provider?: { body?: Record<string, unknown>; [key: string]: unknown };
      }
    >;
    [key: string]: unknown;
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

/** Which mode a call ran in. See `ModelInfo.modes`. */
export interface ModeOptions {
  /**
   * Mode name from the catalog, e.g. "fast" (OpenAI priority, Anthropic fast) or "flex".
   * Wins over `serviceTier`. A name the model doesn't list prices at the list price.
   * Anthropic's fast mode is turned on with `speed`, not a service tier, so pass `mode: "fast"` for it.
   */
  mode?: string | null;
  /**
   * The `service_tier` the provider says served the call, e.g. OpenAI's `response.service_tier`
   * ("priority", "flex", "default"). Matched against each mode's `serviceTier`, then its name.
   * "default", "auto" and values the model has no mode for price at the list price.
   * `null` (as the SDKs type it) counts as given, so `providerMetadata` isn't read for a tier.
   */
  serviceTier?: string | null;
  /**
   * The call went through the provider's batch API (OpenAI, Anthropic, Gemini, Mistral, Groq, xAI, Scaleway,
   * Claude on Bedrock and Vertex, Gemini on Vertex, Azure OpenAI, Alibaba Model Studio, Moonshot). The README
   * lists each provider's factor and the calls that give no total. Only `true` turns it on.
   * Other providers, and a batch call that also asks for a mode or a non-standard service tier,
   * give `{ batch: true }` and no total. So does a call that ran on another provider but was found under
   * the first-party entry. The provider comes from the AI Gateway route when there is one, else `provider`
   * (or a step's own provider), else the id's prefix (`bedrock/...`). A `provider` name token-tariff
   * doesn't know counts as another provider. With `batch`, a service tier from `providerMetadata` isn't read.
   */
  batch?: boolean;
  /**
   * When the call was made: a `Date`, epoch milliseconds or an ISO 8601 string (one with no offset,
   * such as "2027-01-04T02:00:00", is read as UTC). Turns on the model's
   * time-based prices, such as DeepSeek's peak hours (double the off-peak price on weekdays 01:00-04:00
   * and 06:00-10:00 UTC, except Chinese public holidays). Without it (or with an invalid time), those
   * prices are left out and the list price is used, as in earlier versions.
   */
  at?: Date | number | string | null;
  /**
   * The region the call ran in, as models.dev names it: "global", "us", "eu", "apac". Turns on
   * regional prices, such as Anthropic's 1.1x for US-only inference or the 1.1x some providers charge
   * outside their global endpoint. Without it, those prices are left out.
   */
  region?: string | null;
  /**
   * Whether `at` falls on a public holiday in `country` (an ISO 3166 code such as "CN"). token-tariff
   * has no holiday calendar, so without this a holiday counts as a normal day: a DeepSeek call at a
   * weekday peak hour on a Chinese holiday is priced at the peak rate. `at` is the exact call time:
   * check the date in the country's own time zone (Asia/Shanghai for "CN"). A hook that throws is
   * treated as not knowing, so the rule doesn't apply.
   */
  isHoliday?: (country: string, at: Date) => boolean;
}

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
  /** All cache writes, including the long-lived ones below. */
  cacheWrite: number;
  /** Part of `cacheWrite` written to the 1h cache (Anthropic, Bedrock). Only set when non-zero. */
  cacheWrite1h?: number;
  /** Part of `cacheWrite` written to OpenAI's 12h cache. Only set when non-zero. */
  cacheWrite12h?: number;
  /** Part of `input` that was audio. Only set when non-zero. */
  inputAudio?: number;
  /** Part of `output` that was audio. Only set when non-zero. */
  outputAudio?: number;
}

/**
 * Usage accepted by the cost and context helpers. Supported shapes:
 * - explicit buckets: `{ input, output, cacheReads, cacheWrites, reasoningTokens }` (tokenlens style, additive)
 * - AI SDK `LanguageModelUsage` (v5 and later)
 * - raw OpenAI (chat, responses, Realtime and token-billed transcription), OpenRouter, Anthropic, Bedrock and Gemini usage objects
 * - AI SDK 4 `{ promptTokens, completionTokens }` and OpenRouter's `providerMetadata.openrouter.usage`
 */
export type UsageInput = object | null | undefined;

/** A cost the gateway itself reported for a request. Only fields it sent are set. */
export interface ReportedCost {
  /** Where it came from: AI Gateway or OpenRouter provider metadata, or a raw usage object. */
  source: "gateway" | "openrouter" | "usage";
  /** What the gateway charged (AI Gateway `cost`, OpenRouter `cost`). */
  totalUSD?: number;
  /** AI Gateway `marketCost`, or `market_cost` in usage: the list price cost. */
  marketUSD?: number;
  /** OpenRouter `upstream_inference_cost`: what the provider charged on your own key. */
  upstreamUSD?: number;
  /** True when the request ran on your own provider key. */
  byok?: boolean;
  /** Provider that served the request, as the gateway names it (e.g. "bedrock", "Anthropic"). */
  provider?: string;
  /** The provider's own model id (AI Gateway `resolvedProviderApiModelId`). */
  providerModelId?: string;
  /** AI Gateway generation id, for `getGenerationInfo()`. */
  generationId?: string;
}

export interface CostBreakdown {
  inputUSD?: number;
  outputUSD?: number;
  reasoningUSD?: number;
  cacheReadUSD?: number;
  cacheWriteUSD?: number;
  /** Part of `inputUSD` for audio input. Only set when the usage has audio input tokens. */
  inputAudioUSD?: number;
  /** Part of `outputUSD` for audio output. Only set when the usage has audio output tokens. */
  outputAudioUSD?: number;
  /** token-tariff's own total from list prices. */
  totalUSD?: number;
  /** The gateway's own figure, when the usage or provider metadata carries one. Never mixed into `totalUSD`. */
  reported?: ReportedCost;
  /** Model the computed cost used, when AI Gateway routing metadata pointed to a different provider than the model id. */
  pricedAs?: string;
  /**
   * Mode the cost was priced in. When it is set and `totalUSD` isn't, the model lists that
   * mode with no price, so no cost is given rather than a list price that would be wrong.
   */
  mode?: string;
  /**
   * Set when the call was priced as a batch call (`batch: true`). With no `totalUSD`, token-tariff
   * has no batch price for the provider, or the mode can't run in a batch.
   */
  batch?: true;
  /**
   * Set when a price multiplier (`at` or `region`) changed the cost: the total divided by what it would
   * have been without multipliers, e.g. 2 for a DeepSeek call at peak hours.
   */
  multiplier?: number;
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

/**
 * The parts of an AI SDK step result (`result.steps[i]`, or what `onStepFinish` gets) that
 * pricing reads. Works with AI SDK 4 and later.
 */
export interface StepLike {
  usage?: UsageInput;
  providerMetadata?: unknown;
  /** AI SDK 4's older name for `providerMetadata`. */
  experimental_providerMetadata?: unknown;
  /** `response.modelId` is the model the provider says answered. */
  response?: { modelId?: string };
  /** AI SDK 6 and later: the model the step asked for. */
  model?: { provider?: string; modelId?: string };
  /** AI SDK 6 and later. */
  stepNumber?: number;
  /** Never set on a step. Keeps a `streamText` result (whose `steps` is a promise) from type-checking as one. */
  steps?: undefined;
}

/** A `generateText` result or `onFinish` event, `await result.steps` from `streamText`, a `steps` array, or one step. */
export type StepsInput = { readonly steps: readonly StepLike[] } | readonly StepLike[] | StepLike;

export interface StepsCostOptions extends CatalogOptions, ModeOptions {
  /**
   * Model to price a step with when the step itself doesn't name one the catalog knows (AI SDK 4 and 5 streams).
   * With `batch`, a provider prefix here (`bedrock/...`) counts as the provider when the step names none.
   */
  modelId?: string;
  /**
   * Provider that served the steps, for AI SDK 4 and 5 steps, which don't name one (say "amazon-bedrock").
   * Step models are looked up in it first, and its usage rules apply. AI SDK 6 and later steps name their own.
   */
  provider?: string;
}

/** One step's cost. */
export interface StepCost extends CostBreakdown {
  /** `stepNumber` from the step, or its index. */
  step: number;
  /** Catalog id of the model the step was priced with. Unset when no model was found. */
  model?: string;
}

/** Sums of the steps' reported gateway costs. A field is only set when every step reported it. */
export interface ReportedTotals {
  totalUSD?: number;
  marketUSD?: number;
  upstreamUSD?: number;
}

/** Cost of a multi-step call, priced step by step. */
export interface StepsCost {
  /** Sum of the steps' buckets (a bucket a step doesn't have counts as 0). Bucket and total fields are only set when every step was priced. */
  inputUSD?: number;
  outputUSD?: number;
  reasoningUSD?: number;
  cacheReadUSD?: number;
  cacheWriteUSD?: number;
  /** Part of `inputUSD` for audio input, summed over the steps that had any. */
  inputAudioUSD?: number;
  /** Part of `outputUSD` for audio output, summed over the steps that had any. */
  outputAudioUSD?: number;
  totalUSD?: number;
  steps: StepCost[];
  /** `step` numbers that couldn't be priced (unknown model, no prices, or a batch call token-tariff has no price for). */
  unpriced: number[];
  /** Gateway figures summed over the steps, when they sent them. */
  reported?: ReportedTotals;
}
