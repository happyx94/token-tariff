import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, createTariff, fromModelsDev, costFor, DEEPSEEK_PEAK } from "../dist/core.js";
import * as bundled from "../dist/index.js";
import {
  buildCatalog, checkChange, cleanMultipliers, v2Multipliers, addMultipliers, previousMultipliers, resolveExtras, serialize,
} from "../scripts/update-data.mjs";

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);
const M = 1_000_000;

// DeepSeek Models & Pricing (https://api-docs.deepseek.com/quick_start/pricing), read 2027-01-02:
// per 1M tokens, deepseek-flash off-peak $0.003 cache hit, $0.15 cache miss, $0.60 output; peak
// $0.006, $0.30, $1.20. deepseek-v4-pro off-peak $0.022, $0.66, $1.98; peak $0.044, $1.32, $3.96.
// Peak: 01:00-04:00 and 06:00-10:00 UTC, Monday through Friday, excluding Chinese public holidays.
const usage = { input: M, output: M, cacheReads: M };
const flash = (at, extra = {}) => bundled.estimateCost({ modelId: "deepseek:deepseek-flash", usage, at, ...extra });

test("DeepSeek: the bundled data carries the peak-hour rule", () => {
  const m = bundled.getModel("deepseek:deepseek-flash");
  assert.equal(m.pricing.multipliers.length, 1);
  assert.equal(m.pricing.multipliers[0].factor, 2);
  assert.deepEqual(m.pricing.multipliers[0].when.not, { holiday: { equals: "CN" } });
});

test("DeepSeek: weekday peak hours cost twice the off-peak price (Models & Pricing numbers)", () => {
  // Monday 2027-01-04, 02:30 UTC.
  const c = flash("2027-01-04T02:30:00Z");
  close(c.inputUSD, 0.3);
  close(c.cacheReadUSD, 0.006);
  close(c.outputUSD, 1.2);
  close(c.totalUSD, 1.506);
  assert.equal(c.multiplier, 2);

  const pro = bundled.estimateCost({ modelId: "deepseek:deepseek-v4-pro", usage, at: new Date("2027-01-04T07:00:00Z") });
  close(pro.inputUSD, 1.32);
  close(pro.cacheReadUSD, 0.044);
  close(pro.outputUSD, 3.96);
  assert.equal(pro.multiplier, 2);
});

test("DeepSeek: off-peak and window edges", () => {
  const off = (at) => {
    const c = flash(at);
    close(c.totalUSD, 0.753);
    assert.equal(c.multiplier, undefined);
  };
  const peak = (at) => close(flash(at).totalUSD, 1.506);
  off("2027-01-04T00:59:59Z");
  peak("2027-01-04T01:00:00Z");
  peak("2027-01-04T03:59:00Z");
  off("2027-01-04T04:00:00Z");
  off("2027-01-04T05:59:00Z");
  peak("2027-01-04T06:00:00Z");
  peak("2027-01-04T09:59:00Z");
  off("2027-01-04T10:00:00Z");
  // Saturday and Sunday are off-peak all day.
  off("2027-01-09T02:00:00Z");
  off("2027-01-10T07:00:00Z");
  // Epoch milliseconds and Date work like ISO strings.
  peak(Date.parse("2027-01-04T02:00:00Z"));
  peak(new Date("2027-01-04T02:00:00Z"));
});

test("DeepSeek: without a valid `at` the off-peak (list) price stays, as before", () => {
  for (const at of [undefined, null, "", "not a date", Number.NaN]) {
    const c = flash(at);
    close(c.totalUSD, 0.753);
    assert.equal(c.multiplier, undefined);
  }
  close(bundled.estimateCost({ modelId: "deepseek:deepseek-flash", usage }).totalUSD, 0.753);
});

