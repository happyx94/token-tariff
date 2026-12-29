import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, createTariff, fromModelsDev, costFor, resolveMode } from "../dist/core.js";
import * as bundled from "../dist/index.js";
import { buildCatalog, checkChange, cleanModes } from "../scripts/update-data.mjs";

// Fixed prices so the math doesn't move when the bundled data refreshes.
const catalog = createCatalog([
  {
    provider: "acme",
    model: "gpt-x",
    limits: { context: 1_000_000 },
    pricing: { input: 5, output: 30, cacheRead: 0.5, tiers: [{ above: 2_000_000, input: 10, output: 45, cacheRead: 1 }] },
    modes: {
      fast: { serviceTier: "priority", pricing: { input: 12.5, output: 75, cacheRead: 1.25 } },
      flex: { serviceTier: "flex", pricing: { input: 2.5, output: 15, cacheRead: 0.25 } },
      pro: {},
      ultrafast: { serviceTier: "ultrafast" },
    },
  },
  {
    provider: "acme",
    model: "claude-x",
    limits: { context: 200_000 },
    pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    modes: { fast: { pricing: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 } } },
  },
  { provider: "acme", model: "plain", limits: { context: 8_000 }, pricing: { input: 1, output: 2 } },
]);
const t = createTariff(catalog);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const M = 1_000_000;

test("no mode: list price, no mode field", () => {
  const c = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M, output: M } });
  close(c.totalUSD, 35);
  assert.equal(c.mode, undefined);
});

test("mode by name", () => {
  const fast = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M, output: M, cacheReads: M }, mode: "fast" });
  close(fast.inputUSD, 12.5);
  close(fast.outputUSD, 75);
  close(fast.cacheReadUSD, 1.25);
  assert.equal(fast.mode, "fast");
  const flex = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M, output: M }, mode: "FLEX" });
  close(flex.totalUSD, 17.5);
  assert.equal(flex.mode, "flex");
});

test("serviceTier matches the mode's tier, then its name", () => {
  const p = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M, output: M }, serviceTier: "priority" });
  close(p.totalUSD, 87.5);
  assert.equal(p.mode, "fast");
  const f = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M, output: M }, serviceTier: "flex" });
  assert.equal(f.mode, "flex");
  // The AI SDK accepts "fast" as a request value; it names the mode here.
  const byName = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M, output: M }, serviceTier: "fast" });
  assert.equal(byName.mode, "fast");
});

test("standard tiers and unknown modes price at the list price", () => {
  for (const serviceTier of ["default", "auto", "standard", "scale", ""]) {
    const c = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M, output: M }, serviceTier });
    close(c.totalUSD, 35);
    assert.equal(c.mode, undefined, serviceTier);
  }
  const unknown = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M, output: M }, mode: "turbo" });
  close(unknown.totalUSD, 35);
  assert.equal(unknown.mode, undefined);
  const plain = t.estimateCost({ modelId: "acme:plain", usage: { input: M, output: M }, serviceTier: "priority" });
  close(plain.totalUSD, 3);
  assert.equal(plain.mode, undefined);
});

test("mode wins over serviceTier", () => {
  const c = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M }, mode: "flex", serviceTier: "priority" });
  assert.equal(c.mode, "flex");
  close(c.totalUSD, 2.5);
});

test("a mode with no price gives no cost, not the list price", () => {
  for (const args of [{ mode: "pro" }, { serviceTier: "ultrafast" }]) {
    const c = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M, output: M }, ...args });
    assert.equal(c.totalUSD, undefined);
    assert.equal(c.inputUSD, undefined);
    assert.equal(c.mode, args.mode ?? "ultrafast");
  }
  const u = t.getUsage({ modelId: "acme:gpt-x", usage: { input: M }, mode: "pro" });
  assert.deepEqual(u.costUSD, { mode: "pro" });
});

test("long-context tiers raise mode prices by the same factor", () => {
  const usage = { input: 3 * M, output: M, cacheReads: 0 };
  close(t.estimateCost({ modelId: "acme:gpt-x", usage }).totalUSD, 30 + 45); // tier prices 10 and 45
  // fast 12.5 and 75, raised 2x on input and 1.5x on output.
  close(t.estimateCost({ modelId: "acme:gpt-x", usage, mode: "fast" }).totalUSD, 75 + 112.5);
  close(t.estimateCost({ modelId: "acme:gpt-x", usage, mode: "flex" }).totalUSD, 15 + 22.5);
  // Under the threshold the mode price is used as listed.
  close(t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M }, mode: "fast" }).totalUSD, 12.5);
});

test("a mode with no audio price scales the model's audio price", () => {
  const c = createTariff(
    createCatalog([
      {
        provider: "acme",
        model: "voice",
        limits: { context: 100_000 },
        pricing: { input: 4, output: 16, inputAudio: 32 },
        modes: { flex: { pricing: { input: 2, output: 8 } } },
      },
    ]),
  );
  const r = c.estimateCost({ modelId: "acme:voice", usage: { input: M, inputAudio: M }, mode: "flex" });
  close(r.inputAudioUSD, 16);
});

