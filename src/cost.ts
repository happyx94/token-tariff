import type { CostBreakdown, ModelInfo, ModelMode, ModeOptions, PriceTier, Pricing, TokenBuckets, UsageInput } from "./types.js";
import { matchingFactors } from "./multipliers.js";

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

const has = (u: Record<string, unknown>, ...keys: string[]) => keys.some((k) => k in u);

/**
 * Split a usage object into separately billed buckets.
 *
 * Explicit buckets (`input`, `output`, `cacheReads`, `cacheWrites`, `reasoningTokens`)
 * are taken as given and added up. `cacheWrites1h` / `cacheWrites12h` are the part
 * of `cacheWrites` that went to the longer cache. Provider and AI SDK shapes are unpacked using
 * each one's own rules, so cached input and reasoning output are not counted twice.
 * For AI SDK usage, the cache lifetime split is read from `usage.raw` when it is there.
 */
export function toBuckets(usage: UsageInput): TokenBuckets {
  return bucketsOf(usage, true);
}

function bucketsOf(usage: UsageInput, readRaw: boolean): TokenBuckets {
  const u = obj(usage);
  const b: TokenBuckets = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

  // Amazon Bedrock Converse: inputTokens excludes cache reads and writes; cacheDetails splits writes by TTL.
  if (has(u, "cacheReadInputTokens", "cacheWriteInputTokens", "cacheDetails")) {
    b.input = num(u.inputTokens) ?? 0;
    b.output = num(u.outputTokens) ?? 0;
    b.cacheRead = num(u.cacheReadInputTokens) ?? 0;
    let detailed = 0;
    let w1h = 0;
    for (const d of Array.isArray(u.cacheDetails) ? u.cacheDetails : []) {
      const n = num(obj(d).inputTokens) ?? 0;
      detailed += n;
      if (obj(d).ttl === "1h") w1h += n;
    }
    b.cacheWrite = Math.max(num(u.cacheWriteInputTokens) ?? 0, detailed);
    setLong(b, "cacheWrite1h", w1h);
    return b;
  }

  // AI SDK LanguageModelUsage: inputTokens includes cached tokens, outputTokens includes reasoning.
  if (has(u, "inputTokens", "outputTokens", "inputTokenDetails", "outputTokenDetails", "cachedInputTokens")) {
    const inD = obj(u.inputTokenDetails);
    const outD = obj(u.outputTokenDetails);
    const totalIn = num(u.inputTokens) ?? 0;
    b.cacheRead = num(inD.cacheReadTokens) ?? num(u.cachedInputTokens) ?? 0;
    b.cacheWrite = num(inD.cacheWriteTokens) ?? 0;
    const noCache = num(inD.noCacheTokens);
    // OpenRouter's AI SDK provider sets noCache to total minus cache reads, so it still holds the writes.
    if (noCache !== undefined && b.cacheWrite > 0 && noCache + b.cacheRead === totalIn)
      b.input = Math.max(0, noCache - b.cacheWrite);
    else if (noCache !== undefined) b.input = noCache;
    // AI SDK v5 reported Anthropic's input_tokens as-is (cache excluded). A cache
    // count larger than the input total can only mean that, so treat it as additive.
    else if (u.inputTokenDetails === undefined && b.cacheRead > totalIn) b.input = totalIn;
    else b.input = Math.max(0, totalIn - b.cacheRead - b.cacheWrite);
    const totalOut = num(u.outputTokens) ?? 0;
    b.reasoning = num(outD.reasoningTokens) ?? num(u.reasoningTokens) ?? 0;
    // AI SDK 5 Google reports thinking apart from outputTokens. Reasoning larger than the
    // output total can only mean that (OpenAI's reasoning is part of it), so treat it as additive.
    if (outD.textTokens === undefined && u.outputTokenDetails === undefined && b.reasoning > totalOut) b.output = totalOut;
    else b.output = num(outD.textTokens) ?? Math.max(0, totalOut - b.reasoning);
    // v6 and later pass the provider's own usage through as `raw`. The SDK totals don't
    // say which cache lifetime a write used, so take that split from the raw usage.
    if (readRaw && u.raw && typeof u.raw === "object") {
      const r = bucketsOf(u.raw, false);
      setLong(b, "cacheWrite1h", r.cacheWrite1h ?? 0);
      setLong(b, "cacheWrite12h", r.cacheWrite12h ?? 0);
      // @ai-sdk/mistral sets inputTokens to prompt_tokens, which leaves out Mistral's audio.
      // When the raw usage holds more input than the SDK total, the gap is that audio.
      const rawAudio = r.inputAudio ?? 0;
      const missing = r.input + r.cacheRead + r.cacheWrite - totalIn;
      if (rawAudio > 0 && missing > 0) b.input += Math.min(missing, rawAudio);
      setAudio(b, rawAudio, r.outputAudio ?? 0);
    }
    return b;
  }

  // OpenAI chat completions (also DeepSeek and most OpenAI-compatible APIs).
  if (has(u, "prompt_tokens", "completion_tokens")) {
    const pd = obj(u.prompt_tokens_details);
    const cd = obj(u.completion_tokens_details);
    const prompt = num(u.prompt_tokens) ?? 0;
    b.cacheRead = num(pd.cached_tokens) ?? num(u.prompt_cache_hit_tokens) ?? 0;
    // GPT-5.6 and later bill cache writes; they are part of prompt_tokens, apart from cached_tokens.
    // OpenRouter reports the same fields, plus a TTL split for providers that bill writes by lifetime.
    // Alibaba names the writes cache_creation_input_tokens; Qwen4 sends the same count under both names.
    const wD = obj(pd.cache_write_tokens_details);
    const w30m = num(wD.ttl_30m_tokens) ?? 0;
    const w12h = num(wD.ttl_12h_tokens) ?? 0;
    b.cacheWrite = Math.max(num(pd.cache_write_tokens) ?? num(pd.cache_creation_input_tokens) ?? 0, w30m + w12h);
    setLong(b, "cacheWrite12h", w12h);
    b.input = Math.max(0, prompt - b.cacheRead - b.cacheWrite);
    b.reasoning = num(cd.reasoning_tokens) ?? 0;
    const completion = num(u.completion_tokens) ?? 0;
    // xAI counts reasoning apart from completion_tokens, and total_tokens then adds up all three.
    const separate = num(u.total_tokens) === prompt + completion + b.reasoning;
    b.output = separate ? completion : Math.max(0, completion - b.reasoning);
    const audioIn = num(pd.audio_tokens) ?? 0;
    // Mistral (Voxtral) counts input audio apart from prompt_tokens, and cached_tokens never holds audio.
    // prompt_audio_seconds is Mistral's own field; total_tokens adding up all three says the same.
    if (audioIn > 0 && ("prompt_audio_seconds" in u || num(u.total_tokens) === prompt + completion + audioIn)) {
      b.input += audioIn;
      b.inputAudio = audioIn;
      const o = Math.min(num(cd.audio_tokens) ?? 0, b.output);
      if (o > 0) b.outputAudio = o;
      return b;
    }
    // gpt-audio and other audio models: audio_tokens are part of prompt_tokens and completion_tokens.
    // Chat usage doesn't say whether cached tokens were audio, so the audio is taken as uncached
    // (capped at the uncached input). That can overstate the cost when audio was cached.
    setAudio(b, audioIn, num(cd.audio_tokens) ?? 0);
    return b;
  }

  // camelCase chat usage: AI SDK 4 (promptTokens, completionTokens) and OpenRouter's
  // providerMetadata.openrouter.usage, which adds prompt and completion details.
  if (has(u, "promptTokens", "completionTokens")) {
    const pd = obj(u.promptTokensDetails);
    const cd = obj(u.completionTokensDetails);
    b.cacheRead = num(pd.cachedTokens) ?? 0;
    b.cacheWrite = num(pd.cacheWriteTokens) ?? 0;
    b.input = Math.max(0, (num(u.promptTokens) ?? 0) - b.cacheRead - b.cacheWrite);
    b.reasoning = num(cd.reasoningTokens) ?? 0;
    b.output = Math.max(0, (num(u.completionTokens) ?? 0) - b.reasoning);
    setAudio(b, num(pd.audioTokens) ?? 0, num(cd.audioTokens) ?? 0);
    return b;
  }

  // OpenAI Realtime (response.done) and token-billed transcription (gpt-4o-transcribe):
  // input_tokens includes cached, text and audio tokens; output_tokens includes audio.
  if (has(u, "input_token_details", "output_token_details")) {
    const inD = obj(u.input_token_details);
    const outD = obj(u.output_token_details);
    const cachedD = obj(inD.cached_tokens_details);
    b.cacheRead = num(inD.cached_tokens) ?? 0;
    b.input = Math.max(0, (num(u.input_tokens) ?? 0) - b.cacheRead);
    b.output = num(u.output_tokens) ?? 0;
    const audioIn = Math.max(0, (num(inD.audio_tokens) ?? 0) - (num(cachedD.audio_tokens) ?? 0));
    setAudio(b, audioIn, num(outD.audio_tokens) ?? 0);
    return b;
  }

  // OpenAI responses API: input_tokens includes cache reads and writes, output_tokens includes reasoning.
  // Alibaba's DashScope API counts the same way, but puts the cache counts in prompt_tokens_details.
  // Anthropic usage can carry output_tokens_details too (thinking_tokens), and prompt_tokens_details on
  // Alibaba's Anthropic-compatible API, so its cache fields win.
  const anthropicCache = has(u, "cache_creation_input_tokens", "cache_read_input_tokens", "cache_creation");
  if (has(u, "input_tokens_details") || (has(u, "output_tokens_details", "prompt_tokens_details") && !anthropicCache)) {
    const inD = obj(u.input_tokens_details);
    const pd = obj(u.prompt_tokens_details);
    const outD = obj(u.output_tokens_details);
    const wD = obj(inD.cache_write_tokens_details);
    b.cacheRead = num(inD.cached_tokens) ?? num(pd.cached_tokens) ?? 0;
    // ttl_30m_tokens and ttl_12h_tokens don't overlap and add up to cache_write_tokens.
    const w30m = num(wD.ttl_30m_tokens) ?? 0;
    const w12h = num(wD.ttl_12h_tokens) ?? 0;
    b.cacheWrite = Math.max(num(inD.cache_write_tokens) ?? num(pd.cache_creation_input_tokens) ?? 0, w30m + w12h);
    setLong(b, "cacheWrite12h", w12h);
    b.input = Math.max(0, (num(u.input_tokens) ?? 0) - b.cacheRead - b.cacheWrite);
    b.reasoning = num(outD.reasoning_tokens) ?? 0;
    b.output = Math.max(0, (num(u.output_tokens) ?? 0) - b.reasoning);
    return b;
  }

  // Anthropic messages: input_tokens excludes cache reads and writes.
  if (has(u, "input_tokens", "output_tokens")) {
    b.input = num(u.input_tokens) ?? 0;
    b.output = num(u.output_tokens) ?? 0;
    b.cacheRead = num(u.cache_read_input_tokens) ?? 0;
    // cache_creation splits writes by lifetime; 1h writes cost more than 5m ones.
    const cc = obj(u.cache_creation);
    const w5m = num(cc.ephemeral_5m_input_tokens) ?? 0;
    const w1h = num(cc.ephemeral_1h_input_tokens) ?? 0;
    b.cacheWrite = Math.max(num(u.cache_creation_input_tokens) ?? 0, w5m + w1h);
    setLong(b, "cacheWrite1h", w1h);
    return b;
  }

  // Gemini: promptTokenCount includes cached content; tool-use prompt tokens and thoughts
  // are reported apart and billed as input and output. The Live API names the output
  // responseTokenCount. The *TokensDetails arrays split each count by modality.
  if (has(u, "promptTokenCount", "candidatesTokenCount", "responseTokenCount")) {
    b.cacheRead = num(u.cachedContentTokenCount) ?? 0;
    b.input =
      Math.max(0, (num(u.promptTokenCount) ?? 0) - b.cacheRead) + (num(u.toolUsePromptTokenCount) ?? 0);
    b.output = num(u.candidatesTokenCount) ?? num(u.responseTokenCount) ?? 0;
    b.reasoning = num(u.thoughtsTokenCount) ?? 0;
    const audioIn =
      Math.max(0, modality(u.promptTokensDetails, "AUDIO") - modality(u.cacheTokensDetails, "AUDIO")) +
      modality(u.toolUsePromptTokensDetails, "AUDIO");
    const audioOut = modality(u.candidatesTokensDetails ?? u.responseTokensDetails, "AUDIO");
    setAudio(b, audioIn, audioOut);
    return b;
  }

  // Explicit buckets (tokenlens style).
  b.input = num(u.input) ?? 0;
  b.output = num(u.output) ?? 0;
  b.cacheRead = num(u.cacheReads) ?? num(u.cacheRead) ?? 0;
  b.cacheWrite = num(u.cacheWrites) ?? num(u.cacheWrite) ?? 0;
  b.reasoning = num(u.reasoningTokens) ?? num(u.reasoning) ?? 0;
  const w1h = num(u.cacheWrites1h) ?? num(u.cacheWrite1h) ?? 0;
  const w12h = num(u.cacheWrites12h) ?? num(u.cacheWrite12h) ?? 0;
  b.cacheWrite = Math.max(b.cacheWrite, w1h + w12h);
  setLong(b, "cacheWrite1h", w1h);
  setLong(b, "cacheWrite12h", w12h);
  setAudio(b, num(u.inputAudio) ?? 0, num(u.outputAudio) ?? 0);
  return b;
}

