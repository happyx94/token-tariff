import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, createTariff, toBuckets, fromModelsDev } from "../dist/core.js";

// Fixed prices so the math tests don't move when the bundled data refreshes.
const catalog = createCatalog([
  {
    provider: "acme",
    model: "chat-1",
    name: "Chat 1",
    limits: { context: 200_000, output: 8_000 },
    pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    provider: "acme",
    model: "think-1",
    limits: { context: 1_000_000, input: 900_000, output: 100_000 },
    pricing: {
      input: 2,
      output: 10,
      reasoning: 20,
      tiers: [{ above: 200_000, input: 4, output: 15, cacheRead: 0.4 }],
    },
  },
  { provider: "acme", model: "plain-1", limits: { context: 32_000 }, pricing: { input: 1, output: 2 } },
  { provider: "acme", model: "free-1", limits: { context: 8_000 }, pricing: { input: 0, output: 0 } },
  { provider: "acme", model: "nopricing-1", limits: { context: 8_000 } },
]);
const t = createTariff(catalog);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);

test("explicit buckets are additive", () => {
  const c = t.estimateCost({
    modelId: "acme:chat-1",
    usage: { input: 1_000_000, output: 1_000_000, cacheReads: 1_000_000, cacheWrites: 1_000_000 },
  });
  close(c.inputUSD, 3);
  close(c.outputUSD, 15);
  close(c.cacheReadUSD, 0.3);
  close(c.cacheWriteUSD, 3.75);
  close(c.reasoningUSD, 0);
  close(c.totalUSD, 22.05);
});

test("positional form matches object form", () => {
  const a = t.estimateCost("acme:chat-1", { input: 1000, output: 500 });
  const b = t.estimateCost({ modelId: "acme:chat-1", usage: { input: 1000, output: 500 } });
  assert.deepEqual(a, b);
  close(a.totalUSD, (1000 * 3 + 500 * 15) / 1e6);
});

test("reasoning uses the reasoning price when listed, else output", () => {
  const r1 = t.estimateCost({ modelId: "acme:think-1", usage: { reasoningTokens: 1_000_000 } });
  close(r1.reasoningUSD, 20);
  close(r1.totalUSD, 20);
  const r2 = t.estimateCost({ modelId: "acme:chat-1", usage: { reasoningTokens: 1_000_000 } });
  close(r2.reasoningUSD, 15);
});

test("cache falls back to input price when no cache price is listed", () => {
  const c = t.estimateCost({ modelId: "acme:plain-1", usage: { cacheReads: 1_000_000, cacheWrites: 1_000_000 } });
  close(c.cacheReadUSD, 1);
  close(c.cacheWriteUSD, 1);
});

test("AI SDK usage (v6+ details): cached and reasoning tokens are not double counted", () => {
  const usage = {
    inputTokens: 10_000,
    inputTokenDetails: { noCacheTokens: 2_000, cacheReadTokens: 7_000, cacheWriteTokens: 1_000 },
    outputTokens: 3_000,
    outputTokenDetails: { textTokens: 1_000, reasoningTokens: 2_000 },
    totalTokens: 13_000,
  };
  assert.deepEqual(toBuckets(usage), { input: 2_000, output: 1_000, reasoning: 2_000, cacheRead: 7_000, cacheWrite: 1_000 });
  const c = t.estimateCost({ modelId: "acme:chat-1", usage });
  close(c.totalUSD, (2_000 * 3 + 1_000 * 15 + 2_000 * 15 + 7_000 * 0.3 + 1_000 * 3.75) / 1e6);
});

test("AI SDK v5 usage (cachedInputTokens, reasoningTokens)", () => {
  const b = toBuckets({ inputTokens: 1000, outputTokens: 500, reasoningTokens: 200, cachedInputTokens: 600, totalTokens: 1500 });
  assert.deepEqual(b, { input: 400, output: 300, reasoning: 200, cacheRead: 600, cacheWrite: 0 });
});

test("AI SDK v5 usage where the cache count exceeds inputTokens is additive", () => {
  const b = toBuckets({ inputTokens: 50, outputTokens: 10, cachedInputTokens: 5000 });
  assert.deepEqual(b, { input: 50, output: 10, reasoning: 0, cacheRead: 5000, cacheWrite: 0 });
});