test("DeepSeek: isHoliday turns a Chinese public holiday off-peak", () => {
  // Friday 2027-01-01 is New Year's Day, a Chinese public holiday.
  const seen = [];
  const isHoliday = (country, at) => {
    seen.push([country, at.toISOString()]);
    return country === "CN" && at.toISOString().startsWith("2027-01-01");
  };
  close(flash("2027-01-01T02:00:00Z", { isHoliday }).totalUSD, 0.753);
  assert.deepEqual(seen, [["CN", "2027-01-01T02:00:00.000Z"]]);
  // Without the hook a holiday counts as a normal weekday.
  close(flash("2027-01-01T02:00:00Z").totalUSD, 1.506);
  // A hook that says no keeps the peak price.
  close(flash("2027-01-04T02:00:00Z", { isHoliday: () => false }).totalUSD, 1.506);
});

test("DeepSeek: a catalog without multipliers (models.dev v1) still gets the peak rule", () => {
  const c = createCatalog([{ provider: "deepseek", model: "deepseek-flash", limits: {}, pricing: { input: 0.15, output: 0.6, cacheRead: 0.003 } }]);
  const t = createTariff(c);
  close(t.estimateCost({ modelId: "deepseek:deepseek-flash", usage, at: "2027-01-04T02:00:00Z" }).totalUSD, 1.506);
  close(t.estimateCost({ modelId: "deepseek:deepseek-flash", usage }).totalUSD, 0.753);
  // Other providers get no built-in rule.
  const other = createTariff(createCatalog([{ provider: "acme", model: "x", limits: {}, pricing: { input: 1, output: 1 } }]));
  assert.equal(other.estimateCost({ modelId: "acme:x", usage: { input: M }, at: "2027-01-04T02:00:00Z" }).multiplier, undefined);
  assert.equal(DEEPSEEK_PEAK.factor, 2);
});

test("steps take `at` too", () => {
  const step = { usage: { inputTokens: M, outputTokens: 0 }, response: { modelId: "deepseek-flash" } };
  const r = bundled.estimateStepsCost({ steps: [step] }, { modelId: "deepseek:deepseek-flash", at: "2027-01-04T02:00:00Z" });
  close(r.totalUSD, 0.3);
});

// A models.dev-shaped catalog with v2 multipliers in `cost.multipliers`.
const md = {
  acme: {
    id: "acme",
    models: {
      regional: {
        limit: { context: 1000 },
        cost: {
          input: 2, output: 10, cache_read: 0.2, cache_write: 2.5, input_audio: 4,
          multipliers: [
            { when: { not: { region: { equals: "global" } } }, factor: { text: 1.1 } },
            { when: { batch: { equals: true } }, factor: { text: 0.5 } },
            { when: { service_tier: { equals: "priority" } }, factor: 2 },
            { when: { megapixels: { gte: 16 } }, factor: 0.5 },
          ],
        },
      },
      promo: {
        limit: { context: 1000 },
        cost: { input: 1, output: 4, multipliers: [{ when: { date: { lt: "2027-01-15" } }, factor: 0.8 }] },
      },
      split: {
        limit: { context: 1000 },
        cost: {
          input: 1, output: 2, cache_read: 0.1, cache_write: 1.25,
          multipliers: [{ when: { region: { in: ["us", "eu"] } }, factor: { text: { input: { price: 2, cache: { read: 2.5 } }, output: 3 } } }],
        },
      },
      audio: {
        limit: { context: 1000 },
        cost: { input: 1, output: 2, input_audio: 4, multipliers: [{ when: { region: { equals: "eu" } }, factor: { audio: 1.5 } }] },
      },
    },
  },
};

test("fromModelsDev keeps time and region multipliers and drops batch, tier and size ones", () => {
  const c = fromModelsDev(md);
  const m = c.providers.acme.regional;
  assert.equal(m.pricing.multipliers.length, 1);
  assert.deepEqual(m.pricing.multipliers[0].when, { not: { region: { equals: "global" } } });
});

