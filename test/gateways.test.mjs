import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, createTariff, lookupInProvider, lookupModel, reportedCost, toBuckets } from "../dist/core.js";
import { reportedCost as reportedFromMain, getModel } from "../dist/index.js";

// Fixed prices. The Bedrock entry costs 10% more, as regional Bedrock endpoints do.
const catalog = createCatalog([
  {
    provider: "anthropic",
    model: "claude-haiku-4-5",
    limits: { context: 200_000 },
    pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
  {
    provider: "amazon-bedrock",
    model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    limits: { context: 200_000 },
    pricing: { input: 1.1, output: 5.5, cacheRead: 0.11, cacheWrite: 1.375 },
  },
  {
    provider: "google-vertex-anthropic",
    model: "claude-haiku-4-5@20251001",
    limits: { context: 200_000 },
    pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
  {
    provider: "openai",
    model: "gpt-6",
    limits: { context: 400_000 },
    pricing: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  },
  { provider: "openrouter", model: "acme/m-1", limits: { context: 1 }, pricing: { input: 1, output: 2 } },
  { provider: "openrouter", model: "acme/m-1:free", limits: { context: 2 }, pricing: { input: 0, output: 0 } },
  { provider: "openrouter", model: "acme/m-2", limits: { context: 3 }, pricing: { input: 1, output: 2 } },
]);
const t = createTariff(catalog);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);

// OpenRouter chat completions usage, shaped like the OpenAPI spec's ChatUsage.
const openrouterChat = {
  prompt_tokens: 10_339,
  completion_tokens: 60,
  total_tokens: 10_399,
  prompt_tokens_details: { cached_tokens: 10_000, cache_write_tokens: 300, audio_tokens: 0, video_tokens: 0 },
  completion_tokens_details: { reasoning_tokens: 20, audio_tokens: 0 },
  cost: 0.0029365,
  is_byok: false,
  cost_details: {
    upstream_inference_cost: null,
    upstream_inference_prompt_cost: 0.0026365,
    upstream_inference_completions_cost: 0.0003,
  },
};

test("OpenRouter chat usage: reads and writes come out of prompt_tokens, reasoning out of completion_tokens", () => {
  assert.deepEqual(toBuckets(openrouterChat), {
    input: 39, output: 40, reasoning: 20, cacheRead: 10_000, cacheWrite: 300,
  });
  const c = t.estimateCost({ modelId: "anthropic/claude-haiku-4.5", usage: openrouterChat });
  close(c.totalUSD, (39 * 1 + 40 * 5 + 20 * 5 + 10_000 * 0.1 + 300 * 1.25) / 1e6);
  assert.deepEqual(c.reported, { source: "usage", totalUSD: 0.0029365, byok: false });
});

test("OpenRouter chat usage: TTL split of cache writes", () => {
  const u = {
    prompt_tokens: 5_000,
    completion_tokens: 10,
    prompt_tokens_details: {
      cached_tokens: 0,
      cache_write_tokens: 4_000,
      cache_write_tokens_details: { ttl_12h_tokens: 3_000, ttl_30m_tokens: 1_000 },
    },
  };
  assert.deepEqual(toBuckets(u), {
    input: 1_000, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 4_000, cacheWrite12h: 3_000,
  });
  // 30m writes at the write price, 12h at 2.5x input
  close(t.estimateCost({ modelId: "openai:gpt-6", usage: u }).cacheWriteUSD, (1_000 * 2.5 + 3_000 * 5) / 1e6);
});

test("OpenRouter BYOK: upstream cost is reported apart from what OpenRouter charged", () => {
  const u = { ...openrouterChat, cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0.0041 } };
  assert.deepEqual(reportedCost(u), { source: "usage", totalUSD: 0, upstreamUSD: 0.0041, byok: true });
});

test("AI SDK usage from @openrouter/ai-sdk-provider: noCache still holds the writes", () => {
  // computeTokenUsage sets noCache to prompt_tokens - cached_tokens, so writes are in it too.
  const usage = {
    inputTokens: 1_200,
    inputTokenDetails: { noCacheTokens: 1_000, cacheReadTokens: 200, cacheWriteTokens: 300 },
    outputTokens: 50,
    outputTokenDetails: { textTokens: 40, reasoningTokens: 10 },
    totalTokens: 1_250,
    raw: {
      prompt_tokens: 1_200,
      completion_tokens: 50,
      prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 },
      completion_tokens_details: { reasoning_tokens: 10 },
      cost: 0.00095,
    },
  };
  assert.deepEqual(toBuckets(usage), {
    input: 700, output: 40, reasoning: 10, cacheRead: 200, cacheWrite: 300,
  });
  // the raw usage's cost is found through usage.raw
  const c = t.estimateCost({ modelId: "anthropic/claude-haiku-4.5", usage });
  assert.deepEqual(c.reported, { source: "usage", totalUSD: 0.00095 });
  // a provider whose noCache already leaves writes out is unchanged
  const ok = { ...usage, inputTokenDetails: { noCacheTokens: 700, cacheReadTokens: 200, cacheWriteTokens: 300 } };
  assert.equal(toBuckets(ok).input, 700);
  // a total that leaves cache out is taken as is
  assert.equal(toBuckets({ inputTokens: 100, inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 0 } }).input, 100);
});

