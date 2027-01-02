import { hasProvider, lookupInProvider, lookupModel, listCatalogModels, requestedProvider, toCatalog } from "./catalog.js";
import { costFor, promptTokens, toBuckets } from "./cost.js";
import { isBedrockProvider, usageWithMetadata } from "./metadata.js";
import { gatewayRoute, reportedCost } from "./reported.js";
import { stepMetadata, stepModelIds, stepNumber, stepsOf, sumSteps } from "./steps.js";
import type {
  Catalog,
  CatalogLike,
  CatalogOptions,
  ContextData,
  CostBreakdown,
  ModelInfo,
  ModeOptions,
  StepCost,
  StepLike,
  StepsCost,
  StepsCostOptions,
  StepsInput,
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
  /** Part of `input` that was audio. Only set when non-zero. */
  inputAudio?: number;
  /** Part of `output` that was audio. Only set when non-zero. */
  outputAudio?: number;
}

type ModelArgs = { modelId: string } & CatalogOptions;
type UsageArgs = ModelArgs &
  ModeOptions & {
  usage: UsageInput;
  /**
   * AI SDK `providerMetadata` from the same call or step. AI Gateway and OpenRouter cost
   * figures from it go in `reported`, and AI Gateway routing picks the served provider's price.
   */
  providerMetadata?: unknown;
  /**
   * Provider that served the call, when `modelId` doesn't say (say "amazon-bedrock" with a plain
   * "claude-sonnet-4-5"). The model is looked up in that provider first, and the usage is read with
   * its rules. A model id that resolves to a Bedrock model already counts as Bedrock.
   */
  provider?: string;
};
type ContextArgs = UsageArgs & { reserveOutput?: number };

/** Prices steps as they finish. Use one tracker per call, or `reset()` between calls. */
export interface StepCostTracker {
  /** Pass as `onStepFinish` (AI SDK 4 to 7) or `onStepEnd` (AI SDK 7). */
  onStepFinish: (step: StepLike) => void;
  /** Price one step and keep it. Returns that step's cost. */
  add(step: StepLike): StepCost;
  /** Steps priced so far. */
  readonly steps: readonly StepCost[];
  /** Totals over the steps priced so far, same shape as `estimateStepsCost`. */
  total(): StepsCost;
  /** Forget the steps priced so far. */
  reset(): void;
}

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
  /**
   * Cost of a multi-step AI SDK call (tool loops, agents), priced step by step with each step's
   * own model, usage and provider metadata. Takes a `generateText` result, `await result.steps` from
   * `streamText`, an `onFinish` event, a `steps` array, or a single step. `usage` / `totalUsage` are not
   * read when `steps` is there, so nothing is counted twice on any AI SDK version.
   */
  estimateStepsCost(input: StepsInput, opts?: StepsCostOptions): StepsCost;
  /** Running cost for `onStepFinish`. */
  createStepCostTracker(opts?: StepsCostOptions): StepCostTracker;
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
    ...(b.inputAudio ? { inputAudio: b.inputAudio } : {}),
    ...(b.outputAudio ? { outputAudio: b.outputAudio } : {}),
  };
}

