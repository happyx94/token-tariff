import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCatalog, checkChange, cleanModel, serialize, PROVIDERS,
  v2CostToV1, v2Extras, addExtras, previousExtras, isRestricted, checkV2, resolveExtras, DataError,
} from "../scripts/update-data.mjs";

function upstream(extra = {}) {
  const base = {};
  for (const p of ["openai", "anthropic", "google", "xai", "mistral", "deepseek", "vercel", "openrouter"]) {
    base[p] = { id: p, models: { [`${p}-m`]: { name: "M", limit: { context: 1000, output: 100 }, cost: { input: 1, output: 2 } } } };
  }
  base.openai.models["gpt-4o"] = { limit: { context: 128000 }, cost: { input: 2.5, output: 10 } };
  base.openai.models["gpt-4o-mini"] = { limit: { context: 128000 }, cost: { input: 0.15, output: 0.6 } };
  base.anthropic.models["claude-haiku-4-5"] = { limit: { context: 200000 }, cost: { input: 1, output: 5 } };
  base.google.models["gemini-2.5-flash"] = { limit: { context: 1048576 }, cost: { input: 0.3, output: 2.5 } };
  return { ...base, ...extra };
}

test("builds a catalog from valid upstream data", () => {
  const c = buildCatalog(upstream());
  assert.equal(c.providers.openai["gpt-4o"].cost.input, 2.5);
  assert.ok(PROVIDERS.includes("openai"));
});

test("rejects non-objects and missing required providers", () => {
  assert.throws(() => buildCatalog(null), /not a JSON object/);
  assert.throws(() => buildCatalog([]), /not a JSON object/);
  const u = upstream();
  delete u.anthropic;
  assert.throws(() => buildCatalog(u), /required provider missing: anthropic/);
});

test("rejects missing sentinel models", () => {
  const u = upstream();
  delete u.openai.models["gpt-4o"];
  assert.throws(() => buildCatalog(u), /sentinel/);
});

test("drops invalid entries, fails when too many are invalid", () => {
  const problems = [];
  assert.equal(cleanModel("x", { cost: { input: -1 } }, "p:x", problems), null);
  assert.equal(cleanModel("x", { cost: { input: "3" } }, "p:x", problems), null);
  assert.equal(cleanModel("x", { cost: { input: 1e9 } }, "p:x", problems), null);
  assert.equal(cleanModel("x", { limit: { context: 1.5 } }, "p:x", problems), null);
  assert.equal(problems.length, 4);
  const u = upstream();
  for (let i = 0; i < 10; i++) u.openai.models[`bad-${i}`] = { cost: { input: Number.NaN } };
  assert.throws(() => buildCatalog(u), /too many invalid entries/);
});

test("skips non-text models but keeps embeddings", () => {
  const problems = [];
  assert.equal(cleanModel("img", { modalities: { output: ["image"] }, cost: { input: 1 } }, "p:img", problems), null);
  assert.ok(cleanModel("text-embedding-3-small", { modalities: { output: ["embedding"] }, cost: { input: 0.02 } }, "p:e", problems));
});

test("normalizes tiers", () => {
  const m = cleanModel("m", {
    cost: { input: 1, output: 2, tiers: [{ input: 2, tier: { type: "context", size: 200000 } }, { input: 9, tier: { type: "other", size: 5 } }] },
  }, "p:m", []);
  assert.deepEqual(m.cost.tiers, [{ size: 200000, input: 2 }]);
});

test("serialize is stable", () => {
  const c = buildCatalog(upstream());
  assert.equal(serialize(c), serialize(buildCatalog(upstream())));
  assert.deepEqual(JSON.parse(serialize(c)), JSON.parse(JSON.stringify(c)));
});