test("region: 1.1x outside the global endpoint, only when a region is given", () => {
  const t = createTariff(fromModelsDev(md));
  const u = { input: M, output: M, cacheReads: M, cacheWrites: M };
  const list = t.estimateCost({ modelId: "acme:regional", usage: u });
  close(list.totalUSD, 2 + 10 + 0.2 + 2.5);
  assert.equal(t.estimateCost({ modelId: "acme:regional", usage: u, region: "global" }).multiplier, undefined);
  const us = t.estimateCost({ modelId: "acme:regional", usage: u, region: "US" });
  close(us.inputUSD, 2.2);
  close(us.outputUSD, 11);
  close(us.cacheReadUSD, 0.22);
  close(us.cacheWriteUSD, 2.75);
  close(us.multiplier, 1.1);
  // A text factor leaves audio input at the list price.
  const a = t.estimateCost({ modelId: "acme:regional", usage: { input: M, inputAudio: M / 2 }, region: "eu" });
  close(a.inputAudioUSD, 2);
  close(a.inputUSD, 2 + 1.1);
});

test("a date rule needs `at` and applies on its dates only", () => {
  const t = createTariff(fromModelsDev(md));
  const u = { input: M, output: M };
  close(t.estimateCost({ modelId: "acme:promo", usage: u }).totalUSD, 5);
  close(t.estimateCost({ modelId: "acme:promo", usage: u, at: "2027-01-14T23:59:00Z" }).totalUSD, 4);
  close(t.estimateCost({ modelId: "acme:promo", usage: u, at: "2027-01-15T00:00:00Z" }).totalUSD, 5);
});

test("per-price factors: input, cache read and output each scaled, others left alone", () => {
  const t = createTariff(fromModelsDev(md));
  const c = t.estimateCost({ modelId: "acme:split", usage: { input: M, output: M, cacheReads: M, cacheWrites: M, reasoningTokens: M }, region: "us" });
  close(c.inputUSD, 2);
  close(c.cacheReadUSD, 0.25);
  close(c.cacheWriteUSD, 1.25);
  close(c.outputUSD, 6);
  // Reasoning follows the output factor.
  close(c.reasoningUSD, 6);
});

test("an audio factor scales only the audio part", () => {
  const t = createTariff(fromModelsDev(md));
  const c = t.estimateCost({ modelId: "acme:audio", usage: { input: M, inputAudio: M / 2, output: M }, region: "eu" });
  close(c.inputAudioUSD, 3);
  close(c.inputUSD, 3 + 0.5);
  close(c.outputUSD, 2);
});

test("multipliers stack on batch and mode prices", () => {
  const c = createCatalog([
    {
      provider: "anthropic",
      model: "claude-x",
      limits: {},
      pricing: { input: 4, output: 20, multipliers: [{ when: { region: { equals: "us" } }, factor: { text: 1.1 } }] },
      modes: { fast: { pricing: { input: 8, output: 40 } } },
    },
  ]);
  const t = createTariff(c);
  const u = { input: M, output: M };
  close(t.estimateCost({ modelId: "anthropic:claude-x", usage: u, batch: true, region: "us" }).totalUSD, 12 * 1.1);
  close(t.estimateCost({ modelId: "anthropic:claude-x", usage: u, mode: "fast", region: "us" }).totalUSD, 48 * 1.1);
  // A service tier from provider metadata keeps `at` and `region`.
  const meta = createTariff(
    createCatalog([
      {
        provider: "openai",
        model: "gpt-x",
        limits: {},
        pricing: { input: 2, output: 8, multipliers: [{ when: { region: { equals: "eu" } }, factor: 1.1 }] },
        modes: { flex: { serviceTier: "flex", pricing: { input: 1, output: 4 } } },
      },
    ]),
  );
  const r = meta.estimateCost({ modelId: "openai:gpt-x", usage: u, region: "eu", providerMetadata: { openai: { serviceTier: "flex" } } });
  assert.equal(r.mode, "flex");
  close(r.totalUSD, 5 * 1.1);
});

test("matching multipliers multiply together; costFor takes the same options", () => {
  const model = {
    id: "acme:x", provider: "acme", model: "x", limits: {},
    pricing: {
      input: 1, output: 1,
      multipliers: [
        { when: { region: { equals: "us" } }, factor: 1.1 },
        { when: { utc_days: { in: ["mon"] } }, factor: 2 },
      ],
    },
  };
  close(costFor(model, { input: M }, { region: "us", at: "2027-01-04T12:00:00Z" }).totalUSD, 2.2);
  close(costFor(model, { input: M }, { at: "2027-01-04T12:00:00Z" }).totalUSD, 2);
  close(costFor(model, { input: M }, { region: "us" }).totalUSD, 1.1);
});

