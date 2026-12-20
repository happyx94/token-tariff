import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, lookupModel } from "../dist/core.js";
import { getModel, getUsage, listModels, getDefaultCatalog } from "../dist/index.js";

const catalog = createCatalog([
  { provider: "anthropic", model: "claude-sonnet-4-5", limits: { context: 200000 } },
  { provider: "anthropic", model: "claude-sonnet-4-5-20250929", limits: { context: 200001 } },
  { provider: "anthropic", model: "claude-3-5-haiku", limits: { context: 1 } },
  { provider: "openai", model: "gpt-4.1", limits: { context: 2 } },
  { provider: "openai", model: "gpt-4o", limits: { context: 3 } },
  { provider: "azure", model: "gpt-4o", limits: { context: 4 } },
  { provider: "groq", model: "gpt-oss-120b", limits: { context: 5 } },
  { provider: "google", model: "gemini-2.5-flash", limits: { context: 6 } },
  { provider: "google-vertex", model: "gemini-2.5-flash", limits: { context: 7 } },
  { provider: "google-vertex-anthropic", model: "claude-sonnet-4-5@20250929", limits: { context: 8 } },
  { provider: "amazon-bedrock", model: "anthropic.claude-sonnet-4-5-20250929-v1:0", limits: { context: 9 } },
  { provider: "vercel", model: "alibaba/qwen-3-32b", limits: { context: 10 } },
  { provider: "openrouter", model: "meta-llama/llama-3.3-70b-instruct", limits: { context: 11 } },
  { provider: "xai", model: "grok-4", limits: { context: 12 } },
]);
const ctx = (id) => lookupModel(catalog, id)?.limits.context;

test("provider prefixes with ':' and '/'", () => {
  assert.equal(ctx("anthropic:claude-sonnet-4-5"), 200000);
  assert.equal(ctx("anthropic/claude-sonnet-4-5"), 200000);
  assert.equal(ctx("openai:gpt-4o"), 3);
  assert.equal(ctx("azure:gpt-4o"), 4);
  assert.equal(ctx("google-vertex:gemini-2.5-flash"), 7);
});

test("bare ids prefer the first-party provider", () => {
  assert.equal(ctx("gpt-4o"), 3);
  assert.equal(ctx("gemini-2.5-flash"), 6);
  assert.equal(ctx("claude-sonnet-4-5"), 200000);
});

test("case and whitespace are ignored", () => {
  assert.equal(ctx("  OpenAI:GPT-4o "), 3);
});

test("dot and dash version spellings", () => {
  assert.equal(ctx("anthropic/claude-sonnet-4.5"), 200000);
  assert.equal(ctx("claude-3.5-haiku"), 1);
  assert.equal(ctx("openai:gpt-4-1"), 2);
});

test("dated snapshots resolve exactly first, then fall back to the base id", () => {
  assert.equal(ctx("anthropic:claude-sonnet-4-5-20250929"), 200001);
  assert.equal(ctx("anthropic:claude-3-5-haiku-20241022"), 1);
  assert.equal(ctx("openai:gpt-4o-2099-01-01"), 3);
  assert.equal(ctx("xai:grok-4-latest"), 12);
});

test("provider aliases and AI SDK provider strings", () => {
  assert.equal(ctx("gemini:gemini-2.5-flash"), 6);
  assert.equal(ctx("vertex:gemini-2.5-flash"), 7);
  assert.equal(ctx("google.vertex.chat:gemini-2.5-flash"), 7);
  assert.equal(ctx("google.generative-ai:gemini-2.5-flash"), 6);
  assert.equal(ctx("openai.responses:gpt-4o"), 3);
  assert.equal(ctx("x-ai/grok-4"), 12);
  assert.equal(ctx("google.vertex.anthropic.messages:claude-sonnet-4-5@20250929"), 8);
  assert.equal(ctx("models/gemini-2.5-flash"), 6);
});

test("ids that contain ':' themselves", () => {
  assert.equal(ctx("anthropic.claude-sonnet-4-5-20250929-v1:0"), 9);
  assert.equal(ctx("bedrock:anthropic.claude-sonnet-4-5-20250929-v1:0"), 9);
});

test("gateway ids", () => {
  assert.equal(ctx("alibaba/qwen-3-32b"), 10);
  assert.equal(ctx("meta-llama/llama-3.3-70b-instruct"), 11);
});

test("provider given but model only elsewhere falls back to any provider", () => {
  const m = lookupModel(catalog, "openai:gpt-oss-120b");
  assert.equal(m?.provider, "groq");
});

test("unknown ids", () => {
  assert.equal(lookupModel(catalog, "openai:gpt-does-not-exist"), undefined);
  assert.equal(lookupModel(catalog, ""), undefined);
  assert.equal(lookupModel(catalog, undefined), undefined);
  assert.equal(lookupModel(catalog, "nope/nothing"), undefined);
});

// Bundled data. Checks shape, not exact prices, so daily refreshes don't break them.
test("bundled data: well-known models resolve with limits and prices", () => {
  for (const id of ["openai:gpt-4o", "openai/gpt-4o-mini", "anthropic:claude-haiku-4-5", "google:gemini-2.5-flash", "gpt-4o"]) {
    const m = getModel(id);
    assert.ok(m, `missing ${id}`);
    assert.ok(m.limits.context > 0, `${id} context`);
    assert.ok(m.pricing && m.pricing.input > 0 && m.pricing.output > 0, `${id} pricing`);
    assert.match(m.id, /^[a-z0-9-]+:/);
  }
});

test("bundled data: AI Elements style calls", () => {
  const usage = { inputTokens: 1000, outputTokens: 500, reasoningTokens: 100, cachedInputTokens: 200 };
  const total = getUsage({ modelId: "openai:gpt-4o", usage: { input: usage.inputTokens, output: usage.outputTokens } }).costUSD?.totalUSD;
  assert.ok(total > 0);
  const input = getUsage({ modelId: "openai:gpt-4o", usage: { input: 1000, output: 0 } }).costUSD?.totalUSD;
  const reasoning = getUsage({ modelId: "openai:gpt-4o", usage: { reasoningTokens: 100 } }).costUSD?.totalUSD;
  const cache = getUsage({ modelId: "openai:gpt-4o", usage: { cacheReads: 200, input: 0, output: 0 } }).costUSD?.totalUSD;
  assert.ok(input > 0 && reasoning > 0 && cache > 0);
  // The id used in the AI Elements docs example.
  assert.ok(getUsage({ modelId: "openai:gpt-5", usage: { input: 1000, output: 0 } }).costUSD?.totalUSD > 0);
  assert.equal(getUsage({ modelId: "nope:nothing", usage: { input: 1, output: 1 } }).costUSD?.totalUSD, undefined);
});

test("bundled data: catalog is non-trivial and listModels filters by provider", () => {
  const all = listModels();
  assert.ok(all.length > 500, `only ${all.length} models`);
  const anthropic = listModels({ provider: "anthropic" });
  assert.ok(anthropic.length > 3);
  assert.ok(anthropic.every((m) => m.provider === "anthropic"));
  assert.deepEqual(listModels({ provider: "nope" }), []);
  assert.equal(getDefaultCatalog(), getDefaultCatalog());
});
