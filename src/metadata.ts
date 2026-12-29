import type { UsageInput } from "./types.js";

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const has = (u: Record<string, unknown>, ...keys: string[]) => keys.some((k) => k in u);

/** Amazon Bedrock under its catalog id, aliases or AI SDK provider name ("amazon-bedrock", "bedrock.converse"). */
export const isBedrockProvider = (provider: unknown): boolean =>
  typeof provider === "string" && /^(amazon-bedrock|aws-bedrock|bedrock|aws)([.:]|$)/i.test(provider.trim());

const block = (pm: Record<string, unknown>, key: string) =>
  pm[key] && typeof pm[key] === "object" && !Array.isArray(pm[key]) ? obj(pm[key]) : undefined;

/**
 * AI SDK 4 and 5 usage leaves out counts that the provider put in `providerMetadata`:
 * - AI SDK 4 (`promptTokens`): Anthropic and Amazon Bedrock cache reads and writes (not part of
 *   `promptTokens`), OpenAI `cachedPromptTokens` and `reasoningTokens` (part of the prompt and
 *   completion totals). Google puts no token counts in its metadata on AI SDK 4.
 * - AI SDK 5 (`inputTokens`, no `inputTokenDetails`): Anthropic cache writes and the 1h split
 *   (Anthropic's `inputTokens` there excludes cache reads and writes), Bedrock cache writes
 *   (Bedrock's `inputTokens` excludes cache reads and writes too), and Google's own
 *   `usageMetadata`, whose thinking tokens are not part of `outputTokens`.
 *
 * When the metadata has them, returns explicit buckets built from both. Otherwise returns `usage`.
 * AI SDK 6 and later report all of this in the usage itself, so it is left alone.
 *
 * `opts.provider` names the provider that served the call when the metadata may not say. A Bedrock
 * `streamText` step on AI SDK 5 with no cache writes has no `providerMetadata.bedrock`, but its
 * `inputTokens` still leaves out the cache reads, so `provider: "amazon-bedrock"` keeps them additive.
 */