test("change checks: large drops and mass price swings fail, small changes pass", () => {
  const prev = buildCatalog(upstream());
  for (let i = 0; i < 100; i++) prev.providers.openai[`m${i}`] = { cost: { input: 1, output: 1 } };
  const next = structuredClone(prev);
  next.providers.openai.m1.cost.input = 1.1;
  assert.doesNotThrow(() => checkChange(prev, next));

  const dropped = structuredClone(prev);
  for (let i = 0; i < 30; i++) delete dropped.providers.openai[`m${i}`];
  assert.throws(() => checkChange(prev, dropped), /model count dropped/);

  const swung = structuredClone(prev);
  for (let i = 0; i < 30; i++) swung.providers.openai[`m${i}`].cost.input = 100;
  assert.throws(() => checkChange(prev, swung), /large price changes/);
});

test("v2CostToV1 mirrors models.dev's v1 translation", () => {
  const cost = v2CostToV1({
    text: {
      input: { price: 20, cache: { read: 2, write: { "30m": 25, "12h": 50 } }, overrides: [
        { when: { context: { gt: 272000 } }, price: 40, cache: { read: 4, write: { "30m": 50, "12h": 100 } } },
        { when: { service_tier: { equals: "priority" } }, price: 99 },
      ] },
      output: { price: 100, overrides: [{ when: { context: { gt: 272000 } }, price: 150 }] },
    },
    web_search: { price: 10 },
  });
  assert.deepEqual(cost, {
    input: 20, output: 100, cache_read: 2, cache_write: 25,
    tiers: [{ tier: { type: "context", size: 272000 }, input: 40, output: 150, cache_read: 4, cache_write: 50 }],
  });
  assert.equal(v2CostToV1({ text: { input: { price: 1 } } }), undefined);
  assert.equal(v2CostToV1({ text: { input: { price: 1, unit: "character" }, output: { price: 2 } } }), undefined);
  assert.equal(v2CostToV1({ audio: { input: { price: 1 }, output: { price: 2 } } }), undefined);
  assert.equal(v2CostToV1({ text: { input: { price: 1, cache: { explicit: { write: 1.25 } } }, output: { price: 2 } } }).cache_write, 1.25);
  const noReason = v2CostToV1({ text: { input: { price: 1 }, output: { price: 2, reasoning: 3 } } }, false);
  assert.equal(noReason.reasoning, undefined);
});

function upstreamV2() {
  const chat = (input, output, extra = {}) => ({
    type: "chat", name: "X", limit: { context: 1000, output: 100 }, modalities: { output: ["text"] },
    cost: { text: { input: { price: input }, output: { price: output } } }, ...extra,
  });
  return {
    openai: { models: {
      "gpt-4o": chat(99, 99),
      "Chat-Latest": chat(5, 30),
      "gpt-6-cyber": chat(20, 100),
      "gpt-5.6-cyber": chat(20, 100),
      "gpt-realtime": { ...chat(4, 16), type: "realtime" },
      "tts-x": chat(1, 2, { modalities: { output: ["audio/mpeg"] } }),
      "per-minute": { type: "chat", cost: { audio: { input: { price: 1, unit: "minute" } } } },
      "bad": chat(-1, 2),
    } },
    anthropic: { models: { "claude-haiku-4-5": chat(1, 5) } },
    ...Object.fromEntries(["google", "xai", "mistral", "deepseek", "vercel", "openrouter"].map((p) => [p, { models: { [`${p}-m`]: chat(1, 2) } }])),
    "not-bundled": { models: { "m": chat(1, 1) } },
  };
}