test("OpenAI chat usage", () => {
  const b = toBuckets({
    prompt_tokens: 1000,
    completion_tokens: 400,
    prompt_tokens_details: { cached_tokens: 800 },
    completion_tokens_details: { reasoning_tokens: 100 },
  });
  assert.deepEqual(b, { input: 200, output: 300, reasoning: 100, cacheRead: 800, cacheWrite: 0 });
});

test("xAI chat usage: reasoning is counted apart from completion_tokens", () => {
  // Example response in xAI's API reference.
  const usage = {
    prompt_tokens: 32,
    completion_tokens: 9,
    total_tokens: 135,
    prompt_tokens_details: { text_tokens: 32, audio_tokens: 0, image_tokens: 0, cached_tokens: 6 },
    completion_tokens_details: { reasoning_tokens: 94, audio_tokens: 0, accepted_prediction_tokens: 0, rejected_prediction_tokens: 0 },
  };
  assert.deepEqual(toBuckets(usage), { input: 26, output: 9, reasoning: 94, cacheRead: 6, cacheWrite: 0 });
  // Also when there is less reasoning than visible output.
  const long = { prompt_tokens: 100, completion_tokens: 500, total_tokens: 800, completion_tokens_details: { reasoning_tokens: 200 } };
  assert.deepEqual(toBuckets(long), { input: 100, output: 500, reasoning: 200, cacheRead: 0, cacheWrite: 0 });
  // OpenAI's total_tokens is prompt plus completion, so its reasoning stays inside completion_tokens.
  assert.deepEqual(toBuckets({ ...long, total_tokens: 600 }), { input: 100, output: 300, reasoning: 200, cacheRead: 0, cacheWrite: 0 });
  // Without total_tokens, reasoning is taken as part of completion_tokens.
  const { total_tokens, ...noTotal } = long;
  assert.deepEqual(toBuckets(noTotal), { input: 100, output: 300, reasoning: 200, cacheRead: 0, cacheWrite: 0 });
  // No reasoning: both readings agree.
  assert.deepEqual(toBuckets({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }), { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
});

test("Z.ai GLM chat usage: cache hits and reasoning are inside prompt and completion tokens", () => {
  // Z.ai reports cache hits in prompt_tokens_details.cached_tokens (context caching guide) and
  // bills no cache writes. Thinking models add completion_tokens_details.reasoning_tokens.
  const cached = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 } };
  assert.deepEqual(toBuckets(cached), { input: 80, output: 50, reasoning: 0, cacheRead: 20, cacheWrite: 0 });
  // A GLM-5.3 Flash response: total_tokens is prompt + completion, so the reasoning is part of completion_tokens.
  const thinking = {
    prompt_tokens: 24,
    completion_tokens: 40,
    total_tokens: 64,
    prompt_tokens_details: { cached_tokens: 0 },
    reasoning_tokens: 31,
    completion_tokens_details: { reasoning_tokens: 31 },
  };
  assert.deepEqual(toBuckets(thinking), { input: 24, output: 9, reasoning: 31, cacheRead: 0, cacheWrite: 0 });
});

test("OpenAI responses usage", () => {
  const b = toBuckets({
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 250 },
    output_tokens: 600,
    output_tokens_details: { reasoning_tokens: 500 },
  });
  assert.deepEqual(b, { input: 750, output: 100, reasoning: 500, cacheRead: 250, cacheWrite: 0 });
});

test("DashScope usage: cache counts in prompt_tokens_details are part of input_tokens", () => {
  // Example response in Alibaba's context cache docs.
  const image = {
    input_tokens: 1062,
    output_tokens: 23,
    total_tokens: 1085,
    input_tokens_details: { text_tokens: 36, image_tokens: 1026 },
    output_tokens_details: { reasoning_tokens: 19 },
    image_tokens: 1026,
    prompt_tokens_details: { cached_tokens: 1024 },
  };
  assert.deepEqual(toBuckets(image), { input: 38, output: 4, reasoning: 19, cacheRead: 1024, cacheWrite: 0 });
  // The other details are optional. Input counts from the explicit cache example: a write, then a read.
  const text = { input_tokens: 1808, output_tokens: 3, total_tokens: 1811 };
  const write = { ...text, prompt_tokens_details: { cached_tokens: 0, cache_creation_input_tokens: 1779 } };
  const read = { ...text, prompt_tokens_details: { cached_tokens: 1779, cache_creation_input_tokens: 0 } };
  assert.deepEqual(toBuckets(write), { input: 29, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 1779 });
  assert.deepEqual(toBuckets(read), { input: 29, output: 3, reasoning: 0, cacheRead: 1779, cacheWrite: 0 });
  // Alibaba's Anthropic-compatible API repeats the reads there, and its input_tokens leaves them out.
  const anthropic = {
    input_tokens: 38,
    output_tokens: 37,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 1024,
    prompt_tokens_details: { cached_tokens: 1024 },
  };
  assert.deepEqual(toBuckets(anthropic), { input: 38, output: 37, reasoning: 0, cacheRead: 1024, cacheWrite: 0 });
});

