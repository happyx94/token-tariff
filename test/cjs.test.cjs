const { test } = require("node:test");
const assert = require("node:assert/strict");
const lib = require("../dist/index.cjs");
const core = require("../dist/core.cjs");

test("CJS build exposes the same API", () => {
  assert.equal(typeof lib.getUsage, "function");
  assert.equal(typeof lib.estimateCost, "function");
  assert.equal(typeof core.createTariff, "function");
  assert.equal(core.getModel, undefined);
  const m = lib.getModel("openai:gpt-4o");
  assert.ok(m && m.limits.context > 0);
  assert.ok(lib.getUsage({ modelId: "openai:gpt-4o", usage: { input: 1000, output: 1000 } }).costUSD.totalUSD > 0);
});
