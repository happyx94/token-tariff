import type { CostBreakdown, ModelInfo, PriceTier, TokenBuckets, UsageInput } from "./types.js";

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

const has = (u: Record<string, unknown>, ...keys: string[]) => keys.some((k) => k in u);

/**
 * Split a usage object into separately billed buckets.
 *
 * Explicit buckets (`input`, `output`, `cacheReads`, `cacheWrites`, `reasoningTokens`)
 * are taken as given and added up. Provider and AI SDK shapes are unpacked using
 * each one's own rules, so cached input and reasoning output are not counted twice.
 */
export function toBuckets(usage: UsageInput): TokenBuckets {
  const u = obj(usage);
  const b: TokenBuckets = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

  // AI SDK LanguageModelUsage: inputTokens includes cached tokens, outputTokens includes reasoning.
  if (has(u, "inputTokens", "outputTokens", "inputTokenDetails", "outputTokenDetails", "cachedInputTokens")) {
    const inD = obj(u.inputTokenDetails);
    const outD = obj(u.outputTokenDetails);
    const totalIn = num(u.inputTokens) ?? 0;
    b.cacheRead = num(inD.cacheReadTokens) ?? num(u.cachedInputTokens) ?? 0;
    b.cacheWrite = num(inD.cacheWriteTokens) ?? 0;
    const noCache = num(inD.noCacheTokens);
    if (noCache !== undefined) b.input = noCache;
    // AI SDK v5 reported Anthropic's input_tokens as-is (cache excluded). A cache
    // count larger than the input total can only mean that, so treat it as additive.
    else if (u.inputTokenDetails === undefined && b.cacheRead > totalIn) b.input = totalIn;
    else b.input = Math.max(0, totalIn - b.cacheRead - b.cacheWrite);
    const totalOut = num(u.outputTokens) ?? 0;
    b.reasoning = num(outD.reasoningTokens) ?? num(u.reasoningTokens) ?? 0;
    b.output = num(outD.textTokens) ?? Math.max(0, totalOut - b.reasoning);
    return b;
  }

  // OpenAI chat completions (also DeepSeek and most OpenAI-compatible APIs).
  if (has(u, "prompt_tokens", "completion_tokens")) {
    const pd = obj(u.prompt_tokens_details);
    const cd = obj(u.completion_tokens_details);
    const prompt = num(u.prompt_tokens) ?? 0;
    b.cacheRead = num(pd.cached_tokens) ?? num(u.prompt_cache_hit_tokens) ?? 0;
    b.input = Math.max(0, prompt - b.cacheRead);
    b.reasoning = num(cd.reasoning_tokens) ?? 0;
    b.output = Math.max(0, (num(u.completion_tokens) ?? 0) - b.reasoning);
    return b;
  }

  // OpenAI responses API: input_tokens includes cached, output_tokens includes reasoning.
  if (has(u, "input_tokens_details", "output_tokens_details")) {
    const inD = obj(u.input_tokens_details);
    const outD = obj(u.output_tokens_details);
    b.cacheRead = num(inD.cached_tokens) ?? 0;
    b.input = Math.max(0, (num(u.input_tokens) ?? 0) - b.cacheRead);
    b.reasoning = num(outD.reasoning_tokens) ?? 0;
    b.output = Math.max(0, (num(u.output_tokens) ?? 0) - b.reasoning);
    return b;
  }

  // Anthropic messages: input_tokens excludes cache reads and writes.
  if (has(u, "input_tokens", "output_tokens")) {
    b.input = num(u.input_tokens) ?? 0;
    b.output = num(u.output_tokens) ?? 0;
    b.cacheRead = num(u.cache_read_input_tokens) ?? 0;
    b.cacheWrite = num(u.cache_creation_input_tokens) ?? 0;
    return b;
  }

  // Gemini: promptTokenCount includes cached content; thoughts are reported apart from candidates.
  if (has(u, "promptTokenCount", "candidatesTokenCount")) {
    b.cacheRead = num(u.cachedContentTokenCount) ?? 0;
    b.input = Math.max(0, (num(u.promptTokenCount) ?? 0) - b.cacheRead);
    b.output = num(u.candidatesTokenCount) ?? 0;
    b.reasoning = num(u.thoughtsTokenCount) ?? 0;
    return b;
  }

  // Explicit buckets (tokenlens style).
  b.input = num(u.input) ?? 0;
  b.output = num(u.output) ?? 0;
  b.cacheRead = num(u.cacheReads) ?? num(u.cacheRead) ?? 0;
  b.cacheWrite = num(u.cacheWrites) ?? num(u.cacheWrite) ?? 0;
  b.reasoning = num(u.reasoningTokens) ?? num(u.reasoning) ?? 0;
  return b;
}

/** Tokens that occupy the context window. */
export function promptTokens(b: TokenBuckets): number {
  return b.input + b.cacheRead + b.cacheWrite;
}

function activeTier(tiers: PriceTier[] | undefined, prompt: number): PriceTier | undefined {
  let hit: PriceTier | undefined;
  for (const t of tiers ?? []) if (prompt > t.above) hit = t;
  return hit;
}

const PER_TOKEN = 1 / 1_000_000;

/**
 * Cost in USD for a model and usage. Returns `{}` when the model has no pricing.
 *
 * Fallbacks: reasoning tokens use the output price unless a reasoning price is
 * listed; cache reads and writes use the input price when no cache price is listed.
 * Long-context tiers apply to the whole request once prompt tokens pass the threshold.
 */
export function costFor(model: ModelInfo | undefined, usage: UsageInput): CostBreakdown {
  const p = model?.pricing;
  if (!p) return {};
  const b = toBuckets(usage);
  const t = activeTier(p.tiers, promptTokens(b));
  const input = t?.input ?? p.input;
  const output = t?.output ?? p.output;
  const reasoning = t?.reasoning ?? p.reasoning ?? output;
  const cacheRead = t?.cacheRead ?? p.cacheRead ?? input;
  const cacheWrite = t?.cacheWrite ?? p.cacheWrite ?? input;

  const part = (tokens: number, rate: number | undefined) =>
    rate === undefined ? undefined : tokens * rate * PER_TOKEN;

  const res: CostBreakdown = {
    inputUSD: part(b.input, input),
    outputUSD: part(b.output, output),
    reasoningUSD: part(b.reasoning, reasoning),
    cacheReadUSD: part(b.cacheRead, cacheRead),
    cacheWriteUSD: part(b.cacheWrite, cacheWrite),
  };
  const parts = [res.inputUSD, res.outputUSD, res.reasoningUSD, res.cacheReadUSD, res.cacheWriteUSD].filter(
    (v): v is number => v !== undefined,
  );
  res.totalUSD = parts.length ? parts.reduce((a, c) => a + c, 0) : undefined;
  return res;
}