test("providerMetadata.openrouter: usage shape and reported cost", () => {
  const providerMetadata = {
    openrouter: {
      provider: "Anthropic",
      usage: {
        promptTokens: 2_000,
        promptTokensDetails: { cachedTokens: 1_500 },
        completionTokens: 100,
        completionTokensDetails: { reasoningTokens: 30 },
        totalTokens: 2_100,
        cost: 0.00123,
        costDetails: { upstreamInferenceCost: 0.0019 },
        isByok: true,
      },
    },
  };
  assert.deepEqual(toBuckets(providerMetadata.openrouter.usage), {
    input: 500, output: 70, reasoning: 30, cacheRead: 1_500, cacheWrite: 0,
  });
  const c = t.estimateCost({ modelId: "anthropic/claude-haiku-4.5", usage: { inputTokens: 2_000 }, providerMetadata });
  assert.deepEqual(c.reported, {
    source: "openrouter", totalUSD: 0.00123, upstreamUSD: 0.0019, byok: true, provider: "Anthropic",
  });
  assert.equal(c.pricedAs, undefined);
});

test("AI SDK 4 usage (promptTokens, completionTokens)", () => {
  assert.deepEqual(toBuckets({ promptTokens: 100, completionTokens: 20, totalTokens: 120 }), {
    input: 100, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0,
  });
});

// providerMetadata.gateway as AI Gateway returns it (string costs, routing details).
const gateway = (finalProvider, resolvedProviderApiModelId, credentialType = "system") => ({
  gateway: {
    routing: {
      originalModelId: "anthropic/claude-haiku-4.5",
      resolvedProvider: finalProvider,
      resolvedProviderApiModelId,
      fallbacksAvailable: ["bedrock", "vertexAnthropic"],
      canonicalSlug: "anthropic/claude-haiku-4.5",
      finalProvider,
      modelAttemptCount: 1,
      modelAttempts: [
        {
          modelId: `${finalProvider}:${resolvedProviderApiModelId}`,
          canonicalSlug: "anthropic/claude-haiku-4.5",
          success: true,
          providerAttemptCount: 1,
          providerAttempts: [
            { provider: finalProvider, providerApiModelId: resolvedProviderApiModelId, credentialType, success: true, statusCode: 200 },
          ],
        },
      ],
      totalProviderAttemptCount: 1,
    },
    cost: "0.000087",
    marketCost: "0.000087",
    inferenceCost: "0.000087",
    inputInferenceCost: "0.000022",
    outputInferenceCost: "0.000065",
    generationId: "gen_01TEST",
  },
});

const sdkUsage = {
  inputTokens: 22,
  inputTokenDetails: { noCacheTokens: 22, cacheReadTokens: 0, cacheWriteTokens: 0 },
  outputTokens: 13,
  outputTokenDetails: { textTokens: 13, reasoningTokens: 0 },
  totalTokens: 35,
};

test("AI Gateway: reported cost and routing, priced at the provider that served the call", () => {
  const direct = t.estimateCost({
    modelId: "anthropic/claude-haiku-4.5",
    usage: sdkUsage,
    providerMetadata: gateway("anthropic", "claude-haiku-4-5-20251001"),
  });
  close(direct.totalUSD, (22 * 1 + 13 * 5) / 1e6);
  assert.equal(direct.pricedAs, undefined);
  assert.deepEqual(direct.reported, {
    source: "gateway",
    totalUSD: 0.000087,
    marketUSD: 0.000087,
    byok: false,
    provider: "anthropic",
    providerModelId: "claude-haiku-4-5-20251001",
    generationId: "gen_01TEST",
  });

  const bedrock = t.estimateCost({
    modelId: "anthropic/claude-haiku-4.5",
    usage: sdkUsage,
    providerMetadata: gateway("bedrock", "us.anthropic.claude-haiku-4-5-20251001-v1:0", "byok"),
  });
  assert.equal(bedrock.pricedAs, "amazon-bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0");
  close(bedrock.totalUSD, (22 * 1.1 + 13 * 5.5) / 1e6);
  assert.equal(bedrock.reported.byok, true);

  const vertex = t.estimateCost({
    modelId: "anthropic/claude-haiku-4.5",
    usage: sdkUsage,
    providerMetadata: gateway("vertexAnthropic", "claude-haiku-4-5@20251001"),
  });
  assert.equal(vertex.pricedAs, "google-vertex-anthropic:claude-haiku-4-5@20251001");

  // getUsage and getTokenCosts carry the same fields
  const u = t.getUsage({
    modelId: "anthropic/claude-haiku-4.5",
    usage: sdkUsage,
    providerMetadata: gateway("bedrock", "us.anthropic.claude-haiku-4-5-20251001-v1:0"),
  });
  assert.equal(u.costUSD.pricedAs, "amazon-bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0");
  assert.equal(u.costUSD.reported.totalUSD, 0.000087);
  close(u.costUSD.inputTokenUSD, (22 * 1.1) / 1e6);
});