test("mode names and tiers from createCatalog match in any case", () => {
  const c = createTariff(
    createCatalog([
      {
        provider: "acme",
        model: "m",
        limits: { context: 1000 },
        pricing: { input: 1, output: 1 },
        modes: { Fast: { serviceTier: "Priority", pricing: { input: 2, output: 2 } } },
      },
    ]),
  );
  close(c.estimateCost({ modelId: "acme:m", usage: { input: M }, serviceTier: "priority" }).totalUSD, 2);
  close(c.estimateCost({ modelId: "acme:m", usage: { input: M }, mode: "fast" }).totalUSD, 2);
});

test("serviceTier null is accepted and blocks the metadata tier", () => {
  const providerMetadata = { openai: { serviceTier: "priority" } };
  const c = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M }, providerMetadata, serviceTier: null });
  assert.equal(c.mode, undefined);
  close(c.totalUSD, 5);
});

test("Anthropic-style fast mode with cache writes", () => {
  const c = t.estimateCost({
    modelId: "acme:claude-x",
    usage: { input_tokens: M, output_tokens: M, cache_read_input_tokens: M, cache_creation_input_tokens: M },
    mode: "fast",
  });
  close(c.totalUSD, 8 + 40 + 0.4 + 10);
});

test("getUsage and getTokenCosts take the same options", () => {
  const u = t.getUsage({ modelId: "acme:gpt-x", usage: { input: M }, serviceTier: "priority" });
  close(u.costUSD.totalUSD, 12.5);
  close(u.costUSD.inputTokenUSD, 12.5);
  assert.equal(u.costUSD.mode, "fast");
  const tc = t.getTokenCosts({ modelId: "acme:gpt-x", usage: { input: M }, mode: "flex" });
  close(tc.totalUSD, 2.5);
});

test("AI SDK provider metadata serviceTier is read when no option is given", () => {
  const providerMetadata = { openai: { responseId: "resp_1", serviceTier: "priority" } };
  const c = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M }, providerMetadata });
  assert.equal(c.mode, "fast");
  close(c.totalUSD, 12.5);
  const def = t.estimateCost({
    modelId: "acme:gpt-x",
    usage: { input: M },
    providerMetadata: { openai: { serviceTier: "default" } },
  });
  close(def.totalUSD, 5);
  // An explicit option wins over the metadata.
  const explicit = t.estimateCost({ modelId: "acme:gpt-x", usage: { input: M }, providerMetadata, serviceTier: "default" });
  assert.equal(explicit.mode, undefined);
  close(explicit.totalUSD, 5);
});

test("steps: per-step metadata, and options for every step", () => {
  const steps = [
    { usage: { inputTokens: M, outputTokens: 0 }, model: { provider: "acme", modelId: "gpt-x" }, providerMetadata: { openai: { serviceTier: "flex" } } },
    { usage: { inputTokens: M, outputTokens: 0 }, model: { provider: "acme", modelId: "gpt-x" } },
  ];
  const r = t.estimateStepsCost(steps);
  assert.equal(r.steps[0].mode, "flex");
  assert.equal(r.steps[1].mode, undefined);
  close(r.totalUSD, 2.5 + 5);
  const all = t.estimateStepsCost(steps, { mode: "fast" });
  close(all.totalUSD, 25);
  const pro = t.estimateStepsCost(steps, { mode: "pro" });
  assert.deepEqual(pro.unpriced, [0, 1]);
  assert.equal(pro.totalUSD, undefined);
  const tracker = t.createStepCostTracker({ serviceTier: "priority" });
  tracker.add(steps[1]);
  close(tracker.total().totalUSD, 12.5);
});

test("costFor and resolveMode are exported", () => {
  const m = catalog.providers.acme["gpt-x"];
  assert.equal(resolveMode(m, { serviceTier: "Priority" })?.name, "fast");
  assert.equal(resolveMode(m, {}), undefined);
  assert.equal(resolveMode(catalog.providers.acme.plain, { mode: "fast" }), undefined);
  close(costFor(m, { input: M }, { mode: "flex" }).totalUSD, 2.5);
});

const upstreamModel = {
  limit: { context: 400000 },
  cost: { input: 5, output: 30, cache_read: 0.5, tiers: [{ input: 10, output: 45, tier: { type: "context", size: 272000 } }] },
  experimental: {
    modes: {
      fast: { cost: { input: 12.5, output: 75, cache_read: 1.25 }, provider: { body: { service_tier: "priority" } } },
      pro: { provider: { body: { reasoning: { mode: "pro" } } } },
      ultrafast: { provider: { body: { additionalModelRequestFields: { service_tier: "ultrafast" } } } },
      "Bad Name": { cost: { input: 1, output: 1 } },
      broken: { cost: { input: -1, output: 1 } },
    },
  },
};

