import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, createTariff, costFor, BATCH_FACTORS } from "../dist/core.js";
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
  assert.deepEqual(Object.keys(BATCH_FACTORS).sort(), ["anthropic", "google", "openai"]);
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