/** The larger of two prices, ignoring a missing one. */
function maxOf(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/** Gemini modality token count, e.g. `modality(usage.promptTokensDetails, "AUDIO")`. */
function modality(details: unknown, name: string): number {
  let n = 0;
  if (!Array.isArray(details)) return n;
  for (const d of details) {
    const o = obj(d);
    if (typeof o.modality === "string" && o.modality.toUpperCase() === name) n += num(o.tokenCount) ?? 0;
  }
  return n;
}

/** Audio is a part of input and output; only set when there is any. */
function setAudio(b: TokenBuckets, audioIn: number, audioOut: number) {
  const i = Math.min(audioIn, b.input);
  const o = Math.min(audioOut, b.output);
  if (i > 0) b.inputAudio = i;
  if (o > 0) b.outputAudio = o;
}

/** Long-lived writes are a part of cacheWrite; only set when there are any. */
function setLong(b: TokenBuckets, key: "cacheWrite1h" | "cacheWrite12h", n: number) {
  const other = key === "cacheWrite1h" ? (b.cacheWrite12h ?? 0) : (b.cacheWrite1h ?? 0);
  const v = Math.min(n, Math.max(0, b.cacheWrite - other));
  if (v > 0) b[key] = v;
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

function writeCost(
  b: TokenBuckets,
  short: number | undefined,
  oneHour: number | undefined,
  twelveHours: number | undefined,
): number | undefined {
  const w1h = b.cacheWrite1h ?? 0;
  const w12h = b.cacheWrite12h ?? 0;
  const parts: Array<[number, number | undefined]> = [
    [Math.max(0, b.cacheWrite - w1h - w12h), short],
    [w1h, oneHour ?? short],
    [w12h, twelveHours ?? short],
  ];
  // Same rule as the other buckets: tokens with no price give no number.
  if (short === undefined && w1h === 0 && w12h === 0) return undefined;
  let usd = 0;
  for (const [tokens, rate] of parts) {
    if (tokens === 0) continue;
    if (rate === undefined) return undefined;
    usd += tokens * rate * PER_TOKEN;
  }
  return usd;
}

const PER_TOKEN = 1 / 1_000_000;

/** `service_tier` values that mean the normal price. */
const STANDARD_TIERS = new Set(["default", "auto", "standard", "on_demand"]);

/**
 * The model's mode for a call: `mode` by name, else `serviceTier` matched against each mode's
 * `serviceTier`, then its name. Undefined means the list price.
 */
export function resolveMode(
  model: ModelInfo | undefined,
  opts?: ModeOptions,
): { name: string; mode: ModelMode } | undefined {
  const modes = model?.modes;
  if (!modes || !opts) return undefined;
  const byName = (n: string) => {
    const key = Object.keys(modes).find((k) => k.toLowerCase() === n);
    return key === undefined ? undefined : { name: key, mode: modes[key] as ModelMode };
  };
  if (typeof opts.mode === "string" && opts.mode.trim()) return byName(opts.mode.trim().toLowerCase());
  if (typeof opts.serviceTier !== "string") return undefined;
  const tier = opts.serviceTier.trim().toLowerCase();
  if (!tier || STANDARD_TIERS.has(tier)) return undefined;
  for (const [name, mode] of Object.entries(modes)) if (mode.serviceTier?.toLowerCase() === tier) return { name, mode };
  return byName(tier);
}

/**
 * Batch API price factor by provider id, from each provider's pricing docs. OpenAI, Anthropic and
 * Google bill every token in a batch at half the standard price, cache reads and writes included,
 * except cache reads on the Gemini models in `batchCacheReadFactor`. Mistral gives batch requests 50%
 * off on every model. Groq bills every batch token at half the standard price, and its cache discount
 * doesn't stack, so a cached token in a batch costs half the input price. Scaleway bills Batches API
 * requests at 50% off its standard model prices. Gemini on Vertex
 * (`google-vertex`) is halved too, and xAI takes 20% off the models in `XAI_BATCH_MODELS`; neither is
 * listed here, since both also serve models with other batch prices or none; see `batchFactor`.
 */
export const BATCH_FACTORS: Readonly<Record<string, number>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, number>, {
    openai: 0.5,
    anthropic: 0.5,
    google: 0.5,
    mistral: 0.5,
    groq: 0.5,
    scaleway: 0.5,
  }),
);