test("fromModelsDev reads experimental.modes", () => {
  const c = fromModelsDev({ openai: { id: "openai", models: { "gpt-x": upstreamModel } } });
  const m = c.providers.openai["gpt-x"];
  assert.deepEqual(m.modes.fast, { serviceTier: "priority", pricing: { input: 12.5, output: 75, cacheRead: 1.25 } });
  assert.deepEqual(m.modes.pro, {});
  assert.deepEqual(m.modes.ultrafast, { serviceTier: "ultrafast" });
  assert.equal(m.modes["bad name"], undefined);
  // A listed price that makes no sense drops the mode, same as the refresh script.
  assert.equal(m.modes.broken, undefined);
  assert.equal(fromModelsDev({ p: { models: { x: { experimental: { modes: [{ cost: { input: 1 } }] } } } } }).providers.p.x.modes, undefined);
  const priority = createTariff(c).estimateCost({ modelId: "openai:gpt-x", usage: { input: 100_000 }, serviceTier: "priority" });
  close(priority.totalUSD, 1.25);
});

test("refresh script keeps good modes and skips bad ones without dropping the model", () => {
  const notes = [];
  const modes = cleanModes(upstreamModel.experimental.modes, "openai:gpt-x", notes);
  assert.deepEqual(modes, {
    fast: { service_tier: "priority", cost: { input: 12.5, output: 75, cache_read: 1.25 } },
    pro: {},
    ultrafast: { service_tier: "ultrafast" },
  });
  assert.equal(notes.length, 2);
  assert.equal(cleanModes(undefined, "x"), undefined);
  assert.equal(cleanModes([], "x", notes), undefined);

  const up = {};
  for (const p of ["openai", "anthropic", "google", "xai", "mistral", "deepseek", "vercel", "openrouter"])
    up[p] = { id: p, models: { [`${p}-m`]: { limit: { context: 1000 }, cost: { input: 1, output: 2 } } } };
  up.openai.models["gpt-4o"] = { limit: { context: 128000 }, cost: { input: 2.5, output: 10 } };
  up.openai.models["gpt-4o-mini"] = { limit: { context: 128000 }, cost: { input: 0.15, output: 0.6 } };
  up.anthropic.models["claude-haiku-4-5"] = { limit: { context: 200000 }, cost: { input: 1, output: 5 } };
  up.google.models["gemini-2.5-flash"] = { limit: { context: 1048576 }, cost: { input: 0.3, output: 2.5 } };
  up.openai.models["gpt-x"] = upstreamModel;
  const built = buildCatalog(up);
  assert.equal(built.providers.openai["gpt-x"].cost.input, 5);
  assert.equal(built.providers.openai["gpt-x"].modes.fast.service_tier, "priority");
});

test("change check stops when most modes vanish at once", () => {
  const prev = { providers: { openai: {} } };
  for (let i = 0; i < 40; i++)
    prev.providers.openai[`m${i}`] = { cost: { input: 1, output: 1 }, modes: { fast: { cost: { input: 2, output: 2 } } } };
  const fewer = structuredClone(prev);
  for (let i = 0; i < 5; i++) delete fewer.providers.openai[`m${i}`].modes;
  assert.doesNotThrow(() => checkChange(prev, fewer));
  const gone = structuredClone(prev);
  for (const m of Object.values(gone.providers.openai)) delete m.modes;
  assert.throws(() => checkChange(prev, gone), /modes dropped from 40 to 0/);
  // Modes are counted, not models with modes: losing whole kinds of mode counts too.
  const three = structuredClone(prev);
  for (const m of Object.values(three.providers.openai)) {
    m.modes.flex = { cost: { input: 0.5, output: 0.5 } };
    m.modes.pro = {};
  }
  const fastOnly = structuredClone(three);
  for (const m of Object.values(fastOnly.providers.openai)) {
    delete m.modes.flex;
    delete m.modes.pro;
  }
  assert.doesNotThrow(() => checkChange(three, structuredClone(three)));
  assert.throws(() => checkChange(three, fastOnly), /modes dropped from 120 to 40/);
});

test("bundled data carries modes", () => {
  const withModes = bundled.listModels().filter((m) => m.modes);
  assert.ok(withModes.length > 20, `only ${withModes.length} bundled models have modes`);
  const priced = withModes.find((m) => Object.values(m.modes).some((x) => x.serviceTier === "priority" && x.pricing));
  assert.ok(priced, "no bundled model has a priced priority mode");
  const mode = Object.values(priced.modes).find((x) => x.serviceTier === "priority");
  const c = bundled.estimateCost({ modelId: priced.id, usage: { input: M }, serviceTier: "priority" });
  close(c.totalUSD, mode.pricing.input);
});