test("Alibaba chat usage: cache_creation_input_tokens are cache writes inside prompt_tokens", () => {
  // Input counts from the billing example in Alibaba's context cache docs: 1,722 read, 420 written, 24 neither.
  const details = {
    cached_tokens: 1722,
    cache_creation: { ephemeral_5m_input_tokens: 420 },
    cache_creation_input_tokens: 420,
    cache_type: "ephemeral",
  };
  const usage = { prompt_tokens: 2166, completion_tokens: 3, total_tokens: 2169, prompt_tokens_details: details };
  const want = { input: 24, output: 3, reasoning: 0, cacheRead: 1722, cacheWrite: 420 };
  assert.deepEqual(toBuckets(usage), want);
  // Qwen4 repeats the same count as cache_write_tokens.
  assert.deepEqual(toBuckets({ ...usage, prompt_tokens_details: { ...details, cache_write_tokens: 420 } }), want);
  // cache_write_tokens wins when both are sent, so the writes are never counted twice.
  const both = { ...usage, prompt_tokens_details: { ...details, cache_write_tokens: 400 } };
  assert.deepEqual(toBuckets(both), { ...want, input: 44, cacheWrite: 400 });
});

test("Anthropic usage: cache tokens are separate from input_tokens", () => {
  const b = toBuckets({ input_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 70 });
  assert.deepEqual(b, { input: 50, output: 70, reasoning: 0, cacheRead: 1000, cacheWrite: 200 });
});

test("Gemini usage: thoughts billed as reasoning, cached content inside prompt", () => {
  const b = toBuckets({ promptTokenCount: 1000, cachedContentTokenCount: 400, candidatesTokenCount: 100, thoughtsTokenCount: 300 });
  assert.deepEqual(b, { input: 600, output: 100, reasoning: 300, cacheRead: 400, cacheWrite: 0 });
});