test("AI Gateway: unknown served model keeps the requested model; unknown model still reports", () => {
  const c = t.estimateCost({
    modelId: "anthropic/claude-haiku-4.5",
    usage: sdkUsage,
    providerMetadata: gateway("novita", "some-other-id"),
  });
  assert.equal(c.pricedAs, undefined);
  close(c.totalUSD, (22 * 1 + 13 * 5) / 1e6);
  // a served provider that only has the model under another provider is not used either
  const d = t.estimateCost({ modelId: "anthropic/claude-haiku-4.5", usage: sdkUsage, providerMetadata: gateway("bedrock", "claude-haiku-4-5") });
  assert.equal(d.pricedAs, undefined);

  const unknown = t.estimateCost({ modelId: "nobody/nothing", usage: sdkUsage, providerMetadata: gateway("anthropic", "x") });
  assert.equal(unknown.totalUSD, undefined);
  assert.equal(unknown.reported.totalUSD, 0.000087);
});

test("reported costs: precedence, bad values, nothing to report", () => {
  const both = { ...gateway("anthropic", "claude-haiku-4-5"), openrouter: { usage: { cost: 9 } } };
  assert.equal(reportedCost(openrouterChat, both).source, "gateway");
  assert.equal(reportedCost(openrouterChat, { openrouter: { usage: { cost: 1 } } }).source, "openrouter");
  // gateway metadata with no cost falls through to the usage figure
  assert.equal(reportedCost(openrouterChat, { gateway: { routing: { finalProvider: "anthropic" } } }).source, "usage");
  assert.equal(reportedCost({ input: 1 }), undefined);
  assert.equal(reportedCost({ is_byok: true }), undefined);
  assert.equal(reportedCost({ cost: "abc" }), undefined);
  assert.equal(reportedCost({ cost: -1 }), undefined);
  assert.equal(reportedCost(null, null), undefined);
  assert.deepEqual(reportedCost({ cost: "0.5", market_cost: 0.4 }), { source: "usage", totalUSD: 0.5, marketUSD: 0.4 });
  assert.equal(reportedCost({ cost: "0x10" }), undefined);
  assert.equal(reportedCost({ cost: "1e-5" }).totalUSD, 1e-5);
  // camelCase OpenRouter usage passed as usage
  assert.deepEqual(reportedCost({ promptTokens: 1, completionTokens: 1, cost: 0.01, isByok: true, costDetails: { upstreamInferenceCost: 0.02 } }), {
    source: "usage", totalUSD: 0.01, upstreamUSD: 0.02, byok: true,
  });
  // raw is read one level deep only
  const loop = { inputTokens: 1 };
  loop.raw = loop;
  assert.equal(reportedCost(loop), undefined);
  assert.deepEqual(reportedFromMain(openrouterChat), reportedCost(openrouterChat));
  // no reported key when there is nothing to report
  assert.equal("reported" in t.estimateCost({ modelId: "openai:gpt-6", usage: { input: 1 } }), false);
});

test("lookup: OpenRouter routing suffixes; :free stays its own entry", () => {
  assert.equal(lookupModel(catalog, "openrouter/acme/m-1:nitro")?.limits.context, 1);
  assert.equal(lookupModel(catalog, "acme/m-1:floor")?.limits.context, 1);
  assert.equal(lookupModel(catalog, "acme/m-1:exacto")?.limits.context, 1);
  assert.equal(lookupModel(catalog, "acme/m-1:online")?.limits.context, 1);
  assert.equal(lookupModel(catalog, "acme/m-1:free")?.limits.context, 2);
  assert.equal(lookupModel(catalog, "acme/m-2:free"), undefined);
  assert.equal(lookupModel(catalog, "acme/m-2:batch"), undefined);
});

test("lookupInProvider: no fallback to other providers; AI Gateway routing names", () => {
  assert.equal(lookupInProvider(catalog, "bedrock", "claude-haiku-4-5"), undefined);
  assert.equal(lookupInProvider(catalog, "anthropic", "claude-haiku-4-5-20251001")?.id, "anthropic:claude-haiku-4-5");
  assert.equal(lookupInProvider(catalog, "vertex", "claude-haiku-4-5@20251001")?.provider, "google-vertex-anthropic");
  assert.equal(lookupInProvider(catalog, "vertexAnthropic", "claude-haiku-4-5@20251001")?.provider, "google-vertex-anthropic");
  assert.equal(lookupInProvider(catalog, "nope", "claude-haiku-4-5"), undefined);
  assert.equal(lookupInProvider(catalog, undefined, "x"), undefined);
});

test("bundled data: routing suffixes resolve", () => {
  const m = listFirstOpenRouter();
  if (!m) return;
  assert.equal(getModel(`openrouter/${m}:nitro`)?.id, `openrouter:${m}`);
});

function listFirstOpenRouter() {
  // any plain OpenRouter id from the bundled data
  for (const id of ["meta-llama/llama-3.3-70b-instruct", "openai/gpt-oss-120b", "anthropic/claude-haiku-4.5"]) {
    if (getModel(`openrouter:${id}`)?.provider === "openrouter") return id;
  }
  return undefined;
}
