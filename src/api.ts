import { lookupInProvider, lookupModel, listCatalogModels, toCatalog } from "./catalog.js";
import { costFor, promptTokens, toBuckets } from "./cost.js";
import { gatewayRoute, reportedCost } from "./reported.js";
import type {
  Catalog,
  CatalogLike,
  CatalogOptions,
  ContextData,
  CostBreakdown,
  ModelInfo,
  TokenCosts,
  UsageData,
  UsageInput,
} from "./types.js";

export interface NormalizedUsage {
  /** Prompt tokens including cache reads and writes. */
  input: number;
  /** Output tokens including reasoning. */
  output: number;
  total: number;
}

export interface TokenBreakdown {
  /** Uncached input tokens. */
  input: number;
  /** Output tokens excluding reasoning. */
  output: number;
  total: number;
  cacheReads: number;
  /** All cache writes, including the long-lived ones below. */
  cacheWrites: number;
  /** Part of `cacheWrites` written to the 1h cache (Anthropic, Bedrock). Only set when non-zero. */
  cacheWrites1h?: number;
  /** Part of `cacheWrites` written to OpenAI's 12h cache. Only set when non-zero. */
  cacheWrites12h?: number;
  reasoningTokens: number;
}

type ModelArgs = { modelId: string } & CatalogOptions;
type UsageArgs = ModelArgs & {
  usage: UsageInput;
  /**
   * AI SDK `providerMetadata` from the same call or step. AI Gateway and OpenRouter cost
   * figures from it go in `reported`, and AI Gateway routing picks the served provider's price.
   */
  providerMetadata?: unknown;
};
type ContextArgs = UsageArgs & { reserveOutput?: number };

export interface Tariff {
  /** Look up a model. Returns undefined for unknown ids. */
  getModel(modelId: string, opts?: CatalogOptions): ModelInfo | undefined;
  /** List models, optionally for one provider. */
  listModels(filter?: { provider?: string } & CatalogOptions): ModelInfo[];
  /**
   * Cost in USD for a usage object. `{}` when the model or its pricing is unknown, apart from
   * `reported`, which is set whenever the usage or provider metadata carries a gateway's own cost.
   */
  estimateCost(args: UsageArgs): CostBreakdown;
  estimateCost(modelId: string, usage: UsageInput, catalog?: CatalogLike): CostBreakdown;
  /** tokenlens-compatible: context limits for a model. */
  getContext(args: ModelArgs): ContextData;
  getContext(modelId: string, catalog?: CatalogLike): ContextData;
  /** tokenlens-compatible: `{ context, costUSD }` for a model and usage. */
  getUsage(args: UsageArgs & { reserveOutput?: number }): UsageData;
  getUsage(modelId: string, usage: UsageInput, catalog?: CatalogLike): UsageData;
  /** tokenlens-compatible: cost with both naming styles. */
  getTokenCosts(args: UsageArgs): TokenCosts;
  getTokenCosts(modelId: string, usage: UsageInput, catalog?: CatalogLike): TokenCosts;
  /** tokenlens-compatible raw caps. */
  getContextWindow(
    modelId: string,
    opts?: CatalogOptions,
  ): { inputMax?: number; outputMax?: number; combinedMax?: number; totalMax?: number };
  /** Remaining room in the context window. */
  remainingContext(
    args: ContextArgs & { strategy?: "combined" | "provider-default" | "input-only" },
  ): { remainingInput?: number; remainingCombined?: number; percentUsed: number; model?: ModelInfo };
  /** True when `tokens` (plus reserveOutput) fit the model's window. False for unknown models. */
  fitsContext(args: ModelArgs & { tokens: number; reserveOutput?: number }): boolean;
  /** 1 - percentUsed. */
  percentRemaining(args: ContextArgs): number;
  /** True when usage has reached `threshold` (default 0.85) of the window. */
  shouldCompact(args: ContextArgs & { threshold?: number }): boolean;
  /** Tokens to drop to get back to `targetPercent` (default 0.6) of the window. */
  tokensToCompact(args: ContextArgs & { targetPercent?: number }): number;
  /** "ok" / "warn" (>= warnAt, default 0.75) / "compact" (>= compactAt, default 0.85). */
  contextHealth(args: ContextArgs & { warnAt?: number; compactAt?: number }): {
    percentUsed: number;
    remaining?: number;
    status: "ok" | "warn" | "compact";
  };
}