test("update-data: cleanMultipliers keeps only time and region rules with known factors", () => {
  const rules = cleanMultipliers([
    DEEPSEEK_PEAK,
    { when: { region: { in: ["us", "eu"] } }, factor: { text: 1.1, audio: 1.1 } },
    { when: { date: { lt: "2027-01-15" } }, factor: { text: { input: { price: 0.5, cache: { read: 0.5 } }, output: 0.5 } } },
    { when: { batch: { equals: true } }, factor: { text: 0.5 } },
    { when: { service_tier: { equals: "priority" } }, factor: 2 },
    { when: { date: { lt: "2027-03-01" }, service_tier: { equals: "ultrafast" } }, factor: 3 },
    { when: { megapixels: { gte: 16.6 } }, factor: 0.5 },
    { when: { utc_hours: { gte: "25:00" } }, factor: 2 },
    { when: { region: { equals: "us" } }, factor: { video: 0.8 } },
    { when: { region: { equals: "us" } }, factor: 100 },
    { when: {}, factor: 2 },
    null,
  ]);
  assert.equal(rules.length, 3);
  assert.equal(cleanMultipliers([{ when: { batch: { equals: true } }, factor: 0.5 }]), undefined);
  assert.equal(cleanMultipliers(undefined), undefined);
});

test("update-data: v2 multipliers land in cost.multipliers, survive a v2 outage, and a mass drop fails", async () => {
  const u = {};
  for (const p of ["openai", "anthropic", "google", "xai", "mistral", "deepseek", "vercel", "openrouter"])
    u[p] = { id: p, models: { [`${p}-m`]: { limit: { context: 1000 }, cost: { input: 1, output: 2 } } } };
  u.openai.models["gpt-4o"] = { limit: { context: 128000 }, cost: { input: 2.5, output: 10 } };
  u.openai.models["gpt-4o-mini"] = { limit: { context: 128000 }, cost: { input: 0.15, output: 0.6 } };
  u.anthropic.models["claude-haiku-4-5"] = { limit: { context: 200000 }, cost: { input: 1, output: 5 } };
  u.google.models["gemini-2.5-flash"] = { limit: { context: 1048576 }, cost: { input: 0.3, output: 2.5 } };
  const v2 = {};
  for (const [p, prov] of Object.entries(u)) {
    v2[p] = { models: {} };
    for (const [id, m] of Object.entries(prov.models))
      v2[p].models[id] = { type: "chat", limit: m.limit, modalities: { output: ["text"] },
        cost: { text: { input: { price: m.cost.input }, output: { price: m.cost.output } } } };
  }
  v2.openai.models["chat-latest"] = { ...v2.openai.models["gpt-4o"] };
  v2.deepseek.models["deepseek-m"].cost.multipliers = [DEEPSEEK_PEAK, { when: { batch: { equals: true } }, factor: 0.5 }];

  const next = buildCatalog(u);
  const good = await resolveExtras(async () => v2, u, next, null);
  assert.deepEqual(Object.keys(good.multipliers), ["deepseek:deepseek-m"]);
  assert.equal(good.multipliers["deepseek:deepseek-m"].length, 1);
  addMultipliers(next, good.multipliers);
  assert.equal(next.providers.deepseek["deepseek-m"].cost.multipliers[0].factor, 2);
  assert.deepEqual(v2Multipliers(v2, { openai: next.providers.openai }), {});

  const prev = JSON.parse(serialize(addMultipliers(buildCatalog(u), good.multipliers)));
  assert.deepEqual(Object.keys(previousMultipliers(prev)), ["deepseek:deepseek-m"]);
  const down = await resolveExtras(async () => { throw new Error("HTTP 503"); }, u, buildCatalog(u), prev);
  assert.match(down.warning, /multipliers/);
  assert.deepEqual(Object.keys(down.multipliers), ["deepseek:deepseek-m"]);

  // Losing most multipliers at once fails the change check.
  const many = buildCatalog(u);
  for (let i = 0; i < 30; i++) many.providers.deepseek[`m${i}`] = { cost: { input: 1, output: 1, multipliers: [DEEPSEEK_PEAK] } };
  const fewer = structuredClone(many);
  for (let i = 0; i < 20; i++) delete fewer.providers.deepseek[`m${i}`].cost.multipliers;
  assert.throws(() => checkChange(many, fewer), /price multipliers dropped from 30 to 10/);
});