test("bad numbers are ignored", () => {
  assert.deepEqual(toBuckets({ input: -5, output: Number.NaN, cacheReads: "7" }), {
    input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0,
  });
  assert.deepEqual(toBuckets(undefined), { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
});

test("long-context tier applies once prompt tokens pass the threshold", () => {
  const below = t.estimateCost({ modelId: "acme:think-1", usage: { input: 200_000, output: 1000 } });
  close(below.inputUSD, 0.4);
  close(below.outputUSD, 0.01);
  const above = t.estimateCost({ modelId: "acme:think-1", usage: { input: 150_000, cacheReads: 60_000, output: 1000 } });
  close(above.inputUSD, 0.6);
  close(above.cacheReadUSD, 0.024);
  close(above.outputUSD, 0.015);
  // Tier has no reasoning price, base reasoning price still applies.
  const r = t.estimateCost({ modelId: "acme:think-1", usage: { input: 300_000, reasoningTokens: 1_000_000 } });
  close(r.reasoningUSD, 20);
});

test("free models cost zero, unpriced and unknown models return {}", () => {
  const free = t.estimateCost({ modelId: "acme:free-1", usage: { input: 10, output: 10 } });
  assert.equal(free.totalUSD, 0);
  assert.deepEqual(t.estimateCost({ modelId: "acme:nopricing-1", usage: { input: 10 } }), {});
  assert.deepEqual(t.estimateCost({ modelId: "nope:nothing", usage: { input: 10 } }), {});
  const u = t.getUsage({ modelId: "nope:nothing", usage: { input: 10 } });
  assert.equal(u.costUSD.totalUSD, undefined);
  assert.equal(u.context.combinedMax, undefined);
});

test("getUsage / getTokenCosts / getContext keep tokenlens field names", () => {
  const u = t.getUsage({ modelId: "acme:chat-1", usage: { input: 1_000_000, output: 0 } });
  close(u.costUSD.totalUSD, 3);
  close(u.costUSD.inputTokenUSD, 3);
  assert.deepEqual(u.context, {
    inputMax: undefined, outputMax: 8000, combinedMax: 200000, totalMax: 200000,
    maxInput: undefined, maxOutput: 8000, maxTotal: 200000,
  });
  const tc = t.getTokenCosts("acme:chat-1", { cacheReads: 1_000_000 });
  close(tc.cacheReadsUSD, 0.3);
  close(tc.cacheReadUSD, 0.3);
  assert.equal(t.getContext("acme:think-1").maxInput, 900_000);
  assert.deepEqual(t.getContextWindow("acme:chat-1"), { outputMax: 8000, combinedMax: 200000, totalMax: 200000 });
  assert.deepEqual(t.getContextWindow("nope"), {});
});

test("context helpers", () => {
  const usage = { input: 150_000, output: 20_000 };
  const rc = t.remainingContext({ modelId: "acme:chat-1", usage, reserveOutput: 10_000 });
  assert.equal(rc.remainingCombined, 20_000);
  close(rc.percentUsed, 0.9);
  assert.equal(t.shouldCompact({ modelId: "acme:chat-1", usage, reserveOutput: 10_000 }), true);
  assert.equal(t.contextHealth({ modelId: "acme:chat-1", usage: { input: 155_000 } }).status, "warn");
  assert.equal(t.contextHealth({ modelId: "acme:chat-1", usage: { input: 10 } }).status, "ok");
  assert.equal(t.fitsContext({ modelId: "acme:chat-1", tokens: 190_000, reserveOutput: 10_000 }), true);
  assert.equal(t.fitsContext({ modelId: "acme:chat-1", tokens: 190_001, reserveOutput: 10_000 }), false);
  assert.equal(t.fitsContext({ modelId: "nope", tokens: 1 }), false);
  assert.equal(t.tokensToCompact({ modelId: "acme:chat-1", usage }), 170_000 - 120_000);
  close(t.percentRemaining({ modelId: "acme:chat-1", usage: { input: 50_000 } }), 0.75);
  // Cache tokens take up context too.
  const withCache = t.remainingContext({ modelId: "acme:chat-1", usage: { input: 10_000, cacheReads: 90_000 } });
  close(withCache.percentUsed, 0.5);
  // Unknown model: treated as full, like tokenlens.
  assert.equal(t.remainingContext({ modelId: "nope", usage }).percentUsed, 1);
});

test("models.dev catalogs work as `providers` / `catalog` overrides", () => {
  const md = {
    custom: {
      id: "custom",
      models: {
        "m-1": { name: "M1", limit: { context: 1000, output: 100 }, cost: { input: 1, output: 2, context_over_200k: { input: 5 } } },
      },
    },
  };
  const bare = createTariff();
  assert.equal(bare.getModel("custom:m-1"), undefined);
  close(bare.getUsage({ modelId: "custom:m-1", usage: { input: 100_000 }, providers: md }).costUSD.totalUSD, 0.1);
  // over 200k prompt tokens: context_over_200k price
  close(bare.estimateCost({ modelId: "custom:m-1", usage: { input: 1_000_000 }, providers: md }).totalUSD, 5);
  close(bare.estimateCost({ modelId: "m-1", usage: { output: 1_000_000 }, catalog: md }).totalUSD, 2);
  // single provider entry
  assert.equal(bare.getModel("m-1", { providers: md.custom })?.limits.context, 1000);
  const tier = fromModelsDev(md).providers.custom["m-1"].pricing.tiers;
  assert.deepEqual(tier, [{ above: 200000, input: 5 }]);
});

// Cache writes by lifetime. acme:chat-1 is input 3, cacheWrite 3.75 (1.25x).
test("Anthropic usage: 1h cache writes cost 2x input, 5m writes the cacheWrite price", () => {
  const usage = {
    input_tokens: 10,
    output_tokens: 5,
    cache_creation_input_tokens: 3_000_000,
    cache_creation: { ephemeral_5m_input_tokens: 2_000_000, ephemeral_1h_input_tokens: 1_000_000 },
  };
  assert.deepEqual(toBuckets(usage), {
    input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 3_000_000, cacheWrite1h: 1_000_000,
  });
  close(t.estimateCost({ modelId: "acme:chat-1", usage }).cacheWriteUSD, 2 * 3.75 + 6);
  // cache_creation without the total still counts
  const b = toBuckets({ input_tokens: 0, output_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 40 } });
  assert.equal(b.cacheWrite, 40);
  assert.equal(b.cacheWrite1h, 40);
  // zero 1h writes leave the bucket shape alone
  const z = toBuckets({ input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 0 } });
  assert.deepEqual(z, { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 5 });
});