/**
 * xAI models with a batch discount: 20% off every token type, cached and reasoning tokens included.
 * xAI's pricing page says models not on its list have no batch discount, so any other xAI model gets
 * `{ batch: true }` and no total.
 */
export const XAI_BATCH_MODELS: ReadonlySet<string> = new Set([
  "grok-4.7",
  "grok-4.6",
  "grok-4.5",
  "grok-4.3",
  "grok-4.20-multi-agent-0309",
  "grok-4.20-0309-reasoning",
  "grok-4.20-0309-non-reasoning",
]);

/**
 * Gemini models whose batch cache reads cost the standard cache price: the batch and cache discounts
 * don't stack. Google's pricing page lists "Same as Standard" for these, and Gemini 2.x cache hits take
 * precedence over the batch discount. Gemini 3 and later models halve cache reads in a batch too.
 */
const GEMINI_BATCH_FULL_CACHE = new Set([
  "gemini-3-flash-preview",
  "gemini-3.1-pro-preview",
  "gemini-3.1-pro-preview-customtools",
  // Priced as gemini-3.1-pro-preview in the data, which is where the alias points today.
  "gemini-pro-latest",
]);

const geminiId = (model: string) => model.trim().toLowerCase().replace(/^models\//, "");

/**
 * A Gemini text model on Vertex, which Google bills at half price in batch mode. Image, embedding and
 * partner models on Vertex (Claude, Llama, Mistral and others) have their own batch prices, or none.
 */
function vertexGeminiText(model: Pick<ModelInfo, "provider" | "model">): boolean {
  if (model.provider !== "google-vertex") return false;
  const id = geminiId(model.model);
  return /^gemini-/.test(id) && !/(image|embedding|banana|live|tts|transcribe)/.test(id);
}

/**
 * Claude models with a batch price on Bedrock, by family. The AWS price list for Bedrock (published
 * 2026-12-22) has batch input and output prices for these at half the on-demand price, global and
 * regional alike, and no batch cache prices. Other Claude models on Bedrock have no batch price.
 */
export const BEDROCK_CLAUDE_BATCH_MODELS: ReadonlySet<string> = new Set([
  "claude-haiku-4-5",
  "claude-sonnet-4-5",
  "claude-sonnet-4-6",
  "claude-sonnet-5-6",
  "claude-opus-4-5",
  "claude-opus-4-6",
  "claude-opus-5",
  "claude-opus-5-6",
]);

/**
 * Claude models with a batch price on Vertex, by family. Google's partner model pricing page lists
 * batch prices for these at half the standard price, cache writes and hits included. Claude Opus 5.5
 * is left out: Google lists its batch input and output at $2.50 and $12.50, not half of $4 and $20,
 * while Anthropic's rate card lists $2 and $10.
 */
export const VERTEX_CLAUDE_BATCH_MODELS: ReadonlySet<string> = new Set([
  "claude-haiku-4-5",
  "claude-haiku-5-5",
  "claude-sonnet-4-6",
  "claude-sonnet-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
  "claude-opus-4-5",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5",
  "claude-opus-5-6",
  "claude-fable-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
]);

/** Vertex Claude models that Google lists batch input and output prices for, but no batch cache prices. */
const VERTEX_CLAUDE_BATCH_NO_CACHE = new Set(["claude-sonnet-5"]);

/**
 * Azure OpenAI models with a batch price. Microsoft's deployment types page puts Global Batch and Data
 * Zone Batch at 50% less than Global Standard, and the Azure retail price list (read 2027-01-02) has
 * batch meters for these at half the Global Standard price. Other Azure models have no batch price.
 */
export const AZURE_OPENAI_BATCH_MODELS: ReadonlySet<string> = new Set([
  "gpt-3.5-turbo-0125",
  "gpt-4-turbo",
  "gpt-4o",
  "gpt-4o-mini",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "gpt-5.1",
  "gpt-5.2",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.4-pro",
  "gpt-5.5",
]);

/**
 * Azure batch models with no half-price batch cache meter: GPT-4.1, GPT-4o and older list none, and
 * GPT-5.4 lists $0.13, not half of $0.25. A batch call with cache reads on these gives no total.
 */
const AZURE_BATCH_NO_CACHE = new Set([
  "gpt-3.5-turbo-0125",
  "gpt-4-turbo",
  "gpt-4o",
  "gpt-4o-mini",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  "gpt-5.4",
  "gpt-5.4-pro",
]);

/** Region factors an Azure batch call is priced at: global (1) and Data Zone (1.1), whose batch meters are 1.1x global. */
const AZURE_BATCH_REGION_FACTORS = new Set([1, 1.1]);

/**
 * Azure batch models with an APAC Data Zone batch meter. The retail price list (read 2027-01-02, Japan East,
 * Australia East, Southeast Asia and the other APAC regions) has "GPT 5.1 Batch inp/opt/cd inp Dz" at
 * $0.75 / $6.00 / $0.075 per 1M, 1.2x the global batch meters. GPT-5.2, GPT-5.4 nano and GPT-5.5 have APAC
 * Data Zone standard meters but no batch ones, so an APAC batch call on them still gives no total.
 */
const AZURE_BATCH_APAC_MODELS = new Set(["gpt-5.1"]);

/** Azure batch models with no batch meter past their long-context threshold. */
const AZURE_BATCH_NO_TIER = new Set(["gpt-5.4", "gpt-5.4-pro"]);

/**
 * Qwen models with batch inference on Alibaba Cloud Model Studio, by region: `alibaba` is Singapore
 * (international), `alibaba-cn` is Beijing. Alibaba's batch inference page prices input and output at
 * 50% of the real-time price, and says batch doesn't support context cache, so a batch call with cache
 * tokens gives no total.
 */
export const ALIBABA_BATCH_MODELS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, ReadonlySet<string>>, {
    alibaba: new Set(["qwen3.8-max", "qwen-max", "qwen3.7-plus", "qwen-plus", "qwen-flash"]),
    "alibaba-cn": new Set([
      "qwen4-max",
      "qwen3.8-max",
      "qwen3.7-max",
      "qwen-max",
      "qwen-max-latest",
      "qwen3.7-plus",
      "qwen3.6-plus",
      "qwen3.5-plus",
      "qwen-plus",
      "qwen-plus-latest",
      "qwen3.8-flash",
      "qwen3.7-flash",
      "qwen3.6-flash",
      "qwen3.5-flash",
      "qwen-flash",
      "qwen3-vl-plus",
      "qwen-vl-max-latest",
      "qwen-vl-plus-latest",
      "qwen-vl-ocr",
      "qwen3.8-omni-flash",
      "qwen3.5-omni-plus",
      "qwen3.5-omni-flash",
      "qwen3.7-text-embedding",
      "text-embedding-v4",
    ]),
  }),
);