export function usageWithMetadata(
  usage: UsageInput,
  providerMetadata: unknown,
  opts?: { provider?: string },
): UsageInput {
  const u = obj(usage);
  const pm = obj(providerMetadata);
  const anthropic = block(pm, "anthropic");
  const openai = block(pm, "openai");
  const bedrock = block(pm, "bedrock");
  const google = block(pm, "google");
  const servedByBedrock = isBedrockProvider(opts?.provider);
  if (!anthropic && !openai && !bedrock && !google && !servedByBedrock) return usage;

  // AI SDK 4. OpenRouter's camelCase usage carries its own details and is read as is.
  if (has(u, "promptTokens", "completionTokens") && !has(u, "promptTokensDetails", "completionTokensDetails")) {
    const prompt = num(u.promptTokens);
    const completion = num(u.completionTokens);
    // NaN or missing counts (AI SDK 4 streams can report those) stay unpriced, not free.
    if (prompt === undefined || completion === undefined) return usage;
    const cache = anthropic ?? (bedrock ? obj(bedrock.usage) : undefined);
    if (cache) {
      // Anthropic: cacheReadInputTokens / cacheCreationInputTokens. Bedrock: usage.cacheReadInputTokens /
      // usage.cacheWriteInputTokens, NaN when the response had none.
      const reads = num(cache.cacheReadInputTokens);
      const writes = num(cache.cacheCreationInputTokens) ?? num(cache.cacheWriteInputTokens);
      if (reads === undefined && writes === undefined) return usage;
      return { input: prompt, output: completion, cacheReads: reads ?? 0, cacheWrites: writes ?? 0 };
    }
    if (!openai) return usage;
    const cached = num(openai.cachedPromptTokens);
    const reasoning = num(openai.reasoningTokens);
    if (cached === undefined && reasoning === undefined) return usage;
    const r = Math.min(reasoning ?? 0, completion);
    const c = Math.min(cached ?? 0, prompt);
    return { input: prompt - c, output: completion - r, cacheReads: c, reasoningTokens: r };
  }

  // Raw Bedrock Converse usage (cacheReadInputTokens, ...) is read by toBuckets as is.
  if (
    !has(u, "inputTokens", "outputTokens", "cachedInputTokens") ||
    has(u, "inputTokenDetails", "outputTokenDetails", "raw", "cacheReadInputTokens", "cacheWriteInputTokens", "cacheDetails")
  )
    return usage;

  // AI SDK 5 from here on. Missing counts stay unpriced, not free.
  const inputTokens = num(u.inputTokens);
  const out = num(u.outputTokens);
  if (inputTokens === undefined || out === undefined) return usage;

  // Google and Vertex: usageMetadata is Gemini's own usage, which says unambiguously what was
  // cached and what was thinking. Also read through AI Gateway, since it is the provider's own record.
  const gemini = google ? obj(google.usageMetadata) : undefined;
  if (gemini && num(gemini.promptTokenCount) !== undefined) {
    // The counts, plus the modality arrays that say how much of them was audio. outputTokens is
    // candidatesTokenCount on AI SDK 5, so it fills in a missing one.
    const counts: Record<string, unknown> = { candidatesTokenCount: num(gemini.candidatesTokenCount) ?? out };
    for (const k of ["promptTokenCount", "thoughtsTokenCount", "cachedContentTokenCount", "toolUsePromptTokenCount"]) {
      const n = num(gemini[k]);
      if (n !== undefined) counts[k] = n;
    }
    for (const k of ["promptTokensDetails", "cacheTokensDetails", "candidatesTokensDetails", "toolUsePromptTokensDetails"]) {
      if (Array.isArray(gemini[k])) counts[k] = gemini[k];
    }
    return counts;
  }

  if (anthropic) {
    const raw = obj(anthropic.usage);
    const w1h = num(obj(raw.cache_creation).ephemeral_1h_input_tokens) ?? 0;
    const reasoning = Math.min(num(u.reasoningTokens) ?? 0, out);
    let input: number;
    let reads: number;
    let writes: number;
    if (!pm.gateway) {
      input = inputTokens;
      reads = num(u.cachedInputTokens) ?? num(raw.cache_read_input_tokens) ?? 0;
      writes = num(anthropic.cacheCreationInputTokens) ?? num(raw.cache_creation_input_tokens) ?? 0;
    } else {
      // Through AI Gateway, how the gateway counted inputTokens isn't documented. Anthropic's raw
      // usage is, so read the input side from that and leave the usage alone when it isn't there.
      const rawIn = num(raw.input_tokens);
      if (rawIn === undefined) return usage;
      input = rawIn;
      reads = num(raw.cache_read_input_tokens) ?? 0;
      writes = num(raw.cache_creation_input_tokens) ?? num(anthropic.cacheCreationInputTokens) ?? 0;
    }
    const w = Math.max(writes, w1h);
    return {
      input,
      output: out - reasoning,
      reasoningTokens: reasoning,
      cacheReads: reads,
      cacheWrites: w,
      ...(w1h > 0 ? { cacheWrites1h: w1h } : {}),
    };
  }

  // Amazon Bedrock: inputTokens is Converse's own, without cache reads and writes, and
  // cachedInputTokens holds the reads. Through AI Gateway there is no raw usage to check against.
  if ((bedrock || servedByBedrock) && !pm.gateway) {
    const reasoning = Math.min(num(u.reasoningTokens) ?? 0, out);
    return {
      input: inputTokens,
      output: out - reasoning,
      reasoningTokens: reasoning,
      // On AI SDK 5 the reads are in the usage; the metadata only has writes.
      cacheReads: num(u.cachedInputTokens) ?? 0,
      cacheWrites: num(obj(bedrock?.usage).cacheWriteInputTokens) ?? 0,
    };
  }
  return usage;
}