test("OpenAI responses usage: cache writes are part of input_tokens, 12h writes cost 2.5x", () => {
  const usage = {
    input_tokens: 12_000,
    input_tokens_details: {
      cached_tokens: 4_000,
      cache_write_tokens: 7_000,
      cache_write_tokens_details: { ttl_30m_tokens: 3_000, ttl_12h_tokens: 4_000 },
    },
    output_tokens: 100,
    output_tokens_details: { reasoning_tokens: 0 },
  };
  assert.deepEqual(toBuckets(usage), {
    input: 1_000, output: 100, reasoning: 0, cacheRead: 4_000, cacheWrite: 7_000, cacheWrite12h: 4_000,
  });
  const c = t.estimateCost({ modelId: "acme:chat-1", usage });
  close(c.inputUSD, (1_000 * 3) / 1e6);
  close(c.cacheWriteUSD, (3_000 * 3.75 + 4_000 * 7.5) / 1e6);
});

test("OpenAI chat usage: cache_write_tokens come out of prompt_tokens", () => {
  const b = toBuckets({
    prompt_tokens: 5_000,
    prompt_tokens_details: { cached_tokens: 1_000, cache_write_tokens: 3_000 },
    completion_tokens: 10,
  });
  assert.deepEqual(b, { input: 1_000, output: 10, reasoning: 0, cacheRead: 1_000, cacheWrite: 3_000 });
});

test("Bedrock Converse usage: cache tokens are separate from inputTokens", () => {
  const usage = {
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 1_620,
    cacheReadInputTokens: 500,
    cacheWriteInputTokens: 1_000,
    cacheDetails: [{ ttl: "1h", inputTokens: 600 }, { ttl: "5m", inputTokens: 400 }],
  };
  assert.deepEqual(toBuckets(usage), {
    input: 100, output: 20, reasoning: 0, cacheRead: 500, cacheWrite: 1_000, cacheWrite1h: 600,
  });
  const plain = toBuckets({ inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 });
  assert.deepEqual(plain, { input: 100, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
  // the normalized prompt count includes the cache tokens
  assert.equal(t.getUsage({ modelId: "acme:chat-1", usage }).context.maxTotal, 200_000);
});

test("Gemini usage: tool-use prompt tokens are billed as input", () => {
  const b = toBuckets({ promptTokenCount: 1000, cachedContentTokenCount: 400, toolUsePromptTokenCount: 250, candidatesTokenCount: 10 });
  assert.deepEqual(b, { input: 850, output: 10, reasoning: 0, cacheRead: 400, cacheWrite: 0 });
});

test("explicit long-lived writes are part of cacheWrites; prices can be set per model", () => {
  const cat = createCatalog([
    { provider: "x", model: "m", limits: {}, pricing: { input: 1, output: 1, cacheWrite: 1.25, cacheWrite1h: 3, cacheWrite12h: 4 } },
    { provider: "x", model: "tiered", limits: {}, pricing: { input: 1, output: 1, tiers: [{ above: 100, input: 10 }] } },
    { provider: "x", model: "noinput", limits: {}, pricing: { output: 1 } },
  ]);
  const tt = createTariff(cat);
  const usage = { cacheWrites: 4_000_000, cacheWrites1h: 1_000_000, cacheWrites12h: 1_000_000 };
  close(tt.estimateCost({ modelId: "x:m", usage }).cacheWriteUSD, 2 * 1.25 + 3 + 4);
  // only the long bucket given: total follows it
  assert.equal(toBuckets({ cacheWrite1h: 7 }).cacheWrite, 7);
  // the multiplier follows the active tier's input price
  close(tt.estimateCost({ modelId: "x:tiered", usage: { cacheWrites1h: 1_000_000 } }).cacheWriteUSD, 20);
  // no input price, no cache price: no number, same as before
  assert.equal(tt.estimateCost({ modelId: "x:noinput", usage: { cacheWrites1h: 10 } }).cacheWriteUSD, undefined);
  assert.equal(tt.estimateCost({ modelId: "x:noinput", usage: { cacheWrites: 10 } }).cacheWriteUSD, undefined);
});

test("breakdownTokens and normalizeUsage count long-lived writes once", async () => {
  const { breakdownTokens, normalizeUsage } = await import("../dist/core.js");
  const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 } };
  assert.equal(breakdownTokens(usage).cacheWrites, 100);
  assert.equal(normalizeUsage(usage).input, 110);
});

