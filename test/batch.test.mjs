import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, createTariff, costFor, BATCH_FACTORS, XAI_BATCH_MODELS, BEDROCK_CLAUDE_BATCH_MODELS, VERTEX_CLAUDE_BATCH_MODELS, AZURE_OPENAI_BATCH_MODELS, ALIBABA_BATCH_MODELS, MOONSHOT_BATCH_MODELS } from "../dist/core.js";
import * as bundled from "../dist/index.js";

// Fixed prices so the math doesn't move when the bundled data refreshes.
const catalog = createCatalog([
  {
    provider: "openai",
    model: "gpt-x",
    limits: { context: 1_000_000 },
    pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ above: 5_000_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] },
    modes: { flex: { serviceTier: "flex", pricing: { input: 1, output: 5, cacheRead: 0.05 } } },
  },
  {
    provider: "anthropic",
    model: "claude-x",
    limits: { context: 200_000 },
    pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    modes: { fast: { pricing: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 } } },
  },
  {
    provider: "google",
    model: "gemini-x",
    limits: { context: 1_000_000 },
    pricing: { input: 1.5, output: 7.5, cacheRead: 0.075, inputAudio: 3 },
  },
  { provider: "acme", model: "plain", limits: { context: 8_000 }, pricing: { input: 1, output: 2 } },
  { provider: "openai", model: "unpriced", limits: { context: 8_000 } },
]);
const t = createTariff(catalog);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const M = 1_000_000;

test("OpenAI: every price halved, cache reads and writes included", () => {
  const usage = { input: M, output: M, cacheReads: M, cacheWrites: M };
  const c = t.estimateCost({ modelId: "openai:gpt-x", usage, batch: true });
  close(c.inputUSD, 1);
  close(c.outputUSD, 5);
  close(c.cacheReadUSD, 0.05);
  close(c.cacheWriteUSD, 1.25);
  close(c.totalUSD, 7.3);
  assert.equal(c.batch, true);
  assert.equal(c.mode, undefined);
});

test("OpenAI: the long-context tier is halved too", () => {
  const c = t.estimateCost({ modelId: "openai:gpt-x", usage: { input: 6_000_000, output: 0 }, batch: true });
  close(c.inputUSD, (6_000_000 * 4 * 0.5) / M);
});

test("Anthropic: halved, 1h cache writes too", () => {
  const usage = { input: M, output: M, cacheReads: M, cacheWrites: 2 * M, cacheWrites1h: M };
  const list = t.estimateCost({ modelId: "anthropic:claude-x", usage });
  const c = t.estimateCost({ modelId: "anthropic:claude-x", usage, batch: true });
  close(c.cacheWriteUSD, list.cacheWriteUSD / 2);
  close(c.cacheReadUSD, 0.1);
  close(c.totalUSD, list.totalUSD / 2);
});

test("Google: every price halved, cache hits too", () => {
  const usage = { input: M, output: M, cacheReads: M };
  const c = t.estimateCost({ modelId: "google:gemini-x", usage, batch: true });
  close(c.inputUSD, 0.75);
  close(c.outputUSD, 3.75);
  close(c.cacheReadUSD, 0.0375);
  close(c.totalUSD, 0.75 + 3.75 + 0.0375);
});

test("Google: cache reads keep the standard price where the discounts don't stack", () => {
  // Google's pricing page lists the batch cache price "Same as Standard" for these, and Gemini 2.x
  // cache hits take precedence over the batch discount. Input and output are still halved.
  const pricing = { input: 2, output: 12, cacheRead: 0.2, tiers: [{ above: 3_000_000, input: 4, output: 18, cacheRead: 0.4 }] };
  const ids = ["gemini-3.1-pro-preview", "gemini-3.1-pro-preview-customtools", "gemini-3-flash-preview", "gemini-pro-latest", "gemini-2.5-flash-lite", "gemini-2.5-pro", "gemini-2.0-flash"];
  const c = createCatalog(ids.map((model) => ({ provider: "google", model, limits: {}, pricing })));
  const tt = createTariff(c);
  for (const id of ids) {
    const r = tt.estimateCost({ modelId: `google:${id}`, usage: { input: M, output: M, cacheReads: M }, batch: true });
    close(r.inputUSD, 1);
    close(r.outputUSD, 6);
    close(r.cacheReadUSD, 0.2);
    close(r.totalUSD, 7.2);
    assert.equal(r.batch, true);
  }
  // Matched without regard to case, on the model itself (costFor).
  const odd = { provider: "google", model: "Gemini-2.5-Flash", limits: {}, pricing };
  close(costFor(odd, { cacheReads: M }, { batch: true }).cacheReadUSD, 0.2);
  const prefixed = { provider: "google", model: "models/gemini-3-flash-preview", limits: {}, pricing };
  close(costFor(prefixed, { cacheReads: M }, { batch: true }).cacheReadUSD, 0.2);
  // The long-context cache price isn't halved either.
  const big = tt.estimateCost({ modelId: "google:gemini-3.1-pro-preview", usage: { input: 3 * M, output: 0, cacheReads: M }, batch: true });
  close(big.cacheReadUSD, 0.4);
  close(big.inputUSD, 6);
});

test("Google: Gemini 3 and later halve cache reads; other providers aren't matched by name", () => {
  const pricing = { input: 1.5, output: 7.5, cacheRead: 0.15 };
  const c = createCatalog([
    { provider: "google", model: "gemini-3.8-flash", limits: {}, pricing },
    { provider: "google", model: "gemini-4-hydrogen", limits: {}, pricing },
    { provider: "google", model: "gemini-3.1-flash-lite", limits: {}, pricing },
    { provider: "google", model: "gemini-20-flash", limits: {}, pricing },
    { provider: "openai", model: "gemini-2.5-pro", limits: {}, pricing },
  ]);
  const tt = createTariff(c);
  for (const id of ["google:gemini-3.8-flash", "google:gemini-4-hydrogen", "google:gemini-3.1-flash-lite", "google:gemini-20-flash", "openai:gemini-2.5-pro"]) {
    close(tt.estimateCost({ modelId: id, usage: { cacheReads: M }, batch: true }).cacheReadUSD, 0.075);
  }
  // Without batch nothing changes.
  close(tt.estimateCost({ modelId: "google:gemini-3.8-flash", usage: { cacheReads: M } }).cacheReadUSD, 0.15);
});

test("Google: with no cache price listed, batch cache reads are halved like input", () => {
  const m = { provider: "google", model: "gemini-2.5-flash-image", limits: {}, pricing: { input: 0.3, output: 2.5 } };
  const r = costFor(m, { input: M, cacheReads: M }, { batch: true });
  close(r.inputUSD, 0.15);
  close(r.cacheReadUSD, 0.15);
});