/** Total tokens consumed by a call. */
export function consumedTokens(usage: UsageInput): number {
  return normalizeUsage(usage).total;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

/**
 * The service tier the AI SDK put in provider metadata (`providerMetadata.openai.serviceTier`,
 * also under `azure` and other OpenAI-compatible keys), when there is exactly one.
 */
function metadataServiceTier(providerMetadata: unknown): string | undefined {
  if (!providerMetadata || typeof providerMetadata !== "object") return undefined;
  let found: string | undefined;
  for (const v of Object.values(providerMetadata as Record<string, unknown>)) {
    const t = v && typeof v === "object" ? (v as Record<string, unknown>).serviceTier : undefined;
    if (typeof t !== "string") continue;
    if (found !== undefined && found !== t) return undefined;
    found = t;
  }
  return found;
}

/** Explicit options win; else the tier from provider metadata (not read for batch calls). */
function modeOptions(opts: ModeOptions | undefined, providerMetadata: unknown): ModeOptions | undefined {
  if (opts?.mode !== undefined || opts?.serviceTier !== undefined || opts?.batch === true) return opts;
  const serviceTier = metadataServiceTier(providerMetadata);
  return serviceTier !== undefined ? { ...opts, serviceTier } : opts;
}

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

  /**
   * Model to price: the one AI Gateway says served the call, when the catalog has it with prices.
   * `routed` is the provider the gateway route names, as a catalog key when it is one we know.
   */
  const served = (modelId: string, c: Catalog | undefined, providerMetadata: unknown, provider?: string) => {
    const m = findIn(modelId, c, provider);
    const route = providerMetadata && c ? gatewayRoute(providerMetadata) : {};
    if (!c || !route.provider) return { m };
    const s = route.model ? lookupInProvider(c, route.provider, route.model) : undefined;
    const routed = s?.provider ?? providerKey(c, route.provider);
    return s?.pricing && s.provider !== m?.provider ? { m: s, pricedAs: s.id, routed } : { m, routed };
  };

  /** A model id looked up in `provider` first, then anywhere. */
  const findIn = (modelId: string, c: Catalog | undefined, provider?: string) =>
    (c && provider && hasProvider(c, provider) ? lookupInProvider(c, provider, modelId) : undefined) ?? find(modelId, c);

  /** A provider name as a catalog key. A name we don't know is kept as given, so it never matches a catalog provider. */
  const providerKey = (c: Catalog, provider: string): string | undefined =>
    requestedProvider(c, provider) ?? (provider.trim().toLowerCase() || undefined);

  /**
   * The provider a call says it ran on: the `provider` given, else the first model id with a provider prefix
   * ("bedrock/...", "azure:..."). A bare Vertex snapshot id ("claude-sonnet-4-6@20260101") counts as Vertex.
   */
  const askedProvider = (ids: Array<string | undefined>, c: Catalog, provider?: string): string | undefined => {
    if (provider) return providerKey(c, provider);
    for (const id of ids) {
      const p = id ? requestedProvider(c, id, true) : undefined;
      if (p) return p;
    }
    return ids.some((id) => id && /@(\d{8}|default)$/i.test(id.trim())) ? "google-vertex" : undefined;
  };

  /** Same provider for batch purposes. Claude on Vertex is its own models.dev provider (as in token-tariff-swift). */
  const sameProvider = (asked: string, priced: string) =>
    asked === priced || (asked === "google-vertex" && priced === "google-vertex-anthropic");

  const priced = (
    modelId: string,
    usage: UsageInput,
    c: Catalog | undefined,
    providerMetadata?: unknown,
    provider?: string,
    lookupIn: string | undefined = provider,
    modeOpts?: ModeOptions,
    askedIds: Array<string | undefined> = [modelId],
  ) => {
    const { m, pricedAs, routed } = served(modelId, c, providerMetadata, lookupIn);
    // Usage rules follow the provider that served the call: the one given (if known), else the priced model's.
    const known = provider && ((c && hasProvider(c, provider)) || isBedrockProvider(provider));
    const servedBy = known ? provider : m?.provider;
    let res = costFor(
      m,
      providerMetadata || servedBy ? usageWithMetadata(usage, providerMetadata, { provider: servedBy }) : usage,
      modeOptions(modeOpts, providerMetadata),
    );
    if (pricedAs && (res.totalUSD !== undefined || res.mode !== undefined || res.batch)) res.pricedAs = pricedAs;
    // A batch call that ran on one provider ("bedrock/claude-...", provider "azure", an AI Gateway route to
    // Vertex) but was priced from another (the first-party entry) has no batch price: those set their own.
    // An AI Gateway route decides when there is one.
    if (res.batch && m && c) {
      const asked = routed ?? askedProvider(askedIds, c, provider);
      if (asked && !sameProvider(asked, m.provider)) {
        res = res.mode !== undefined ? { mode: res.mode, batch: true } : { batch: true };
      }
    }
    const reported = reportedCost(usage, providerMetadata);
    if (reported) res.reported = reported;
    return { m, res };
  };

  const estimateCost = ((a: UsageArgs | string, usage?: UsageInput, catalog?: CatalogLike) => {
    if (typeof a === "string") return priced(a, usage, pick(catalog)).res;
    return priced(a.modelId, a.usage, pick(undefined, a), a.providerMetadata, a.provider, a.provider, a).res;
  }) as Tariff["estimateCost"];

  /** The provider a step names itself (AI SDK 6 and later). AI Gateway names the upstream one in the id instead. */
  const ownProvider = (step: StepLike): string | undefined => {
    const p = stepModelIds(step).provider;
    return p && !/^gateway(\.|$)/i.test(p) ? p : undefined;
  };

  /** Model to price a step with: the first that has prices, else the first that was found. */
  const stepModel = (step: StepLike, c: Catalog | undefined, fallback?: string, hint?: string) => {
    if (!c) return undefined;
    const ids = stepModelIds(step);
    const { responseModelId: rm, requestModelId: mm } = ids;
    const provider = ownProvider(step);
    const tries: Array<() => ModelInfo | undefined> = [];
    // AI SDK 4 and 5: the `provider` option says where the step ran, so look there first.
    if (!provider && hint && hasProvider(c, hint)) {
      if (rm) tries.push(() => lookupInProvider(c, hint, rm));
      if (mm) tries.push(() => lookupInProvider(c, hint, mm));
    }
    if (provider && hasProvider(c, provider)) {
      // AI SDK 6 and later: stay inside the step's provider, even for ids like "openai/gpt-oss-120b".
      if (rm) tries.push(() => lookupInProvider(c, provider, rm));
      if (mm) tries.push(() => lookupInProvider(c, provider, mm));
    } else if (mm) {
      tries.push(() => find(mm, c));
    } else if (rm) {
      // AI SDK 4 and 5 steps only carry the response id. A fallback model sets the provider.
      const fb = fallback ? find(fallback, c) : undefined;
      if (fb) tries.push(() => lookupInProvider(c, fb.provider, rm));
      else tries.push(() => find(rm, c));
    }
    if (fallback) tries.push(() => findIn(fallback, c, provider ? undefined : hint));
    let first: ModelInfo | undefined;
    for (const t of tries) {
      const m = t();
      if (m?.pricing) return m;
      first ??= m;
    }
    return first;
  };

  /** A step with missing or non-finite token counts (AI SDK 4 streams can report NaN) is left unpriced. */
  const badUsage = (usage: unknown): boolean => {
    if (!usage || typeof usage !== "object") return true;
    return Object.values(usage as Record<string, unknown>).some((v) => typeof v === "number" && !Number.isFinite(v));
  };

  const priceStep = (step: StepLike, index: number, c: Catalog | undefined, opts?: StepsCostOptions): StepCost => {
    const m = stepModel(step, c, opts?.modelId, opts?.provider);
    const usage = (step as { usage?: UsageInput } | null)?.usage;
    // With no model found, gateway routing can still name one the catalog has. The model is already
    // resolved, so the provider only sets the usage rules here (else the priced model's provider does).
    const servedBy = ownProvider(step) ?? opts?.provider;
    const ids = stepModelIds(step);
    const { m: used, res } = priced(m?.id ?? "", usage, c, stepMetadata(step), servedBy, "", opts, [
      ids.requestModelId,
      ids.responseModelId,
      opts?.modelId,
    ]);
    const model = m?.id ?? used?.id;
    const out: StepCost = { step: stepNumber(step, index), ...(model ? { model } : {}), ...res };
    if (badUsage(usage)) {
      const reported = out.reported;
      for (const k of Object.keys(out) as Array<keyof StepCost>) if (k.endsWith("USD") || k === "pricedAs") delete out[k];
      if (reported) out.reported = reported;
    }
    return out;
  };

  const estimateStepsCost: Tariff["estimateStepsCost"] = (input, opts) => {
    const c = pick(undefined, opts);
    return sumSteps(stepsOf(input).map((s, i) => priceStep(s, i, c, opts)));
  };

  const createStepCostTracker: Tariff["createStepCostTracker"] = (opts) => {
    let steps: StepCost[] = [];
    let c: Catalog | undefined;
    let resolved = false;
    const add = (step: StepLike) => {
      if (!resolved) {
        c = pick(undefined, opts);
        resolved = true;
      }
      const cost = priceStep(step, steps.length, c, opts);
      steps.push(cost);
      return cost;
    };
    return {
      add,
      onStepFinish: (step) => {
        add(step);
      },
      get steps() {
        return steps.slice();
      },
      total: () => sumSteps(steps.slice()),
      reset: () => {
        steps = [];
      },
    };
  };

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
        : priced(a.modelId, a.usage, pick(undefined, a), a.providerMetadata, a.provider, a.provider, a);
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
    estimateStepsCost,
    createStepCostTracker,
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
