import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCatalog, checkChange, cleanModel, serialize, PROVIDERS } from "../scripts/update-data.mjs";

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