test("bundled data: gemini-2.5-flash-lite batch cache reads match Google's batch table", () => {
  const r = bundled.estimateCost({ modelId: "google:gemini-2.5-flash-lite", usage: { input: M, output: M, cacheReads: M }, batch: true });
  if (r.totalUSD === undefined) return; // model left the bundled data
  const list = bundled.estimateCost({ modelId: "google:gemini-2.5-flash-lite", usage: { cacheReads: M } });
  close(r.cacheReadUSD, list.cacheReadUSD);
});

test("Google: audio input halved, and still part of the input figure", () => {
  const usage = {
    promptTokenCount: 1000,
    promptTokensDetails: [
      { modality: "TEXT", tokenCount: 500 },
      { modality: "AUDIO", tokenCount: 500 },
    ],
    candidatesTokenCount: 0,
  };
  const list = t.estimateCost({ modelId: "google:gemini-x", usage });
  const c = t.estimateCost({ modelId: "google:gemini-x", usage, batch: true });
  close(c.inputAudioUSD, list.inputAudioUSD / 2);
  close(c.inputUSD, list.inputUSD / 2);
});

test("provider with no batch rule: { batch: true } and no total", () => {
  assert.deepEqual(t.estimateCost({ modelId: "acme:plain", usage: { input: M }, batch: true }), { batch: true });
});

test("batch with a mode isn't sold: no total", () => {
  assert.deepEqual(t.estimateCost({ modelId: "anthropic:claude-x", usage: { input: M }, batch: true, mode: "fast" }), {
    mode: "fast",
    batch: true,
  });
  assert.deepEqual(t.estimateCost({ modelId: "openai:gpt-x", usage: { input: M }, batch: true, serviceTier: "flex" }), {
    mode: "flex",
    batch: true,
  });
});

test("batch with a mode or tier the model doesn't list fails closed", () => {
  assert.deepEqual(t.estimateCost({ modelId: "google:gemini-x", usage: { input: M }, batch: true, mode: "fast" }), { batch: true });
  assert.deepEqual(t.estimateCost({ modelId: "google:gemini-x", usage: { input: M }, batch: true, serviceTier: "priority" }), {
    batch: true,
  });
});

test("provider names from Object.prototype aren't batch factors", () => {
  const odd = { provider: "constructor", model: "m", limits: {}, pricing: { input: 1, output: 1 } };
  assert.deepEqual(costFor(odd, { input: M }, { batch: true }), { batch: true });
  assert.ok(Object.isFrozen(BATCH_FACTORS));
});

test("a model priced only in a mode still fails closed on a provider with no factor", () => {
  const c = createCatalog([{ provider: "acme", model: "modal", limits: {}, modes: { fast: { pricing: { input: 3, output: 3 } } } }]);
  const r = createTariff(c).estimateCost({ modelId: "acme:modal", usage: { input: M }, batch: true, mode: "fast" });
  assert.deepEqual(r, { mode: "fast", batch: true });
});

test("batch with the default tier is priced", () => {
  const c = t.estimateCost({ modelId: "openai:gpt-x", usage: { input: M }, batch: true, serviceTier: "default" });
  close(c.totalUSD, 1);
});

test("batch ignores a service tier in provider metadata", () => {
  const providerMetadata = { openai: { serviceTier: "flex" } };
  const c = t.estimateCost({ modelId: "openai:gpt-x", usage: { input: M }, providerMetadata, batch: true });
  assert.equal(c.mode, undefined);
  close(c.totalUSD, 1);
});

test("batch: false and unknown or unpriced models behave as before", () => {
  const c = t.estimateCost({ modelId: "openai:gpt-x", usage: { input: M }, batch: false });
  close(c.totalUSD, 2);
  assert.equal(c.batch, undefined);
  assert.deepEqual(t.estimateCost({ modelId: "nope:none", usage: { input: M }, batch: true }), {});
  assert.deepEqual(t.estimateCost({ modelId: "openai:unpriced", usage: { input: M }, batch: true }), {});
});

test("getUsage, getTokenCosts and steps take batch", () => {
  close(t.getUsage({ modelId: "openai:gpt-x", usage: { input: M }, batch: true }).costUSD.totalUSD, 1);
  close(t.getTokenCosts({ modelId: "openai:gpt-x", usage: { input: M }, batch: true }).totalUSD, 1);
  const steps = [
    { usage: { inputTokens: M, outputTokens: 0 }, model: { provider: "openai", modelId: "gpt-x" } },
    { usage: { inputTokens: M, outputTokens: 0 }, model: { provider: "anthropic", modelId: "claude-x" } },
  ];
  const r = t.estimateStepsCost(steps, { batch: true });
  close(r.totalUSD, 1 + 2);
  const tracker = t.createStepCostTracker({ batch: true });
  tracker.add(steps[0]);
  close(tracker.total().totalUSD, 1);
});

test("costFor and BATCH_FACTORS in core", () => {
  const m = catalog.providers.openai["gpt-x"];
  close(costFor(m, { input: M }, { batch: true }).totalUSD, 1);
  assert.deepEqual(Object.keys(BATCH_FACTORS).sort(), ["anthropic", "google", "groq", "mistral", "openai", "scaleway"]);
  assert.equal(BATCH_FACTORS.openai, 0.5);
});

test("bundled data: a real OpenAI model costs half in a batch", () => {
  const id = bundled.listModels("openai").find((m) => m.pricing?.input && m.pricing?.output && !m.pricing.tiers)?.id;
  assert.ok(id);
  const usage = { input: 10_000, output: 2_000 };
  const list = bundled.estimateCost({ modelId: id, usage });
  const b = bundled.estimateCost({ modelId: id, usage, batch: true });
  close(b.totalUSD, list.totalUSD / 2);
});

// azure, amazon-bedrock and google-vertex are known here but don't list gpt-x, claude-x or gemini-x, so lookups
// fall back to the first-party entry.
function listAll(c) {
  return Object.values(c.providers).flatMap((models) => Object.values(models));
}
const routed = createCatalog([
  ...listAll(catalog),
  { provider: "azure", model: "other", limits: {}, pricing: { input: 1, output: 1 } },
  { provider: "amazon-bedrock", model: "other", limits: {}, pricing: { input: 1, output: 1 } },
  { provider: "google-vertex", model: "other", limits: {}, pricing: { input: 1, output: 1 } },
  { provider: "vercel", model: "openai/gpt-x", limits: {}, pricing: { input: 2, output: 10 } },
]);
const rt = createTariff(routed);
const usage = { input: M };