test("v2Extras adds only v2-only priced text models and skips restricted ones", () => {
  const u = upstream();
  const c = buildCatalog(u);
  const problems = [];
  const extras = v2Extras(upstreamV2(), u, c.providers, problems);
  assert.deepEqual(Object.keys(extras), ["openai:chat-latest"]);
  assert.deepEqual(extras["openai:chat-latest"].cost, { input: 5, output: 30 });
  assert.equal(problems.length, 1);
  for (const id of ["gpt-6.2-cyber", "openai/gpt-6-cyber", "openai.gpt-6-cyber-v1:0", "gpt-6-rosalind", "gpt-6.3-astra-law"])
    assert.ok(isRestricted(id), id);
  for (const id of ["gpt-6", "cyberduck-1", "gpt-6-cyberpunk"]) assert.ok(!isRestricted(id), id);
  assert.throws(() => v2Extras([], u, c.providers), /v2 upstream is not a JSON object/);
  const empty = upstreamV2();
  empty.openai.models = {};
  assert.throws(() => v2Extras(empty, u, c.providers), /no models for required provider: openai/);
});

test("v1 wins over v2 and dropped v1 entries are not re-added from v2", () => {
  const u = upstream();
  u.openai.models["gpt-image-x"] = { modalities: { output: ["image"] }, cost: { input: 1, output: 2 } };
  const c = buildCatalog(u);
  const v2 = upstreamV2();
  v2.openai.models["GPT-IMAGE-X"] = v2.openai.models["Chat-Latest"];
  const extras = v2Extras(v2, u, c.providers);
  assert.ok(!extras["openai:gpt-image-x"]);
  assert.ok(!extras["openai:gpt-4o"]);
});

test("addExtras records keys, serialize keeps them, previousExtras restores them", () => {
  const u = upstream();
  const c = buildCatalog(u);
  addExtras(c, { "openai:chat-latest": { cost: { input: 5, output: 30 } }, "nope:x": { cost: { input: 1 } } });
  assert.deepEqual(c.v2_only, ["openai:chat-latest"]);
  const round = JSON.parse(serialize(c));
  assert.deepEqual(round.v2_only, ["openai:chat-latest"]);
  const kept = previousExtras(round);
  assert.deepEqual(Object.keys(kept), ["openai:chat-latest"]);
  const fresh = buildCatalog(u);
  addExtras(fresh, kept);
  assert.equal(fresh.providers.openai["chat-latest"].cost.input, 5);
  const none = buildCatalog(u);
  addExtras(none, {});
  assert.equal(none.v2_only, undefined);
  assert.ok(!serialize(none).includes("v2_only"));
});

test("v2CostToV1 tiers: gte, output-only overrides, mixed conditions, no reasoning", () => {
  const c = v2CostToV1({
    text: {
      input: { price: 1, overrides: [{ when: { context: { gt: 200000 }, service_tier: { equals: "flex" } }, price: 9 }] },
      output: { price: 2, reasoning: 3, overrides: [{ when: { context: { gte: 128000 } }, price: 4, reasoning: 5 }] },
    },
  }, false);
  assert.deepEqual(c, { input: 1, output: 2, tiers: [{ tier: { type: "context", size: 128000 }, input: 1, output: 4 }] });
  const m = cleanModel("m", { cost: v2CostToV1({ text: { input: { price: 1, overrides: [{ when: { context: { gt: 5 } }, price: 2 }] }, output: { price: 3 } } }) }, "p:m", []);
  assert.deepEqual(m.cost.tiers, [{ size: 5, input: 2, output: 3 }]);
});

test("v2Extras skips audio, video, image and moderation models", () => {
  const u = upstream();
  const c = buildCatalog(u);
  const v2 = upstreamV2();
  const base = v2.openai.models["Chat-Latest"];
  Object.assign(v2.openai.models, {
    "gpt-audio-x": { ...base, cost: { ...base.cost, audio: { input: { price: 32 }, output: { price: 64 } } } },
    "video-x": { ...base, cost: { ...base.cost, video: { input: { price: 1, unit: "second" } } } },
    "omni-moderation-latest": base,
    "mm-out": { ...base, modalities: { output: ["text", "audio/wav"] } },
  });
  assert.deepEqual(Object.keys(v2Extras(v2, u, c.providers)), ["openai:chat-latest"]);
});