test("review guards: metadata tier keeps `at`, region alone leaves DeepSeek, throwing hook, no-offset strings, rounding", () => {
  // A service tier from provider metadata keeps `at` (the opts were dropped before 0.13.0).
  const t = createTariff(
    createCatalog([
      {
        provider: "deepseek",
        model: "deepseek-x",
        limits: {},
        pricing: { input: 1, output: 1 },
        modes: { flex: { serviceTier: "flex", pricing: { input: 0.5, output: 0.5 } } },
      },
    ]),
  );
  const r = t.estimateCost({ modelId: "deepseek:deepseek-x", usage: { input: M }, at: "2027-01-04T02:00:00Z", providerMetadata: { deepseek: { serviceTier: "flex" } } });
  assert.equal(r.mode, "flex");
  close(r.totalUSD, 1);
  // A region alone doesn't touch DeepSeek's time rule.
  const reg = flash(undefined, { region: "us" });
  close(reg.totalUSD, 0.753);
  assert.equal(reg.multiplier, undefined);
  // A hook that throws can't say it's a holiday, so the peak rule stays unknown and doesn't apply.
  const thrown = flash("2027-01-04T02:00:00Z", { isHoliday: () => { throw new Error("no calendar"); } });
  close(thrown.totalUSD, 0.753);
  // A date-time with no offset is UTC wherever the code runs.
  close(flash("2027-01-04T02:00:00").totalUSD, 1.506);
  close(flash("2027-01-04 09:30").totalUSD, 1.506);
  close(flash("2027-01-04T10:00:00").totalUSD, 0.753);
  // 1.1x reads 1.1.
  const one = createTariff(fromModelsDev(md)).estimateCost({ modelId: "acme:regional", usage: { input: M, output: M }, region: "us" });
  assert.equal(one.multiplier, 1.1);
  assert.ok(Object.isFrozen(DEEPSEEK_PEAK.when.any));
});

test("update-data: rules skip models whose v1 and v2 base prices differ; stale rules aren't kept", () => {
  const v2 = {
    deepseek: {
      models: {
        a: { cost: { text: { input: { price: 0.15, unit: "token", cache: { read: 0.003 } }, output: { price: 0.6, unit: "token" } }, multipliers: [DEEPSEEK_PEAK] } },
        b: { cost: { text: { input: { price: 0.15, unit: "token" }, output: { price: 0.6, unit: "token" } }, multipliers: [DEEPSEEK_PEAK] } },
      },
    },
  };
  const providers = { deepseek: { a: { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } }, b: { cost: { input: 0.3, output: 1.2 } } } };
  const problems = [];
  const rules = v2Multipliers(v2, providers, problems);
  assert.deepEqual(Object.keys(rules), ["deepseek:a"]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /deepseek:b/);
  const prev = { providers: { deepseek: { a: { cost: { input: 0.15, output: 0.6, multipliers: [DEEPSEEK_PEAK] } }, b: { cost: { input: 0.15, output: 0.6, multipliers: [DEEPSEEK_PEAK] } } } } };
  const next = { providers: { deepseek: { a: { cost: { input: 0.15, output: 0.6 } }, b: { cost: { input: 0.3, output: 1.2 } } } } };
  assert.deepEqual(Object.keys(previousMultipliers(prev, next)), ["deepseek:a"]);
  assert.deepEqual(Object.keys(previousMultipliers(prev)).sort(), ["deepseek:a", "deepseek:b"]);
});