test("an id that names another provider and falls back to the first-party entry isn't batch priced", () => {
  assert.equal(rt.getModel("azure:gpt-x")?.provider, "openai");
  assert.deepEqual(rt.estimateCost({ modelId: "azure:gpt-x", usage, batch: true }), { batch: true });
  assert.deepEqual(rt.estimateCost({ modelId: "bedrock/claude-x", usage, batch: true }), { batch: true });
  assert.deepEqual(rt.estimateCost({ modelId: "vertex/gemini-x", usage, batch: true }), { batch: true });
  assert.deepEqual(rt.estimateCost({ modelId: "azure:gpt-x", usage, batch: true, serviceTier: "flex" }), {
    mode: "flex",
    batch: true,
  });
  assert.deepEqual(rt.getUsage({ modelId: "bedrock/claude-x", usage, batch: true }).costUSD, { batch: true });
  assert.equal(rt.getTokenCosts({ modelId: "bedrock/claude-x", usage, batch: true }).totalUSD, undefined);
  // Without batch the fallback still gets the list price.
  close(rt.estimateCost({ modelId: "azure:gpt-x", usage }).totalUSD, 2);
  close(rt.estimateCost({ modelId: "gpt-x", provider: "azure", usage }).totalUSD, 2);
});

test("the provider option counts as the provider the call ran on", () => {
  assert.deepEqual(rt.estimateCost({ modelId: "gpt-x", provider: "azure", usage, batch: true }), { batch: true });
  assert.deepEqual(rt.estimateCost({ modelId: "claude-x", provider: "bedrock.converse", usage, batch: true }), { batch: true });
  // Also when the catalog doesn't list the provider at all.
  assert.deepEqual(t.estimateCost({ modelId: "gpt-x", provider: "azure", usage, batch: true }), { batch: true });
  assert.deepEqual(t.estimateCost({ modelId: "claude-x", provider: "aws-bedrock", usage, batch: true }), { batch: true });
  // A provider name we don't know could be a proxy with its own prices, so no guess either.
  assert.deepEqual(rt.estimateCost({ modelId: "gpt-x", provider: "my-proxy", usage, batch: true }), { batch: true });
  // AI SDK provider strings and aliases for the first party still get the batch price.
  close(rt.estimateCost({ modelId: "gpt-x", provider: "openai.responses", usage, batch: true }).totalUSD, 1);
  close(rt.estimateCost({ modelId: "gemini-x", provider: "google.generative-ai", usage, batch: true }).totalUSD, 0.75);
  close(rt.estimateCost({ modelId: "gemini-x", provider: "gemini", usage, batch: true }).totalUSD, 0.75);
  close(rt.estimateCost({ modelId: "claude-x", provider: "anthropic.messages", usage, batch: true }).totalUSD, 2);
});

test("a bare Vertex snapshot id isn't priced as the first party", () => {
  assert.equal(rt.getModel("claude-x@20260101")?.provider, "anthropic");
  assert.deepEqual(rt.estimateCost({ modelId: "claude-x@20260101", usage, batch: true }), { batch: true });
});

test("steps that ran on another provider aren't batch priced", () => {
  const steps = [
    { usage: { inputTokens: M, outputTokens: 0 }, model: { provider: "azure.chat", modelId: "prod-deploy" } },
    { usage: { inputTokens: M, outputTokens: 0 }, model: { provider: "openai.responses", modelId: "gpt-x" } },
  ];
  const r = rt.estimateStepsCost(steps, { modelId: "gpt-x", batch: true });
  assert.equal(r.steps[0].totalUSD, undefined);
  assert.equal(r.steps[0].batch, true);
  close(r.steps[1].totalUSD, 1);
  assert.deepEqual(r.unpriced, [r.steps[0].step]);
});

test("steps read the provider from a model id prefix", () => {
  const step = (model, response) => ({ usage: { inputTokens: M, outputTokens: 0 }, ...(model ? { model } : {}), ...(response ? { response } : {}) });
  // AI SDK 6 step with no provider but a prefixed id.
  assert.equal(rt.estimateStepsCost([step({ modelId: "bedrock/claude-x" })], { batch: true }).totalUSD, undefined);
  // AI SDK 4/5 step with only a response id, and the prefix on the fallback id.
  assert.equal(rt.estimateStepsCost([step(undefined, { modelId: "gemini-x" })], { modelId: "vertex/gemini-x", batch: true }).totalUSD, undefined);
  assert.equal(rt.estimateStepsCost([step(undefined, {})], { modelId: "bedrock/claude-x", batch: true }).totalUSD, undefined);
  const tracker = rt.createStepCostTracker({ modelId: "vertex/gemini-x", batch: true });
  tracker.add(step(undefined, { modelId: "gemini-x" }));
  assert.equal(tracker.total().totalUSD, undefined);
  // First-party prefixes keep the batch price.
  close(rt.estimateStepsCost([step({ modelId: "openai/gpt-x" })], { batch: true }).totalUSD, 1);
});

test("an AI Gateway route decides which provider served a batch call", () => {
  const route = (finalProvider, model) => ({ gateway: { routing: { finalProvider, resolvedProviderApiModelId: model } } });
  // Routed to OpenAI: priced as OpenAI whether or not the gateway lists the model.
  const a = rt.estimateCost({ modelId: "openai/gpt-x", provider: "gateway", usage, batch: true, providerMetadata: route("openai", "gpt-x") });
  close(a.totalUSD, 1);
  const b = rt.estimateCost({ modelId: "openai/gpt-x-new", provider: "gateway", usage, batch: true, providerMetadata: route("openai", "gpt-x-new") });
  assert.equal(b.totalUSD, undefined);
  const c = rt.estimateCost({ modelId: "gpt-x", provider: "gateway", usage, batch: true, providerMetadata: route("openai", "gpt-x") });
  close(c.totalUSD, 1);
  // Routed to Bedrock with a model id the catalog doesn't have: no total, not the first-party batch price.
  const d = rt.estimateCost({ modelId: "anthropic/claude-x", usage, batch: true, providerMetadata: route("bedrock", "us.claude-x-v1:0") });
  assert.deepEqual(d, { batch: true });
});

test("a gateway's reported cost survives the collapse", () => {
  const providerMetadata = { gateway: { cost: "1.23" } };
  const r = rt.estimateCost({ modelId: "bedrock/claude-x", usage, batch: true, providerMetadata });
  assert.equal(r.totalUSD, undefined);
  assert.equal(r.batch, true);
  assert.equal(r.reported?.totalUSD, 1.23);
});