/** Prompt and output totals, for context window math. */
export function normalizeUsage(usage: UsageInput): NormalizedUsage {
  const b = toBuckets(usage);
  const input = promptTokens(b);
  const output = b.output + b.reasoning;
  return { input, output, total: input + output };
}

/** Separately billed buckets, with tokenlens field names. */
export function breakdownTokens(usage: UsageInput): TokenBreakdown {
  const b = toBuckets(usage);
  return {
    input: b.input,
    output: b.output,
    total: promptTokens(b) + b.output + b.reasoning,
    cacheReads: b.cacheRead,
    cacheWrites: b.cacheWrite,
    ...(b.cacheWrite1h ? { cacheWrites1h: b.cacheWrite1h } : {}),
    ...(b.cacheWrite12h ? { cacheWrites12h: b.cacheWrite12h } : {}),
    reasoningTokens: b.reasoning,
  };
}

/** Total tokens consumed by a call. */
export function consumedTokens(usage: UsageInput): number {
  return normalizeUsage(usage).total;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

/**
 * Build the API around a catalog. The main entry point binds the bundled data;
 * `token-tariff/core` exports this so you can bring your own catalog.
 */
export function createTariff(defaultCatalog?: Catalog | (() => Catalog)): Tariff {
  let resolvedDefault: Catalog | undefined;
  const fallback = (): Catalog | undefined => {
    if (!resolvedDefault && defaultCatalog)
      resolvedDefault = typeof defaultCatalog === "function" ? defaultCatalog() : defaultCatalog;
    return resolvedDefault;
  };
  const pick = (c?: CatalogLike, o?: CatalogOptions): Catalog | undefined => {
    const given = c ?? o?.catalog ?? o?.providers;
    return given ? toCatalog(given) : fallback();
  };
  const find = (modelId: string, c?: Catalog) => (c ? lookupModel(c, modelId) : undefined);

  const getModel: Tariff["getModel"] = (modelId, opts) => find(modelId, pick(undefined, opts));

  const listModels: Tariff["listModels"] = (filter) => {
    const c = pick(undefined, filter);
    return c ? listCatalogModels(c, filter) : [];
  };

  /** Model to price: the one AI Gateway says served the call, when the catalog has it with prices. */
  const served = (modelId: string, c: Catalog | undefined, providerMetadata: unknown) => {
    const m = find(modelId, c);
    const route = providerMetadata && c ? gatewayRoute(providerMetadata) : {};
    if (!c || !route.provider || !route.model) return { m };
    const s = lookupInProvider(c, route.provider, route.model);
    return s?.pricing && s.provider !== m?.provider ? { m: s, pricedAs: s.id } : { m };
  };

  const priced = (modelId: string, usage: UsageInput, c: Catalog | undefined, providerMetadata?: unknown) => {
    const { m, pricedAs } = served(modelId, c, providerMetadata);
    const res = costFor(m, usage);
    if (pricedAs && res.totalUSD !== undefined) res.pricedAs = pricedAs;
    const reported = reportedCost(usage, providerMetadata);
    if (reported) res.reported = reported;
    return { m, res };
  };

  const estimateCost = ((a: UsageArgs | string, usage?: UsageInput, catalog?: CatalogLike) => {
    if (typeof a === "string") return priced(a, usage, pick(catalog)).res;
    return priced(a.modelId, a.usage, pick(undefined, a), a.providerMetadata).res;
  }) as Tariff["estimateCost"];

  const contextOf = (m: ModelInfo | undefined): ContextData => {
    const inputMax = m?.limits.input;
    const outputMax = m?.limits.output;
    const combinedMax = m?.limits.context;
    return {
      inputMax,
      outputMax,
      combinedMax,
      totalMax: combinedMax,
      maxInput: inputMax,
      maxOutput: outputMax,
      maxTotal: combinedMax,
    };
  };

  const getContext = ((a: ModelArgs | string, catalog?: CatalogLike) => {
    if (typeof a === "string") return contextOf(find(a, pick(catalog)));
    return contextOf(find(a.modelId, pick(undefined, a)));
  }) as Tariff["getContext"];

  const withAliases = (c: CostBreakdown): TokenCosts =>
    c.totalUSD === undefined && c.inputUSD === undefined
      ? c
      : {
          ...c,
          inputTokenUSD: c.inputUSD,
          outputTokenUSD: c.outputUSD,
          reasoningTokenUSD: c.reasoningUSD,
          cacheReadsUSD: c.cacheReadUSD,
          cacheWritesUSD: c.cacheWriteUSD,
        };

  const getTokenCosts = ((a: UsageArgs | string, usage?: UsageInput, catalog?: CatalogLike) =>
    withAliases(
      typeof a === "string" ? estimateCost(a, usage, catalog) : estimateCost(a),
    )) as Tariff["getTokenCosts"];

  const getUsage = ((a: UsageArgs | string, usage?: UsageInput, catalog?: CatalogLike) => {
    const r =
      typeof a === "string"
        ? priced(a, usage, pick(catalog))
        : priced(a.modelId, a.usage, pick(undefined, a), a.providerMetadata);
    return { context: contextOf(r.m), costUSD: withAliases(r.res) };
  }) as Tariff["getUsage"];

  const getContextWindow: Tariff["getContextWindow"] = (modelId, opts) => {
    const m = find(modelId, pick(undefined, opts));
    if (!m) return {};
    const out: { inputMax?: number; outputMax?: number; combinedMax?: number; totalMax?: number } = {};
    if (m.limits.input !== undefined) out.inputMax = m.limits.input;
    if (m.limits.output !== undefined) out.outputMax = m.limits.output;
    if (m.limits.context !== undefined) {
      out.combinedMax = m.limits.context;
      out.totalMax = m.limits.context;
    }
    return out;
  };

  const remainingContext: Tariff["remainingContext"] = (args) => {
    const model = find(args.modelId, pick(undefined, args));
    if (!model) return { percentUsed: 1 };
    const usage = normalizeUsage(args.usage);
    const reserve = Math.max(0, args.reserveOutput ?? 0);
    const strategy = args.strategy ?? "provider-default";
    const { input: inputMax, context: combinedMax } = model.limits;
    if (strategy === "input-only" || (!combinedMax && inputMax)) {
      const cap = inputMax ?? combinedMax;
      if (!cap) return { percentUsed: 0, model };
      return {
        remainingInput: Math.max(0, cap - usage.input),
        percentUsed: clamp01((usage.input + reserve) / cap),
        model,
      };
    }
    const cap = strategy === "combined" ? (combinedMax ?? inputMax) : combinedMax;
    if (!cap) return { percentUsed: 0, model };
    const used = usage.input + usage.output;
    return {
      remainingCombined: Math.max(0, cap - used - reserve),
      remainingInput: inputMax ? Math.max(0, inputMax - usage.input) : undefined,
      percentUsed: clamp01((used + reserve) / cap),
      model,
    };
  };

  const fitsContext: Tariff["fitsContext"] = (args) => {
    const m = find(args.modelId, pick(undefined, args));
    if (!m) return false;
    const cap = m.limits.context ?? m.limits.input;
    if (!cap) return true;
    return args.tokens + Math.max(0, args.reserveOutput ?? 0) <= cap;
  };

  const percentRemaining: Tariff["percentRemaining"] = (args) => 1 - remainingContext(args).percentUsed;

  const shouldCompact: Tariff["shouldCompact"] = (args) =>
    remainingContext(args).percentUsed >= clamp01(args.threshold ?? 0.85);

  const tokensToCompact: Tariff["tokensToCompact"] = (args) => {
    const m = find(args.modelId, pick(undefined, args));
    const cap = m?.limits.context ?? m?.limits.input;
    if (!cap) return 0;
    const u = normalizeUsage(args.usage);
    const reserve = Math.max(0, args.reserveOutput ?? 0);
    const budget = Math.max(0, cap * clamp01(args.targetPercent ?? 0.6) - reserve);
    return Math.max(0, u.input + u.output - budget);
  };

  const contextHealth: Tariff["contextHealth"] = (args) => {
    const warnAt = clamp01(args.warnAt ?? 0.75);
    const compactAt = clamp01(args.compactAt ?? 0.85);
    const rc = remainingContext(args);
    const status = rc.percentUsed >= compactAt ? "compact" : rc.percentUsed >= warnAt ? "warn" : "ok";
    return { percentUsed: rc.percentUsed, remaining: rc.remainingCombined ?? rc.remainingInput, status };
  };

  return {
    getModel,
    listModels,
    estimateCost,
    getContext,
    getUsage,
    getTokenCosts,
    getContextWindow,
    remainingContext,
    fitsContext,
    percentRemaining,
    shouldCompact,
    tokensToCompact,
    contextHealth,
  };
}
