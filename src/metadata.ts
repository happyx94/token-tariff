import type { UsageInput } from "./types.js";

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const has = (u: Record<string, unknown>, ...keys: string[]) => keys.some((k) => k in u);

/**
 * AI SDK 4 and 5 usage leaves out counts that the provider put in `providerMetadata`:
 * - AI SDK 4 (`promptTokens`): Anthropic cache reads and writes (not part of `promptTokens`),
 *   OpenAI `cachedPromptTokens` and `reasoningTokens` (part of the prompt and completion totals).
 * - AI SDK 5 (`inputTokens`, no `inputTokenDetails`): Anthropic cache writes and the 1h split.
 *   Anthropic's `inputTokens` there excludes cache reads and writes.
 *
 * When the metadata has them, returns explicit buckets built from both. Otherwise returns `usage`.
 * AI SDK 6 and later report all of this in the usage itself, so it is left alone.
 */
export function usageWithMetadata(usage: UsageInput, providerMetadata: unknown): UsageInput {
  const u = obj(usage);
  const pm = obj(providerMetadata);
  const anthropic = pm.anthropic && typeof pm.anthropic === "object" ? obj(pm.anthropic) : undefined;
  const openai = pm.openai && typeof pm.openai === "object" ? obj(pm.openai) : undefined;
  if (!anthropic && !openai) return usage;

  // AI SDK 4. OpenRouter's camelCase usage carries its own details and is read as is.
  if (has(u, "promptTokens", "completionTokens") && !has(u, "promptTokensDetails", "completionTokensDetails")) {
    const prompt = num(u.promptTokens) ?? 0;
    const completion = num(u.completionTokens) ?? 0;
    if (anthropic) {
      const reads = num(anthropic.cacheReadInputTokens);
      const writes = num(anthropic.cacheCreationInputTokens);
      if (reads === undefined && writes === undefined) return usage;
      return { input: prompt, output: completion, cacheReads: reads ?? 0, cacheWrites: writes ?? 0 };
    }
    const cached = num(openai?.cachedPromptTokens);
    const reasoning = num(openai?.reasoningTokens);
    if (cached === undefined && reasoning === undefined) return usage;
    const r = Math.min(reasoning ?? 0, completion);
    const c = Math.min(cached ?? 0, prompt);
    return { input: prompt - c, output: completion - r, cacheReads: c, reasoningTokens: r };
  }

  // AI SDK 5. Through AI Gateway the usage comes from the gateway's side, so it is left alone.
  if (
    anthropic &&
    !pm.gateway &&
    has(u, "inputTokens", "outputTokens", "cachedInputTokens") &&
    !has(u, "inputTokenDetails", "outputTokenDetails", "raw")
  ) {
    const raw = obj(anthropic.usage);
    const writes = num(anthropic.cacheCreationInputTokens) ?? num(raw.cache_creation_input_tokens);
    const w1h = num(obj(raw.cache_creation).ephemeral_1h_input_tokens) ?? 0;
    const reads = num(u.cachedInputTokens) ?? num(raw.cache_read_input_tokens) ?? 0;
    const out = num(u.outputTokens) ?? 0;
    const reasoning = Math.min(num(u.reasoningTokens) ?? 0, out);
    const w = Math.max(writes ?? 0, w1h);
    return {
      input: num(u.inputTokens) ?? 0,
      output: out - reasoning,
      reasoningTokens: reasoning,
      cacheReads: reads,
      cacheWrites: w,
      ...(w1h > 0 ? { cacheWrites1h: w1h } : {}),
    };
  }
  return usage;
}