test("bundled data: Bedrock and Vertex ids that fall back to the first party give no total", () => {
  const bedrock = bundled
    .listModels("anthropic")
    .map((x) => `bedrock/${x.model}`)
    .find((x) => bundled.getModel(x)?.provider === "anthropic" && bundled.getModel(x)?.pricing?.input);
  assert.ok(bedrock);
  assert.deepEqual(bundled.estimateCost({ modelId: bedrock, usage, batch: true }), { batch: true });
  const vertex = bundled
    .listModels("google")
    .map((x) => `vertex/${x.model}`)
    .find((x) => bundled.getModel(x)?.provider === "google" && bundled.getModel(x)?.pricing?.input);
  if (vertex) assert.deepEqual(bundled.estimateCost({ modelId: vertex, usage, batch: true }), { batch: true });
});

test("Mistral: every price halved, cache reads included", () => {
  const m = { provider: "mistral", model: "mistral-x", limits: {}, pricing: { input: 0.7, output: 2.1, cacheRead: 0.07 } };
  const r = costFor(m, { input: M, output: M, cacheReads: M }, { batch: true });
  close(r.inputUSD, 0.35);
  close(r.outputUSD, 1.05);
  close(r.cacheReadUSD, 0.035);
  close(r.totalUSD, 1.435);
  assert.equal(r.batch, true);
  assert.equal(BATCH_FACTORS.mistral, 0.5);
});

test("Vertex: Gemini text models halved, with Google's cache rules", () => {
  const pricing = { input: 1.5, output: 9, cacheRead: 0.15, inputAudio: 3 };
  const at = (model) => ({ provider: "google-vertex", model, limits: {}, pricing });
  const usage = { input: M, output: M, cacheReads: M };
  const r = costFor(at("gemini-3.5-flash"), usage, { batch: true });
  close(r.inputUSD, 0.75);
  close(r.outputUSD, 4.5);
  close(r.cacheReadUSD, 0.075);
  assert.equal(r.batch, true);
  // Gemini 2.x: the cache discount wins, no stacking, past the long-context tier too.
  close(costFor(at("gemini-2.5-flash"), usage, { batch: true }).cacheReadUSD, 0.15);
  const tiered = { provider: "google-vertex", model: "gemini-2.5-pro", limits: {}, pricing: { input: 1.25, output: 10, cacheRead: 0.125, tiers: [{ above: 200_000, input: 2.5, output: 15, cacheRead: 0.25 }] } };
  const long = costFor(tiered, { input: 300_000, cacheReads: 100_000 }, { batch: true });
  close(long.inputUSD, (300_000 * 2.5 * 0.5) / M);
  close(long.cacheReadUSD, (100_000 * 0.25) / M);
  // Vertex doesn't say for these: no total with cache reads, priced without them.
  assert.deepEqual(costFor(at("gemini-3.1-pro-preview"), usage, { batch: true }), { batch: true });
  close(costFor(at("gemini-3.1-pro-preview"), { input: M, output: M }, { batch: true }).totalUSD, 5.25);
  // No batch price for cache writes on Vertex.
  assert.deepEqual(costFor(at("gemini-3.5-flash"), { input: M, cacheWrites: M }, { batch: true }), { batch: true });
  // Audio input halved too.
  close(costFor(at("gemini-3.5-flash"), { input: M, inputAudio: M }, { batch: true }).inputAudioUSD, 1.5);
  assert.equal(BATCH_FACTORS["google-vertex"], undefined);
});

test("Vertex: image, embedding, partner models and Claude without a batch price aren't batch priced", () => {
  const pricing = { input: 1, output: 2 };
  for (const model of ["claude-opus-5-5@default", "claude-opus-4-1@20250805", "gemini-3.1-flash-image", "gemini-embedding-001", "gemini-nano-banana-2.1", "meta/llama-4-scout-17b-16e-instruct-maas", "mistral-medium-3"]) {
    assert.deepEqual(costFor({ provider: "google-vertex", model, limits: {}, pricing }, { input: M }, { batch: true }), { batch: true }, model);
  }
  assert.deepEqual(costFor({ provider: "google-vertex-anthropic", model: "claude-x", limits: {}, pricing }, { input: M }, { batch: true }), { batch: true });
  assert.deepEqual(costFor({ provider: "amazon-bedrock", model: "mistral.x", limits: {}, pricing }, { input: M }, { batch: true }), { batch: true });
});

// AWS price list for Bedrock (AmazonBedrockFoundationModels, us-east-1, published 2026-12-22): batch input
// and output at half the on-demand price, global and regional, and no batch cache prices.
test("Bedrock: Claude batch prices from the AWS price list", () => {
  const at = (model, input, output) => ({ provider: "amazon-bedrock", model, limits: {}, pricing: { input, output, cacheRead: input / 10, cacheWrite: input * 1.25 } });
  const usage = { input: M, output: M };
  // Sonnet 4.6 global: $3 / $15 on demand, $1.50 / $7.50 batch.
  const g = costFor(at("global.anthropic.claude-sonnet-4-6", 3, 15), usage, { batch: true });
  close(g.inputUSD, 1.5);
  close(g.outputUSD, 7.5);
  assert.equal(g.batch, true);
  // Sonnet 4.6 regional: $3.30 / $16.50 on demand, $1.65 / $8.25 batch.
  close(costFor(at("us.anthropic.claude-sonnet-4-6", 3.3, 16.5), usage, { batch: true }).totalUSD, 9.9);
  // Haiku 4.5 global $0.50 / $2.50, Opus 5 regional $2.75 / $13.75, Opus 5.6 global $2 / $10, Sonnet 5.6 regional $1.10 / $5.50.
  close(costFor(at("global.anthropic.claude-haiku-4-5-20251001-v1:0", 1, 5), usage, { batch: true }).totalUSD, 3);
  close(costFor(at("anthropic.claude-opus-5", 5.5, 27.5), usage, { batch: true }).totalUSD, 16.5);
  close(costFor(at("global.anthropic.claude-opus-5-6", 4, 20), usage, { batch: true }).totalUSD, 12);
  close(costFor(at("eu.anthropic.claude-sonnet-5-6", 2.2, 11), usage, { batch: true }).totalUSD, 6.6);
  close(costFor(at("eu.anthropic.claude-opus-4-6-v1", 5.5, 27.5), { reasoning: M }, { batch: true }).totalUSD, 13.75);
  // No batch cache price on Bedrock: no total with cache reads or writes.
  const sonnet = at("global.anthropic.claude-sonnet-4-6", 3, 15);
  assert.deepEqual(costFor(sonnet, { input: M, cacheReads: M }, { batch: true }), { batch: true });
  assert.deepEqual(costFor(sonnet, { input: M, cacheWrites: M }, { batch: true }), { batch: true });
  // No batch price past a long-context tier.
  const tiered = { provider: "amazon-bedrock", model: "global.anthropic.claude-sonnet-4-5-20250929-v1:0", limits: {}, pricing: { input: 3, output: 15, tiers: [{ above: 200_000, input: 6, output: 22.5 }] } };
  assert.deepEqual(costFor(tiered, { input: 300_000 }, { batch: true }), { batch: true });
  close(costFor(tiered, { input: 100_000 }, { batch: true }).totalUSD, 0.15);
  // No batch SKU for these on Bedrock.
  for (const model of ["global.anthropic.claude-opus-5-5", "us.anthropic.claude-opus-4-8", "anthropic.claude-opus-4-7", "global.anthropic.claude-sonnet-5-5", "us.anthropic.claude-sonnet-5", "us.anthropic.claude-haiku-5-5", "global.anthropic.claude-fable-5-2", "us.anthropic.claude-opus-4-1-20250805-v1:0"]) {
    assert.deepEqual(costFor(at(model, 4, 20), usage, { batch: true }), { batch: true }, model);
  }
  assert.ok(BEDROCK_CLAUDE_BATCH_MODELS.has("claude-opus-5"));
  assert.ok(!BEDROCK_CLAUDE_BATCH_MODELS.has("claude-opus-5-5"));
  // A region multiplier still stacks on the batch price.
  const ruled = { ...sonnet, pricing: { ...sonnet.pricing, multipliers: [{ when: { not: { region: { equals: "global" } } }, factor: { text: 1.1 } }] } };
  close(costFor(ruled, usage, { batch: true, region: "us" }).totalUSD, 9.9);
});