// v2 copy of upstream() plus one v2-only model, with matching prices.
function matchingV2() {
  const u = upstream();
  const v2 = {};
  for (const [p, prov] of Object.entries(u)) {
    v2[p] = { models: {} };
    for (const [id, m] of Object.entries(prov.models))
      v2[p].models[id] = { type: "chat", name: m.name, limit: m.limit, modalities: { output: ["text"] },
        cost: { text: { input: { price: m.cost.input }, output: { price: m.cost.output } } } };
  }
  v2.openai.models["chat-latest"] = { ...v2.openai.models["gpt-4o"], name: "Chat Latest" };
  return { u, v2 };
}

test("checkV2 wants sentinels and prices that agree with v1", () => {
  const { u, v2 } = matchingV2();
  assert.ok(checkV2(v2, u).same > 0);
  const moved = structuredClone(v2);
  for (const prov of Object.values(moved)) for (const m of Object.values(prov.models)) { m.pricing = m.cost; delete m.cost; }
  assert.throws(() => checkV2(moved, u), /sentinel/);
  const off = structuredClone(v2);
  for (const prov of Object.values(off)) for (const m of Object.values(prov.models)) m.cost.text.output.price += 1;
  assert.throws(() => checkV2(off, u), /match v1 for only 0/);
});

test("resolveExtras uses v2 when it checks out and keeps the last extras otherwise", async () => {
  const { u, v2 } = matchingV2();
  const next = buildCatalog(u);
  const good = await resolveExtras(async () => v2, u, next, null);
  assert.deepEqual(Object.keys(good.extras), ["openai:chat-latest"]);
  assert.equal(good.warning, undefined);

  const prev = addExtras(buildCatalog(u), good.extras);
  const moved = structuredClone(v2);
  for (const prov of Object.values(moved)) for (const m of Object.values(prov.models)) { m.pricing = m.cost; delete m.cost; }
  for (const load of [async () => moved, async () => [], async () => { throw new DataError("HTTP 503"); }]) {
    const r = await resolveExtras(load, u, buildCatalog(u), prev);
    assert.deepEqual(Object.keys(r.extras), ["openai:chat-latest"]);
    assert.match(r.warning, /v2 skipped/);
  }
  const gone = structuredClone(v2);
  delete gone.openai.models["chat-latest"];
  const r = await resolveExtras(async () => gone, u, buildCatalog(u), prev);
  assert.match(r.warning, /no extras/);
  assert.deepEqual(Object.keys(r.extras), ["openai:chat-latest"]);
  const odd = await resolveExtras(async () => { throw new TypeError("odd"); }, u, buildCatalog(u), prev);
  assert.match(odd.warning, /unexpected error: odd/);
  assert.deepEqual(Object.keys(odd.extras), ["openai:chat-latest"]);
});

test("previousExtras drops models that became restricted", () => {
  const prev = { v2_only: ["openai:gpt-7-cyber", "openai:chat-latest"], providers: { openai: { "gpt-7-cyber": { cost: { input: 1 } }, "chat-latest": { cost: { input: 5 } } } } };
  assert.deepEqual(Object.keys(previousExtras(prev)), ["openai:chat-latest"]);
});

test("cleanModel keeps audio prices, top level and in tiers", () => {
  const problems = [];
  const m = cleanModel(
    "live",
    {
      cost: {
        input: 1,
        output: 2,
        input_audio: 3,
        output_audio: 4,
        tiers: [{ input: 2, input_audio: 6, tier: { type: "context", size: 200000 } }],
      },
    },
    "p:live",
    problems,
  );
  assert.deepEqual(problems, []);
  assert.equal(m.cost.input_audio, 3);
  assert.equal(m.cost.output_audio, 4);
  assert.equal(m.cost.tiers[0].input_audio, 6);
  assert.equal(cleanModel("x", { cost: { input: 1, input_audio: -1 } }, "p:x", problems), null);
});