/**
 * Kimi models with a batch price on Moonshot's API (`moonshotai`, `moonshotai-cn`). Moonshot's BatchJob
 * pricing page bills batch inference at 60% of the standard price, cache hits and writes included. It also
 * lists the deprecated K2 models kimi-k2.7-code and kimi-k2.6, with no cache write price.
 */
export const MOONSHOT_BATCH_MODELS: ReadonlySet<string> = new Set(["kimi-k3", "kimi-k3.1-pro", "kimi-k2.7-code", "kimi-k2.6"]);

/** Kimi K2 models on the batch page, which lists no batch cache write price for them. */
const MOONSHOT_BATCH_NO_WRITE = new Set(["kimi-k2.7-code", "kimi-k2.6"]);

const MOONSHOT = new Set(["moonshotai", "moonshotai-cn"]);
const lower = (model: string) => model.trim().toLowerCase();

/** A Bedrock model id's Claude family (`us.anthropic.claude-opus-4-6-v1` is `claude-opus-4-6`), or undefined. */
function bedrockClaude(model: Pick<ModelInfo, "provider" | "model">): string | undefined {
  if (model.provider !== "amazon-bedrock") return undefined;
  const m = /^(?:[a-z]{2,6}\.)?anthropic\.(claude-[a-z0-9-]+?)(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/.exec(model.model.trim().toLowerCase());
  return m?.[1];
}

/** A Vertex model id's Claude family (`claude-opus-5@default` is `claude-opus-5`), or undefined. */
function vertexClaude(model: Pick<ModelInfo, "provider" | "model">): string | undefined {
  if (model.provider !== "google-vertex" && model.provider !== "google-vertex-anthropic") return undefined;
  const m = /^(claude-[a-z0-9-]+?)(?:@.*)?$/.exec(model.model.trim().toLowerCase());
  return m?.[1];
}

/** Gemini models on Vertex that list a cache write price (1.25x input) from Jan 12, 2027. Carbon and Argon list none there. */
const VERTEX_PAID_WRITES = new Set([
  "gemini-4-neon",
  "gemini-4-neon-cyber-permissive",
  "gemini-4-hydrogen",
  "gemini-helium",
  "gemini-helium-cyber-permissive",
  "gemini-titanium",
]);

/**
 * Models that bill cache writes at 1.25x the input price when no write price is listed. From
 * Jan 12, 2027 Google bills cache writes on all Gemini 4 models on the Gemini API at 1.25x the service
 * tier's base input rate. Vertex lists the same write price for the models in `VERTEX_PAID_WRITES`.
 * Batch jobs are left out: they keep free implicit caching with no write charge for now.
 */
function paidGeminiWrites(model: Pick<ModelInfo, "provider" | "model">): boolean {
  const id = geminiId(model.model);
  if (model.provider === "google") return /^gemini-4([.-]|$)/.test(id);
  return model.provider === "google-vertex" && VERTEX_PAID_WRITES.has(id);
}

/** The batch factor for a model, or undefined when token-tariff has no batch price for it. */
function batchFactor(model: Pick<ModelInfo, "provider" | "model">): number | undefined {
  if (Object.prototype.hasOwnProperty.call(BATCH_FACTORS, model.provider)) return BATCH_FACTORS[model.provider];
  if (model.provider === "xai") return XAI_BATCH_MODELS.has(model.model.trim().toLowerCase()) ? 0.8 : undefined;
  const bedrock = bedrockClaude(model);
  if (bedrock !== undefined) return BEDROCK_CLAUDE_BATCH_MODELS.has(bedrock) ? 0.5 : undefined;
  const vertex = vertexClaude(model);
  if (vertex !== undefined) return VERTEX_CLAUDE_BATCH_MODELS.has(vertex) ? 0.5 : undefined;
  if (model.provider === "azure") return AZURE_OPENAI_BATCH_MODELS.has(lower(model.model)) ? 0.5 : undefined;
  const alibaba = Object.prototype.hasOwnProperty.call(ALIBABA_BATCH_MODELS, model.provider) ? ALIBABA_BATCH_MODELS[model.provider] : undefined;
  if (alibaba !== undefined) return alibaba.has(lower(model.model)) ? 0.5 : undefined;
  if (MOONSHOT.has(model.provider)) return MOONSHOT_BATCH_MODELS.has(lower(model.model)) ? 0.6 : undefined;
  return vertexGeminiText(model) ? 0.5 : undefined;
}

/**
 * A batch call with no listed price for its cache tokens or context length. Azure has no half-price batch
 * cache meter for the models in `AZURE_BATCH_NO_CACHE` and no long-context batch meter for GPT-5.4, and
 * Alibaba's batch inference doesn't support context cache. Moonshot lists no batch cache write price for
 * its K2 models. For Claude: Bedrock lists no batch
 * cache prices, Google lists none for Claude Sonnet 5 on Vertex, and neither lists a batch price past
 * a long-context tier (Google's Vertex Claude batch rows cover only the first one, such as Claude
 * Haiku 5.5 up to 100K input tokens), so any active tier gives no total.
 */
function claudeBatchGap(model: Pick<ModelInfo, "provider" | "model">, b: TokenBuckets, tier: PriceTier | undefined): boolean {
  const cache = b.cacheRead > 0 || b.cacheWrite > 0;
  if (model.provider === "azure") {
    const id = lower(model.model);
    return (b.cacheRead > 0 && AZURE_BATCH_NO_CACHE.has(id)) || (tier !== undefined && AZURE_BATCH_NO_TIER.has(id));
  }
  if (Object.prototype.hasOwnProperty.call(ALIBABA_BATCH_MODELS, model.provider)) return cache;
  if (MOONSHOT.has(model.provider)) return b.cacheWrite > 0 && MOONSHOT_BATCH_NO_WRITE.has(lower(model.model));
  if (bedrockClaude(model) !== undefined) return cache || tier !== undefined;
  const vertex = vertexClaude(model);
  if (vertex === undefined) return false;
  return tier !== undefined || (cache && VERTEX_CLAUDE_BATCH_NO_CACHE.has(vertex));
}

/**
 * Batch factor for cache reads: the provider's factor, or 1 where the discounts don't stack. Undefined
 * where the docs don't say: Vertex only says the discounts stack on Gemini 3 and later "for supported
 * models", so the models Google's own API lists as not stacking get no batch cache price there.
 */
function batchCacheReadFactor(model: Pick<ModelInfo, "provider" | "model">, factor: number): number | undefined {
  // Moonshot's batch page lists $0.10 for a Kimi K2.6 cache hit, not 60% of the standard $0.16 ($0.096):
  // follow the listed price.
  if (model.provider === "moonshotai" && lower(model.model) === "kimi-k2.6") return 0.625;
  const vertex = vertexGeminiText(model);
  if (model.provider !== "google" && !vertex) return factor;
  const id = geminiId(model.model);
  if (/^gemini-2([.-]|$)/.test(id)) return 1;
  if (GEMINI_BATCH_FULL_CACHE.has(id)) return vertex ? undefined : 1;
  return factor;
}

/** A mode or a non-standard service tier was asked for. */
function asksForTier(opts: ModeOptions): boolean {
  if (typeof opts.mode === "string" && opts.mode.trim()) return true;
  if (typeof opts.serviceTier !== "string") return false;
  const tier = opts.serviceTier.trim().toLowerCase();
  return tier !== "" && !STANDARD_TIERS.has(tier);
}

/** `rate` raised by the factor `over / under`, when all three are known. */
function scaled(rate: number | undefined, over: number | undefined, under: number | undefined): number | undefined {
  return rate === undefined || over === undefined || !under ? undefined : (rate * over) / under;
}

/** The model's active long-context tier, carried over to a mode's prices. */
function scaleTier(t: PriceTier, base: Pricing, mode: Pricing): PriceTier {
  const out: PriceTier = { above: t.above };
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "cacheWrite12h", "reasoning", "inputAudio", "outputAudio"] as const) {
    const v = scaled(mode[k], t[k], base[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Cost in USD for a model and usage. Returns `{}` when the model has no pricing.
 *
 * Fallbacks: reasoning tokens use the output price unless a reasoning price is
 * listed; cache reads and writes use the input price when no cache price is listed. Gemini 4 cache
 * writes cost 1.25x the input price instead, outside batch calls (Google's rule from Jan 12, 2027).
 * Anthropic 1h cache writes cost 2x the input price and OpenAI 12h writes 2.5x,
 * unless `cacheWrite1h` / `cacheWrite12h` prices are set.
 * Long-context tiers apply to the whole request once prompt tokens pass the threshold.
 * Audio input and output use the model's audio prices when it lists them, else the text prices.
 *
 * `opts.mode` / `opts.serviceTier` price the call in one of the model's modes (see `resolveMode`).
 * models.dev lists one price per mode, so past a long-context threshold each mode price is raised
 * by the same factor as the model's own tier. A mode listed with no price gives `{ mode }` and no cost.
 *
 * `opts.batch` prices a batch API call with the model provider's factor in `BATCH_FACTORS` (or half price
 * for Gemini on Vertex and the Claude models in `BEDROCK_CLAUDE_BATCH_MODELS` and `VERTEX_CLAUDE_BATCH_MODELS`,
 * 20% off for the xAI models in `XAI_BATCH_MODELS`, half price for the models in `AZURE_OPENAI_BATCH_MODELS` and
 * `ALIBABA_BATCH_MODELS`, 40% off for the Kimi models in `MOONSHOT_BATCH_MODELS`). A provider with no factor, or a batch call that also asks for a mode or service
 * tier, gives `{ batch: true }` (plus `mode` when it resolved) and no cost. So does a Vertex Gemini batch call
 * with cache writes, since Vertex lists no batch cache write price, and a Bedrock Claude batch call with cache tokens.
 *
 * `opts.at` and `opts.region` apply the model's price multipliers for the time and region of the call
 * (DeepSeek's peak hours, regional surcharges), on top of mode and batch prices. `multiplier` says by how much.
 */
export function costFor(model: ModelInfo | undefined, usage: UsageInput, opts?: ModeOptions): CostBreakdown {
  const m = resolveMode(model, opts);
  if (opts?.batch === true && (model?.pricing || m?.mode.pricing)) {
    const known = model !== undefined && batchFactor(model) !== undefined;
    if (!known || asksForTier(opts)) return m ? { mode: m.name, batch: true } : { batch: true };
  }
  const batch = opts?.batch === true && model ? batchFactor(model) : undefined;
  if (m && !m.mode.pricing) return { mode: m.name };
  const base = model?.pricing;
  const p = m ? m.mode.pricing : base;
  if (!p) return {};
  const b = toBuckets(usage);
  const baseTier = activeTier(base?.tiers, promptTokens(b));
  const t = m && base && baseTier ? scaleTier(baseTier, base, p) : baseTier;
  const input = t?.input ?? p.input;
  const output = t?.output ?? p.output;
  const reasoning = t?.reasoning ?? p.reasoning ?? output;
  const cacheReadListed = (t?.cacheRead ?? p.cacheRead) !== undefined;
  const cacheRead = t?.cacheRead ?? p.cacheRead ?? input;
  const times = (rate: number | undefined, k: number) => (rate === undefined ? undefined : rate * k);
  // Gemini 4 bills writes at 1.25x the tier's input price, except in a batch (see `paidGeminiWrites`).
  const geminiWrite = model && batch === undefined && paidGeminiWrites(model) ? times(input, 1.25) : input;
  const cacheWrite = t?.cacheWrite ?? p.cacheWrite ?? geminiWrite;
  const cacheWrite1h = t?.cacheWrite1h ?? p.cacheWrite1h ?? times(input, 2);
  // Models before GPT-5.6 list no write price and have no write charge.
  const listsWrite = (t?.cacheWrite ?? p.cacheWrite) !== undefined;
  const cacheWrite12h = t?.cacheWrite12h ?? p.cacheWrite12h ?? (listsWrite ? times(input, 2.5) : input);
  // A tier that raises the text price but lists no audio price never prices audio below text.
  // A mode with no audio price scales the model's audio price like its text price.
  const pInputAudio = p.inputAudio ?? (m ? scaled(base?.inputAudio, p.input, base?.input) : undefined);
  const pOutputAudio = p.outputAudio ?? (m ? scaled(base?.outputAudio, p.output, base?.output) : undefined);
  const inputAudio = t ? (t.inputAudio ?? maxOf(pInputAudio, t.input) ?? input) : (pInputAudio ?? input);
  const outputAudio = t ? (t.outputAudio ?? maxOf(pOutputAudio, t.output) ?? output) : (pOutputAudio ?? output);

  const part = (tokens: number, rate: number | undefined) =>
    rate === undefined ? undefined : tokens * rate * PER_TOKEN;
  const audioIn = b.inputAudio ?? 0;
  const audioOut = b.outputAudio ?? 0;
  const inputAudioUSD = audioIn > 0 ? part(audioIn, inputAudio) : undefined;
  const outputAudioUSD = audioOut > 0 ? part(audioOut, outputAudio) : undefined;
  // Audio is part of input and output: the rest is billed at the text price.
  const mixed = (tokens: number, audio: number, rate: number | undefined, audioUSD: number | undefined) => {
    if (audio === 0) return part(tokens, rate);
    const text = tokens - audio;
    if (audioUSD === undefined || (text > 0 && rate === undefined)) return undefined;
    return audioUSD + (text > 0 ? (part(text, rate) as number) : 0);
  };

  const res: CostBreakdown = {
    inputUSD: mixed(b.input, audioIn, input, inputAudioUSD),
    outputUSD: mixed(b.output, audioOut, output, outputAudioUSD),
    reasoningUSD: part(b.reasoning, reasoning),
    cacheReadUSD: part(b.cacheRead, cacheRead),
    cacheWriteUSD: writeCost(b, cacheWrite, cacheWrite1h, cacheWrite12h),
  };
  const k = batch ?? 1;
  if (batch !== undefined) {
    const cut = (v: number | undefined) => (v === undefined ? undefined : v * k);
    res.inputUSD = cut(res.inputUSD);
    res.outputUSD = cut(res.outputUSD);
    res.reasoningUSD = cut(res.reasoningUSD);
    // With no cache price listed, cache reads cost the input price, so they get the batch cut like input.
    const cacheK = model && cacheReadListed ? batchCacheReadFactor(model, k) : k;
    // Vertex lists no batch cache write price, and doesn't say whether cache reads stack on some models: no total.
    const vertexWrites = model !== undefined && vertexGeminiText(model) && b.cacheWrite > 0;
    const claudeGap = model !== undefined && claudeBatchGap(model, b, baseTier);
    if ((cacheK === undefined && b.cacheRead > 0) || vertexWrites || claudeGap) return { batch: true };
    res.cacheReadUSD = res.cacheReadUSD === undefined ? undefined : res.cacheReadUSD * (cacheK ?? k);
    // Groq: "All batch tokens are billed at the 50% batch rate regardless of cache status."
    if (model?.provider === "groq") res.cacheReadUSD = cut(part(b.cacheRead, input));
    res.cacheWriteUSD = cut(res.cacheWriteUSD);
  }
  // Time and region multipliers (DeepSeek peak hours, regional endpoints), on top of mode and batch prices.
  const f = matchingFactors(model, opts);
  // Azure's batch meters are checked for global, US/EU Data Zone (1.1x) and, on GPT-5.1, APAC Data Zone (1.2x)
  // prices: other regional rates give no total.
  if (batch !== undefined && model?.provider === "azure" && f) {
    const rf = Math.round(f.input * 1e9) / 1e9;
    const apacOk = rf === 1.2 && AZURE_BATCH_APAC_MODELS.has(lower(model.model));
    if (!AZURE_BATCH_REGION_FACTORS.has(rf) && !apacOk) return { batch: true };
  }
  let unadjusted: number | undefined;
  if (f) {
    const sum = (xs: Array<number | undefined>) => {
      const defined = xs.filter((v): v is number => v !== undefined);
      return defined.length ? defined.reduce((a, c) => a + c, 0) : undefined;
    };
    unadjusted = sum([res.inputUSD, res.outputUSD, res.reasoningUSD, res.cacheReadUSD, res.cacheWriteUSD]);
    const audioInUSD = inputAudioUSD !== undefined && res.inputUSD !== undefined ? inputAudioUSD * k : 0;
    const audioOutUSD = outputAudioUSD !== undefined && res.outputUSD !== undefined ? outputAudioUSD * k : 0;
    // A text factor leaves audio alone, even when audio is billed at the text price: models.dev
    // names audio separately when a rule covers it.
    if (res.inputUSD !== undefined) res.inputUSD = (res.inputUSD - audioInUSD) * f.input + audioInUSD * f.inputAudio;
    if (res.outputUSD !== undefined) res.outputUSD = (res.outputUSD - audioOutUSD) * f.output + audioOutUSD * f.outputAudio;
    if (res.reasoningUSD !== undefined) res.reasoningUSD *= f.reasoning;
    if (res.cacheReadUSD !== undefined) res.cacheReadUSD *= f.cacheRead;
    if (res.cacheWriteUSD !== undefined) res.cacheWriteUSD *= f.cacheWrite;
  }
  const parts = [res.inputUSD, res.outputUSD, res.reasoningUSD, res.cacheReadUSD, res.cacheWriteUSD].filter(
    (v): v is number => v !== undefined,
  );
  res.totalUSD = parts.length ? parts.reduce((a, c) => a + c, 0) : undefined;
  if (inputAudioUSD !== undefined && res.inputUSD !== undefined) res.inputAudioUSD = inputAudioUSD * k * (f?.inputAudio ?? 1);
  if (outputAudioUSD !== undefined && res.outputUSD !== undefined) res.outputAudioUSD = outputAudioUSD * k * (f?.outputAudio ?? 1);
  if (f && unadjusted && res.totalUSD !== undefined && res.totalUSD !== unadjusted) {
    // Rounded so 1.1x reads 1.1, not 1.0999999999999999.
    const k2 = Math.round((res.totalUSD / unadjusted) * 1e9) / 1e9;
    if (k2 !== 1) res.multiplier = k2;
  }
  if (m) res.mode = m.name;
  if (batch !== undefined) res.batch = true;
  return res;
}