// Google's partner model pricing page (cloud.google.com/model-garden/partner-models/pricing, read 2027-01-02).
test("Vertex: Claude batch prices from Google's partner model pricing page", () => {
  const at = (model, pricing, provider = "google-vertex") => ({ provider, model, limits: {}, pricing });
  const sonnet46 = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 };
  // Sonnet 4.6: batch $1.50 / $7.50, 5m batch cache write $1.875, 1h $3, batch cache hit $0.15.
  const r = costFor(at("claude-sonnet-4-6@default", sonnet46), { input: M, output: M, cacheReads: M, cacheWrites: 2 * M, cacheWrites1h: M }, { batch: true });
  close(r.inputUSD, 1.5);
  close(r.outputUSD, 7.5);
  close(r.cacheReadUSD, 0.15);
  close(r.cacheWriteUSD, 1.875 + 3);
  assert.equal(r.batch, true);
  // Opus 5.6 on google-vertex-anthropic: batch $2 / $10, batch cache hit $0.10.
  close(costFor(at("claude-opus-5-6@default", { input: 4, output: 20, cacheRead: 0.2 }, "google-vertex-anthropic"), { input: M, output: M, cacheReads: M }, { batch: true }).totalUSD, 12.1);
  // Haiku 4.5 (@date id): $0.50 / $2.50.
  close(costFor(at("claude-haiku-4-5@20251001", { input: 1, output: 5 }), { input: M, output: M }, { batch: true }).totalUSD, 3);
  // Haiku 5.5 up to 100K input tokens: $0.05 / $0.25. No batch price listed above 100K.
  const haiku = at("claude-haiku-5-5@default", { input: 0.1, output: 0.5, tiers: [{ above: 100_000, input: 0.5, output: 2.5 }] });
  close(costFor(haiku, { input: 50_000, output: 10_000 }, { batch: true }).totalUSD, (50_000 * 0.05 + 10_000 * 0.25) / M);
  assert.deepEqual(costFor(haiku, { input: 150_000, output: 10_000 }, { batch: true }), { batch: true });
  // Sonnet 5: batch $1 / $5, but no batch cache rows.
  const sonnet5 = at("claude-sonnet-5@default", { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
  close(costFor(sonnet5, { input: M, output: M }, { batch: true }).totalUSD, 6);
  assert.deepEqual(costFor(sonnet5, { input: M, cacheReads: M }, { batch: true }), { batch: true });
  // Opus 5.5: Google lists $2.50 / $12.50, Anthropic's rate card $2 / $10. No total.
  assert.deepEqual(costFor(at("claude-opus-5-5@default", { input: 4, output: 20 }), { input: M }, { batch: true }), { batch: true });
  assert.ok(VERTEX_CLAUDE_BATCH_MODELS.has("claude-fable-5-2"));
  assert.ok(!VERTEX_CLAUDE_BATCH_MODELS.has("claude-opus-5-5"));
  // Regional endpoints cost 10% more, batch included: Sonnet 4.6 regional batch $1.65 / $8.25.
  const ruled = at("claude-sonnet-4-6@default", { ...sonnet46, multipliers: [{ when: { not: { region: { equals: "global" } } }, factor: { text: 1.1 } }] });
  close(costFor(ruled, { input: M, output: M }, { batch: true, region: "us" }).totalUSD, 9.9);
  close(costFor(ruled, { input: M, output: M }, { batch: true, region: "global" }).totalUSD, 9);
});

test("bundled data: Bedrock and Vertex Claude cost half in a batch", () => {
  const usage = { input: M, output: M };
  const ids = [
    "amazon-bedrock:global.anthropic.claude-sonnet-4-6",
    "amazon-bedrock:us.anthropic.claude-opus-4-6-v1",
    "google-vertex:claude-sonnet-5-6@default",
    "google-vertex-anthropic:claude-opus-4-7@default",
  ];
  let priced = 0;
  for (const id of ids) {
    const list = bundled.estimateCost({ modelId: id, usage });
    if (list.totalUSD === undefined) continue;
    close(bundled.estimateCost({ modelId: id, usage, batch: true }).totalUSD, list.totalUSD / 2);
    priced++;
  }
  assert.ok(priced > 0);
});

test("bundled data: Mistral and Vertex Gemini cost half in a batch", () => {
  const usage = { input: M, output: M };
  const ids = [
    ...bundled.listModels({ provider: "mistral" }).map((x) => `mistral:${x.model}`),
    ...bundled.listModels({ provider: "google-vertex" }).filter((x) => /^gemini-3\.5-flash$|^gemini-4-/.test(x.model)).map((x) => `vertex:${x.model}`),
  ];
  let priced = 0;
  for (const id of ids) {
    const list = bundled.estimateCost({ modelId: id, usage });
    if (list.totalUSD === undefined) continue;
    close(bundled.estimateCost({ modelId: id, usage, batch: true }).totalUSD, list.totalUSD / 2);
    priced++;
  }
  assert.ok(priced > 0);
});

test("Groq: half price, and cache reads pay the batch input rate since the discounts don't stack", () => {
  const m = { provider: "groq", model: "openai/gpt-oss-120b", limits: {}, pricing: { input: 0.15, output: 0.6, cacheRead: 0.075 } };
  const r = costFor(m, { input: M, output: M, cacheReads: M }, { batch: true });
  close(r.inputUSD, 0.075);
  close(r.outputUSD, 0.3);
  // Groq: "All batch tokens are billed at the 50% batch rate regardless of cache status."
  close(r.cacheReadUSD, 0.075);
  close(r.totalUSD, 0.45);
  assert.equal(r.batch, true);
  assert.equal(BATCH_FACTORS.groq, 0.5);
});

test("xAI: 20% off the listed models, every token type; other xAI models give no total", () => {
  const pricing = { input: 2, output: 6, cacheRead: 0.5, tiers: [{ above: 200_000, input: 4, output: 12, cacheRead: 1 }] };
  const at = (model) => ({ provider: "xai", model, limits: {}, pricing });
  const K = 100_000;
  const r = costFor(at("grok-4.7"), { input: K, output: K, cacheReads: K, reasoningTokens: K }, { batch: true });
  close(r.inputUSD, 0.16);
  close(r.outputUSD, 0.48);
  close(r.cacheReadUSD, 0.04);
  close(r.reasoningUSD, 0.48);
  assert.equal(r.batch, true);
  // Past the long-context threshold the long-context rates get the same cut.
  close(costFor(at("grok-4.3"), { input: 300_000 }, { batch: true }).inputUSD, (300_000 * 4 * 0.8) / M);
  assert.deepEqual(costFor(at("grok-code-fast-1"), { input: M }, { batch: true }), { batch: true });
  assert.deepEqual(costFor(at("grok-imagine-image"), { input: M }, { batch: true }), { batch: true });
  assert.ok(XAI_BATCH_MODELS.has("grok-4.20-0309-reasoning"));
  assert.equal(BATCH_FACTORS.xai, undefined);
});

test("bundled data: Groq costs half and listed xAI models 80% in a batch", () => {
  const usage = { input: M, output: M };
  let priced = 0;
  for (const x of bundled.listModels({ provider: "groq" })) {
    const list = bundled.estimateCost({ modelId: `groq:${x.model}`, usage });
    if (!list.totalUSD) continue;
    close(bundled.estimateCost({ modelId: `groq:${x.model}`, usage, batch: true }).totalUSD, list.totalUSD / 2);
    priced++;
  }
  for (const model of XAI_BATCH_MODELS) {
    const list = bundled.estimateCost({ modelId: `xai:${model}`, usage });
    if (list.totalUSD === undefined) continue;
    close(bundled.estimateCost({ modelId: `xai:${model}`, usage, batch: true }).totalUSD, list.totalUSD * 0.8);
    priced++;
  }
  assert.ok(priced > 5);
});

// Azure, Alibaba, Moonshot and Scaleway, at their real list prices so the doc numbers can be checked.
const more = createTariff(
  createCatalog([
    { provider: "azure", model: "gpt-5", limits: {}, pricing: { input: 1.25, output: 10, cacheRead: 0.125 } },
    {
      provider: "azure",
      model: "gpt-5.1",
      limits: {},
      pricing: {
        input: 1.25,
        output: 10,
        cacheRead: 0.125,
        multipliers: [
          { factor: { text: 1.1 }, when: { region: { in: ["us", "eu"] } } },
          { factor: { text: 1.2 }, when: { region: { equals: "apac" } } },
        ],
      },
    },
    {
      provider: "azure",
      model: "gpt-5.5",
      limits: {},
      pricing: {
        input: 5,
        output: 30,
        cacheRead: 0.5,
        tiers: [{ above: 272_000, input: 10, output: 45, cacheRead: 1 }],
        multipliers: [
          { factor: { text: 1.1 }, when: { region: { in: ["us", "eu"] } } },
          { factor: { text: 1.2 }, when: { region: { equals: "apac" } } },
        ],
      },
    },
    {
      provider: "azure",
      model: "gpt-5.4",
      limits: {},
      pricing: { input: 2.5, output: 15, cacheRead: 0.25, tiers: [{ above: 272_000, input: 5, output: 22.5, cacheRead: 0.5 }] },
    },
    { provider: "azure", model: "gpt-4.1", limits: {}, pricing: { input: 2, output: 8, cacheRead: 0.5 } },
    { provider: "azure", model: "gpt-5.6-sol", limits: {}, pricing: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 } },
    { provider: "alibaba", model: "qwen3.8-max", limits: {}, pricing: { input: 2, output: 6, cacheRead: 0.25, cacheWrite: 2.5 } },
    { provider: "alibaba", model: "qwen4-max", limits: {}, pricing: { input: 1.413, output: 4.24 } },
    { provider: "alibaba-cn", model: "qwen4-max", limits: {}, pricing: { input: 1.413, output: 4.24 } },
    { provider: "moonshotai", model: "kimi-k3", limits: {}, pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 } },
    { provider: "moonshotai", model: "kimi-k3.2-flash", limits: {}, pricing: { input: 0.3, output: 1.2, cacheRead: 0.006 } },
    { provider: "moonshotai-cn", model: "kimi-k3.1-pro", limits: {}, pricing: { input: 2, output: 10, cacheRead: 0.2 } },
    { provider: "moonshotai", model: "kimi-k2.7-code", limits: {}, pricing: { input: 0.95, output: 4, cacheRead: 0.19 } },
    { provider: "moonshotai", model: "kimi-k2.6", limits: {}, pricing: { input: 0.95, output: 4, cacheRead: 0.16 } },
    { provider: "moonshotai-cn", model: "kimi-k2.6", limits: {}, pricing: { input: 0.95, output: 4, cacheRead: 0.16 } },
    { provider: "alibaba-cn", model: "qwen3.7-max", limits: {}, pricing: { input: 2.5, output: 7.5, cacheRead: 0.5, cacheWrite: 3.125 } },
    { provider: "scaleway", model: "some-model", limits: {}, pricing: { input: 0.9, output: 0.9 } },
  ]),
);