test("12h writes on a model with no write price cost the input price; tiers apply to 1h writes", () => {
  const cat = createCatalog([
    { provider: "o", model: "old", limits: {}, pricing: { input: 2, output: 8, cacheRead: 0.5 } },
    { provider: "a", model: "h", limits: {}, pricing: { input: 0.1, output: 0.5, cacheWrite: 0.125, tiers: [{ above: 100_000, input: 0.5, cacheWrite: 0.625 }] } },
    { provider: "x", model: "nowrite", limits: {}, pricing: { output: 1, cacheWrite: 3.75 } },
  ]);
  const tt = createTariff(cat);
  const oai = {
    input_tokens: 1_000_000,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 1_000_000, cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 1_000_000 } },
    output_tokens: 0,
    output_tokens_details: {},
  };
  close(tt.estimateCost({ modelId: "o:old", usage: oai }).cacheWriteUSD, 2);
  const small = { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 50_000, cache_creation: { ephemeral_1h_input_tokens: 50_000 } };
  close(tt.estimateCost({ modelId: "a:h", usage: small }).cacheWriteUSD, (50_000 * 0.2) / 1e6);
  const big = { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 200_000, cache_creation: { ephemeral_1h_input_tokens: 200_000 } };
  close(tt.estimateCost({ modelId: "a:h", usage: big }).cacheWriteUSD, (200_000 * 1) / 1e6);
  // no input price: long writes fall back to the cacheWrite price instead of $0
  close(tt.estimateCost({ modelId: "x:nowrite", usage: { cacheWrites1h: 1_000_000 } }).cacheWriteUSD, 3.75);
});

test("breakdownTokens reports the long-lived part of cache writes", async () => {
  const { breakdownTokens } = await import("../dist/core.js");
  const a = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 } };
  assert.deepEqual(breakdownTokens(a), {
    input: 10, output: 5, total: 315, cacheReads: 0, cacheWrites: 300, cacheWrites1h: 100, reasoningTokens: 0,
  });
  const o = {
    input_tokens: 1_000,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 600, cache_write_tokens_details: { ttl_30m_tokens: 200, ttl_12h_tokens: 400 } },
    output_tokens: 0,
    output_tokens_details: {},
  };
  assert.equal(breakdownTokens(o).cacheWrites12h, 400);
  assert.equal("cacheWrites1h" in breakdownTokens(o), false);
  // no long-lived writes: same shape as before
  assert.deepEqual(Object.keys(breakdownTokens({ input: 1, cacheWrites: 5 })).sort(), [
    "cacheReads", "cacheWrites", "input", "output", "reasoningTokens", "total",
  ]);
  // the output can be fed back in and prices the same
  const tt = createTariff(createCatalog([{ provider: "x", model: "m", limits: {}, pricing: { input: 1, output: 1, cacheWrite: 1.25 } }]));
  const back = breakdownTokens(a);
  close(tt.estimateCost({ modelId: "x:m", usage: back }).totalUSD, tt.estimateCost({ modelId: "x:m", usage: a }).totalUSD);
});

