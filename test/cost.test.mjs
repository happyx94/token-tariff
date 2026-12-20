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

test("OpenAI responses usage", () => {
  const b = toBuckets({
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 250 },
    output_tokens: 600,
    output_tokens_details: { reasoning_tokens: 500 },
  });
  assert.deepEqual(b, { input: 750, output: 100, reasoning: 500, cacheRead: 250, cacheWrite: 0 });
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