test("Azure: batch meters are half of Global Standard (GPT-5: $0.625 in, $0.0625 cached, $5 out)", () => {
  const c = more.estimateCost({ modelId: "azure:gpt-5", usage: { input: M, output: M, cacheReads: M }, batch: true });
  close(c.inputUSD, 0.625);
  close(c.cacheReadUSD, 0.0625);
  close(c.outputUSD, 5);
  assert.equal(c.batch, true);
});

test("Azure: GPT-5.5 long context batch is $5 in, $0.50 cached, $22.50 out, and data zone adds 10% once", () => {
  const usage = { input: 300_000, output: M, cacheReads: 100_000 };
  const c = more.estimateCost({ modelId: "azure:gpt-5.5", usage, batch: true });
  // 400K prompt tokens, past the 272K threshold.
  close(c.totalUSD, (300_000 * 5 + 100_000 * 0.5 + M * 22.5) / M);
  // Data Zone Batch meter for GPT-5.5 long context input is $5.50: 1.1x the global batch price, not 1.1x twice.
  const dz = more.estimateCost({ modelId: "azure:gpt-5.5", usage: { input: 300_000 }, batch: true, region: "us" });
  close(dz.totalUSD, (300_000 * 5.5) / M);
  assert.equal(dz.multiplier, 1.1);
  // GPT-5.5 has an APAC Data Zone standard meter but no APAC batch meter, so an APAC batch call gives no total.
  assert.deepEqual(more.estimateCost({ modelId: "azure:gpt-5.5", usage: { input: 1000 }, batch: true, region: "apac" }), { batch: true });
  close(more.estimateCost({ modelId: "azure:gpt-5.5", usage: { input: 100_000 }, region: "apac" }).totalUSD, 0.6);
});