test("AI SDK usage: the cache lifetime split comes from usage.raw", () => {
  // @ai-sdk/anthropic: inputTokens is the full prompt, raw is Anthropic's own usage.
  const anthropic = {
    inputTokens: 3_000_010,
    inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 3_000_000 },
    outputTokens: 5,
    outputTokenDetails: { textTokens: 5, reasoningTokens: undefined },
    totalTokens: 3_000_015,
    raw: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 3_000_000,
      cache_creation: { ephemeral_5m_input_tokens: 2_000_000, ephemeral_1h_input_tokens: 1_000_000 },
    },
  };
  assert.deepEqual(toBuckets(anthropic), {
    input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 3_000_000, cacheWrite1h: 1_000_000,
  });
  close(t.estimateCost({ modelId: "acme:chat-1", usage: anthropic }).cacheWriteUSD, 2 * 3.75 + 6);
  // same usage without raw (multi-step totals drop it): every write at the short price
  const { raw, ...noRaw } = anthropic;
  close(t.estimateCost({ modelId: "acme:chat-1", usage: noRaw }).cacheWriteUSD, 3 * 3.75);

  // @ai-sdk/openai responses: raw is the responses usage object
  const openai = {
    inputTokens: 12_000,
    inputTokenDetails: { noCacheTokens: 1_000, cacheReadTokens: 4_000, cacheWriteTokens: 7_000 },
    outputTokens: 100,
    outputTokenDetails: { textTokens: 100, reasoningTokens: 0 },
    raw: {
      input_tokens: 12_000,
      input_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 7_000, cache_write_tokens_details: { ttl_30m_tokens: 3_000, ttl_12h_tokens: 4_000 } },
      output_tokens: 100,
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
  assert.equal(toBuckets(openai).cacheWrite12h, 4_000);
  assert.equal(toBuckets(openai).input, 1_000);

  // @ai-sdk/amazon-bedrock: raw is the Converse usage
  const bedrock = {
    inputTokens: 1_600,
    inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 1_000 },
    outputTokens: 20,
    outputTokenDetails: { textTokens: 20 },
    raw: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 500, cacheWriteInputTokens: 1_000, cacheDetails: [{ ttl: "1h", inputTokens: 600 }] },
  };
  assert.equal(toBuckets(bedrock).cacheWrite1h, 600);

  // the SDK totals stay in charge: raw can't add writes the SDK didn't report
  const capped = { ...anthropic, inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 500_000 } };
  assert.equal(toBuckets(capped).cacheWrite, 500_000);
  assert.equal(toBuckets(capped).cacheWrite1h, 500_000);
  // junk or nested raw is ignored
  assert.equal(toBuckets({ ...noRaw, raw: "x" }).cacheWrite1h, undefined);
  assert.equal(toBuckets({ ...noRaw, raw: { ...noRaw, raw: anthropic.raw } }).cacheWrite1h, undefined);
});

test("Anthropic usage with thinking token details keeps its cache tokens", () => {
  const raw = {
    input_tokens: 10,
    output_tokens: 50,
    output_tokens_details: { thinking_tokens: 20 },
    cache_read_input_tokens: 7,
    cache_creation_input_tokens: 300,
    cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
  };
  assert.deepEqual(toBuckets(raw), { input: 10, output: 50, reasoning: 0, cacheRead: 7, cacheWrite: 300, cacheWrite1h: 100 });
  const sdk = {
    inputTokens: 317,
    inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 7, cacheWriteTokens: 300 },
    outputTokens: 50,
    outputTokenDetails: { textTokens: 30, reasoningTokens: 20 },
    raw,
  };
  assert.equal(toBuckets(sdk).cacheWrite1h, 100);
  // OpenAI responses usage without input details still goes to the responses branch
  assert.equal(toBuckets({ input_tokens: 5, output_tokens: 9, output_tokens_details: { reasoning_tokens: 4 } }).reasoning, 4);
});

test("AI SDK raw in shapes with no lifetime split changes nothing", () => {
  const base = {
    inputTokens: 1_000,
    inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 500 },
    outputTokens: 10,
    outputTokenDetails: { textTokens: 10 },
  };
  const chat = { prompt_tokens: 1_000, prompt_tokens_details: { cached_tokens: 300, cache_write_tokens: 500 }, completion_tokens: 10 };
  const gemini = { promptTokenCount: 1_000, cachedContentTokenCount: 300, candidatesTokenCount: 10 };
  assert.deepEqual(toBuckets({ ...base, raw: chat }), toBuckets(base));
  assert.deepEqual(toBuckets({ ...base, raw: gemini }), toBuckets(base));
  // 1h and 12h together never add up to more than the SDK's write total
  const both = toBuckets({ ...base, inputTokenDetails: { ...base.inputTokenDetails, cacheWriteTokens: 10 }, raw: { cacheWrites: 10, cacheWrites1h: 8, cacheWrites12h: 8 } });
  assert.equal(both.cacheWrite1h, 8);
  assert.equal(both.cacheWrite12h, 2);
});