test("Azure: GPT-5.1 APAC Data Zone batch meters are $0.75 in, $0.075 cached, $6 out (1.2x global batch)", () => {
  const usage = { input: M, output: M, cacheReads: M };
  const c = more.estimateCost({ modelId: "azure:gpt-5.1", usage, batch: true, region: "apac" });
  close(c.inputUSD, 0.75);
  close(c.cacheReadUSD, 0.075);
  close(c.outputUSD, 6);
  assert.equal(c.multiplier, 1.2);
  // US Data Zone batch: $0.6875 in, $0.06875 cached, $5.50 out. Global batch: $0.625, $0.0625, $5.
  close(more.estimateCost({ modelId: "azure:gpt-5.1", usage, batch: true, region: "us" }).totalUSD, 0.6875 + 0.06875 + 5.5);
  close(more.estimateCost({ modelId: "azure:gpt-5.1", usage, batch: true }).totalUSD, 0.625 + 0.0625 + 5);
  // Outside a batch the APAC Data Zone standard meters are $1.50 in, $0.15 cached, $12 out.
  close(more.estimateCost({ modelId: "azure:gpt-5.1", usage, region: "apac" }).totalUSD, 1.5 + 0.15 + 12);
});

test("Azure: models with no half-price batch cache meter give no total with cache reads", () => {
  // GPT-4.1 batch: $1 in, $4 out, no cached meter. GPT-5.4 batch cached is $0.13, not half of $0.25.
  close(more.estimateCost({ modelId: "azure:gpt-4.1", usage: { input: M, output: M }, batch: true }).totalUSD, 5);
  assert.deepEqual(more.estimateCost({ modelId: "azure:gpt-4.1", usage: { input: M, cacheReads: 1 }, batch: true }), { batch: true });
  close(more.estimateCost({ modelId: "azure:gpt-5.4", usage: { input: 100_000, output: M }, batch: true }).totalUSD, 0.125 + 7.5);
  assert.deepEqual(more.estimateCost({ modelId: "azure:gpt-5.4", usage: { input: 100_000, cacheReads: 1 }, batch: true }), { batch: true });
});

test("Azure: GPT-5.4 has no long context batch meter, and GPT-5.6 no batch meter at all", () => {
  assert.deepEqual(more.estimateCost({ modelId: "azure:gpt-5.4", usage: { input: 300_000 }, batch: true }), { batch: true });
  assert.deepEqual(more.estimateCost({ modelId: "azure:gpt-5.6-sol", usage, batch: true }), { batch: true });
});

test("Alibaba: batch input and output are 50% of real time, and batch has no context cache", () => {
  const c = more.estimateCost({ modelId: "alibaba:qwen3.8-max", usage: { input: M, output: M }, batch: true });
  close(c.inputUSD, 1);
  close(c.outputUSD, 3);
  assert.deepEqual(more.estimateCost({ modelId: "alibaba:qwen3.8-max", usage: { input: M, cacheReads: 1 }, batch: true }), { batch: true });
  assert.deepEqual(more.estimateCost({ modelId: "alibaba:qwen3.8-max", usage: { input: M, cacheWrites: 1 }, batch: true }), { batch: true });
});

test("Alibaba: the model list depends on the region", () => {
  // Qwen4 Max has batch in Beijing (alibaba-cn) but not in Singapore (alibaba).
  assert.deepEqual(more.estimateCost({ modelId: "alibaba:qwen4-max", usage, batch: true }), { batch: true });
  close(more.estimateCost({ modelId: "alibaba-cn:qwen4-max", usage, batch: true }).totalUSD, 1.413 / 2);
  assert.deepEqual(more.estimateCost({ modelId: "alibaba-cn:qwen3.7-max", usage: { input: M, cacheWrites: 1 }, batch: true }), { batch: true });
});

test("Moonshot: Kimi K3 batch is 60% of the standard price, cache hits and writes included", () => {
  const c = more.estimateCost({ modelId: "moonshotai:kimi-k3", usage: { input: M, output: M, cacheReads: M, cacheWrites: M }, batch: true });
  close(c.inputUSD, 1.8);
  close(c.outputUSD, 9);
  close(c.cacheReadUSD, 0.18);
  close(c.cacheWriteUSD, 1.8);
  assert.deepEqual(more.estimateCost({ modelId: "moonshotai:kimi-k3.2-flash", usage, batch: true }), { batch: true });
  // Kimi K3.1 Pro on the China platform: $2 / $10 list, $1.20 / $6 in a batch.
  close(more.estimateCost({ modelId: "moonshotai-cn:kimi-k3.1-pro", usage: { input: M, output: M }, batch: true }).totalUSD, 7.2);
});

test("Moonshot: Kimi K2 batch prices follow the batch page ($0.57 in, $2.40 out, cache hit $0.114 and $0.10)", () => {
  // platform.kimi.ai/docs/pricing/batch, read 2027-01-02.
  const code = more.estimateCost({ modelId: "moonshotai:kimi-k2.7-code", usage: { input: M, output: M, cacheReads: M }, batch: true });
  close(code.inputUSD, 0.57);
  close(code.outputUSD, 2.4);
  close(code.cacheReadUSD, 0.114);
  const k26 = more.estimateCost({ modelId: "moonshotai:kimi-k2.6", usage: { input: M, output: M, cacheReads: M }, batch: true });
  close(k26.inputUSD, 0.57);
  close(k26.outputUSD, 2.4);
  // Listed as $0.10, not 60% of $0.16.
  close(k26.cacheReadUSD, 0.1);
  // The page lists no batch cache write price for the K2 models.
  assert.deepEqual(more.estimateCost({ modelId: "moonshotai:kimi-k2.6", usage: { input: M, cacheWrites: 1 }, batch: true }), { batch: true });
  assert.deepEqual(more.estimateCost({ modelId: "moonshotai:kimi-k2.7-code", usage: { input: M, cacheWrites: 1 }, batch: true }), { batch: true });
  // The China platform gets the 60% factor.
  close(more.estimateCost({ modelId: "moonshotai-cn:kimi-k2.6", usage: { input: M, cacheReads: M }, batch: true }).totalUSD, 0.57 + 0.096);
  // Outside a batch, nothing changes.
  close(more.estimateCost({ modelId: "moonshotai:kimi-k2.6", usage: { input: M, cacheReads: M, cacheWrites: M } }).totalUSD, 0.95 + 0.16 + 0.95);
});

test("Scaleway: Batches API requests are 50% off", () => {
  close(more.estimateCost({ modelId: "scaleway:some-model", usage: { input: M, output: M }, batch: true }).totalUSD, 0.9);
});

test("the new lists are exported", () => {
  assert.ok(AZURE_OPENAI_BATCH_MODELS.has("gpt-5.5"));
  assert.ok(ALIBABA_BATCH_MODELS["alibaba-cn"].has("qwen4-max"));
  assert.equal(ALIBABA_BATCH_MODELS.constructor, undefined);
  assert.ok(MOONSHOT_BATCH_MODELS.has("kimi-k3.1-pro"));
  assert.ok(MOONSHOT_BATCH_MODELS.has("kimi-k2.6"));
  assert.equal(BATCH_FACTORS.scaleway, 0.5);
});

test("bundled data: Azure GPT-5, Alibaba Qwen3.8 Max and Kimi K3 get their batch prices", () => {
  const u = { input: M, output: M };
  for (const [id, k] of [["azure:gpt-5", 0.5], ["alibaba:qwen3.8-max", 0.5], ["moonshotai:kimi-k3", 0.6]]) {
    const list = bundled.estimateCost({ modelId: id, usage: u });
    close(bundled.estimateCost({ modelId: id, usage: u, batch: true }).totalUSD, list.totalUSD * k);
  }
});

test("Gemini 4 cache writes cost 1.25x the tier's input price, except in a batch", () => {
  const g4 = { input: 3, output: 15, cacheRead: 0.15 };
  const c = createCatalog([
    { provider: "google", model: "gemini-4-neon", limits: {}, pricing: g4, modes: { flex: { serviceTier: "flex", pricing: { input: 1.5, output: 7.5, cacheRead: 0.075 } } } },
    { provider: "google", model: "gemini-4-listed", limits: {}, pricing: { ...g4, cacheWrite: 3.3 } },
    { provider: "google", model: "gemini-3.8-flash", limits: {}, pricing: g4 },
    { provider: "google", model: "gemini-helium", limits: {}, pricing: g4 },
    { provider: "google-vertex", model: "gemini-4-neon", limits: {}, pricing: g4 },
    { provider: "google-vertex", model: "gemini-4-hydrogen", limits: {}, pricing: g4 },
    { provider: "google", model: "gemini-4.5-pro", limits: {}, pricing: g4 },
    { provider: "google-vertex", model: "gemini-helium", limits: {}, pricing: g4 },
    { provider: "google-vertex", model: "gemini-4-carbon", limits: {}, pricing: g4 },
    { provider: "openrouter", model: "google/gemini-4-neon", limits: {}, pricing: g4 },
  ]);
  const tt = createTariff(c);
  const w = (modelId, opts = {}) => tt.estimateCost({ modelId, usage: { cacheWrites: M }, ...opts });
  close(w("google:gemini-4-neon").cacheWriteUSD, 3.75);
  // The service tier's own input price is the base.
  close(w("google:gemini-4-neon", { serviceTier: "flex" }).cacheWriteUSD, 1.875);
  // Batch jobs keep free implicit caching: writes cost the batch input price.
  close(w("google:gemini-4-neon", { batch: true }).cacheWriteUSD, 1.5);
  // A listed write price wins.
  close(w("google:gemini-4-listed").cacheWriteUSD, 3.3);
  close(w("google:gemini-4.5-pro").cacheWriteUSD, 3.75);
  // Gemini 3 and earlier don't change; Helium isn't called Gemini 4 on Google's own API.
  close(w("google:gemini-3.8-flash").cacheWriteUSD, 3);
  close(w("google:gemini-helium").cacheWriteUSD, 3);
  // Vertex lists 1.25x for Neon, Hydrogen and Helium, and no write price for Carbon or Argon.
  close(w("google-vertex:gemini-4-neon").cacheWriteUSD, 3.75);
  close(w("google-vertex:gemini-4-hydrogen").cacheWriteUSD, 3.75);
  close(w("google-vertex:gemini-helium").cacheWriteUSD, 3.75);
  close(w("google-vertex:gemini-4-carbon").cacheWriteUSD, 3);
  assert.deepEqual(w("google-vertex:gemini-4-neon", { batch: true }), { batch: true });
  // Other hosts set their own prices.
  close(w("openrouter:google/gemini-4-neon").cacheWriteUSD, 3);
  // Reads are unchanged.
  close(w("google:gemini-4-neon").totalUSD, 3.75);
  close(tt.estimateCost({ modelId: "google:gemini-4-neon", usage: { cacheReads: M } }).cacheReadUSD, 0.15);
});

test("bundled Gemini 4 models price cache writes at 1.25x input", () => {
  const g4 = bundled.listModels({ provider: "google" }).filter((x) => /^gemini-4([.-]|$)/.test(x.model));
  // Skipped if the models leave the bundled data.
  for (const x of g4) {
    const usd = bundled.estimateCost({ modelId: `google:${x.model}`, usage: { cacheWrites: 100_000 } }).cacheWriteUSD;
    close(usd, ((x.pricing.cacheWrite ?? x.pricing.input * 1.25) * 100_000) / M);
  }
});
