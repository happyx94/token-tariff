import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, createTariff, toBuckets, usageWithMetadata } from "../dist/core.js";

// Shapes below follow what @ai-sdk/amazon-bedrock (2.x, 3.x), @ai-sdk/google (1.x, 2.x) and
// @ai-sdk/anthropic (2.x) put in usage and providerMetadata. USD per 1M tokens.
const catalog = createCatalog([
  {
    provider: "amazon-bedrock",
    model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    limits: { context: 200_000 },
    pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
  {
    provider: "google",
    model: "gemini-9-flash",
    limits: { context: 1_000_000 },
    pricing: { input: 0.5, output: 3, cacheRead: 0.05 },
  },
  {
    provider: "anthropic",
    model: "claude-haiku-4-5",
    limits: { context: 200_000 },
    pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
]);
const t = createTariff(catalog);
const M = 1e-6;
const close = (a, b) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-12, `${a} != ${b}`);
const BEDROCK = "amazon-bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0";
const GEMINI = "google:gemini-9-flash";

const buckets = (usage, pm) => {
  const { input, output, reasoning, cacheRead, cacheWrite } = toBuckets(usageWithMetadata(usage, pm));
  return { input, output, reasoning, cacheRead, cacheWrite };
};

// ---------- Amazon Bedrock ----------

test("AI SDK 4 Bedrock: cache reads and writes come from providerMetadata.bedrock.usage", () => {
  const usage = { promptTokens: 1200, completionTokens: 80 };
  const pm = { bedrock: { usage: { cacheReadInputTokens: 3000, cacheWriteInputTokens: 500 } } };
  assert.deepEqual(buckets(usage, pm), { input: 1200, output: 80, reasoning: 0, cacheRead: 3000, cacheWrite: 500 });
  const c = t.estimateCost({ modelId: BEDROCK, usage, providerMetadata: pm });
  close(c.totalUSD, (1200 * 1 + 80 * 5 + 3000 * 0.1 + 500 * 1.25) * M);
  // Without metadata the cache traffic is missing, which is what 0.6.0 did.
  close(t.estimateCost({ modelId: BEDROCK, usage }).totalUSD, (1200 + 400) * M);
});

test("AI SDK 4 Bedrock: NaN cache counts (none in the response) leave usage alone", () => {
  const usage = { promptTokens: 1200, completionTokens: 80 };
  const pm = { bedrock: { usage: { cacheReadInputTokens: NaN, cacheWriteInputTokens: NaN }, trace: {} } };
  assert.equal(usageWithMetadata(usage, pm), usage);
  // Only writes in a stream: reads default to 0.
  const w = { bedrock: { usage: { cacheReadInputTokens: NaN, cacheWriteInputTokens: 900 } } };
  assert.deepEqual(buckets(usage, w), { input: 1200, output: 80, reasoning: 0, cacheRead: 0, cacheWrite: 900 });
});

test("AI SDK 5 Bedrock: inputTokens excludes cache reads, writes come from metadata", () => {
  // inputTokens is Converse's own (cache excluded), cachedInputTokens is cacheReadInputTokens.
  const usage = { inputTokens: 5000, outputTokens: 120, totalTokens: 5120, cachedInputTokens: 2000 };
  const pm = { bedrock: { usage: { cacheWriteInputTokens: 700 }, stopSequence: null } };
  assert.deepEqual(buckets(usage, pm), { input: 5000, output: 120, reasoning: 0, cacheRead: 2000, cacheWrite: 700 });
  // generateText always sets providerMetadata.bedrock; with no writes the reads still stay additive.
  const noWrites = { bedrock: { stopSequence: null } };
  assert.deepEqual(buckets(usage, noWrites), { input: 5000, output: 120, reasoning: 0, cacheRead: 2000, cacheWrite: 0 });
  // Without metadata the reads are taken out of inputTokens (OpenAI-style reading).
  assert.equal(toBuckets(usage).input, 3000);
  close(t.estimateCost({ modelId: BEDROCK, usage, providerMetadata: pm }).inputUSD, 5000 * M);
});

test("AI SDK 5 Bedrock through AI Gateway is left alone", () => {
  const usage = { inputTokens: 5000, outputTokens: 120, cachedInputTokens: 2000 };
  const pm = { bedrock: { usage: { cacheWriteInputTokens: 700 } }, gateway: { cost: "0.01" } };
  assert.equal(usageWithMetadata(usage, pm), usage);
});

// A Bedrock streamText step on AI SDK 5 only gets providerMetadata.bedrock when the response had
// cache writes or a trace (@ai-sdk/amazon-bedrock 3.x doStream). Its inputTokens still leaves out reads.
const bedrockStreamV5 = { inputTokens: 5000, outputTokens: 120, totalTokens: 5120, cachedInputTokens: 2000 };

test("AI SDK 5 Bedrock stream with no metadata: a Bedrock model keeps cache reads additive", () => {
  const c = t.estimateCost({ modelId: BEDROCK, usage: bedrockStreamV5 });
  close(c.inputUSD, 5000 * M);
  close(c.cacheReadUSD, 2000 * 0.1 * M);
  close(c.totalUSD, (5000 + 120 * 5 + 2000 * 0.1) * M);
  // Same through the positional form and with a bare Bedrock id.
  close(t.estimateCost(BEDROCK, bedrockStreamV5).inputUSD, 5000 * M);
  close(t.estimateCost("us.anthropic.claude-haiku-4-5-20251001-v1:0", bedrockStreamV5).inputUSD, 5000 * M);
});

test("provider option: usage is read with that provider's rules", () => {
  // No Bedrock entry for this id, so it's priced at the Anthropic rate, but Bedrock counted the tokens.
  const c = t.estimateCost({ modelId: "claude-haiku-4-5", usage: bedrockStreamV5, provider: "amazon-bedrock" });
  close(c.inputUSD, 5000 * M);
  // Without it, the reads come out of inputTokens as for most providers.
  close(t.estimateCost({ modelId: "claude-haiku-4-5", usage: bedrockStreamV5 }).inputUSD, 3000 * M);
  // Aliases and AI SDK provider names work.
  for (const provider of ["bedrock", "Amazon-Bedrock", "aws", "bedrock.converse"])
    close(t.estimateCost({ modelId: "claude-haiku-4-5", usage: bedrockStreamV5, provider }).inputUSD, 5000 * M);
});

test("provider option: the model is looked up in that provider first", () => {
  const catalog2 = createCatalog([
    { provider: "anthropic", model: "claude-x", limits: { context: 1000 }, pricing: { input: 1, output: 5 } },
    { provider: "amazon-bedrock", model: "claude-x", limits: { context: 1000 }, pricing: { input: 1.1, output: 5.5 } },
  ]);
  const t2 = createTariff(catalog2);
  const usage = { inputTokens: 1000, outputTokens: 100 };
  close(t2.estimateCost({ modelId: "claude-x", usage }).totalUSD, (1000 + 500) * M);
  close(t2.estimateCost({ modelId: "claude-x", usage, provider: "bedrock" }).totalUSD, (1100 + 550) * M);
  close(t2.getUsage({ modelId: "claude-x", usage, provider: "bedrock" }).costUSD.totalUSD, (1100 + 550) * M);
  // An unknown provider falls back to the normal lookup.
  close(t2.estimateCost({ modelId: "claude-x", usage, provider: "nope" }).totalUSD, (1000 + 500) * M);
});

test("Bedrock provider does not change other usage shapes", () => {
  const opts = { provider: "amazon-bedrock" };
  // AI SDK 6 and later report the split themselves.
  const v6 = { inputTokens: 7000, outputTokens: 120, inputTokenDetails: { noCacheTokens: 5000, cacheReadTokens: 2000 } };
  assert.equal(usageWithMetadata(v6, undefined, opts), v6);
  // AI SDK 4 with no metadata: promptTokens already leaves out the cache, nothing to fix.
  const v4 = { promptTokens: 1200, completionTokens: 80 };
  assert.equal(usageWithMetadata(v4, undefined, opts), v4);
  // Through AI Gateway the counts are the gateway's, so they are left as reported.
  assert.equal(usageWithMetadata(bedrockStreamV5, { gateway: { cost: "0.01" } }, opts), bedrockStreamV5);
  // Another provider leaves AI SDK 5 usage alone.
  assert.equal(usageWithMetadata(bedrockStreamV5, undefined, { provider: "openai" }), bedrockStreamV5);
  assert.deepEqual(usageWithMetadata(bedrockStreamV5, undefined, opts), {
    input: 5000,
    output: 120,
    reasoningTokens: 0,
    cacheReads: 2000,
    cacheWrites: 0,
  });
  // NaN counts stay unpriced.
  const nan = { inputTokens: NaN, outputTokens: 120, cachedInputTokens: 2000 };
  assert.equal(usageWithMetadata(nan, undefined, opts), nan);
});

test("steps: AI SDK 5 Bedrock stream steps with no metadata", () => {
  // AI SDK 5 steps carry no model; response.modelId is the Bedrock id when the provider sends none.
  const steps = [
    { usage: bedrockStreamV5, response: { modelId: "us.anthropic.claude-haiku-4-5-20251001-v1:0" } },
    {
      usage: { inputTokens: 300, outputTokens: 40, cachedInputTokens: 7000 },
      response: { modelId: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
      providerMetadata: { bedrock: { usage: { cacheWriteInputTokens: 100 } } },
    },
  ];
  const r = t.estimateStepsCost(steps);
  assert.deepEqual(r.unpriced, []);
  close(r.steps[0].inputUSD, 5000 * M);
  close(r.steps[1].inputUSD, 300 * M);
  close(r.inputUSD, 5300 * M);
  close(r.cacheReadUSD, 9000 * 0.1 * M);

  // A plain id with the provider option: Anthropic's price, Bedrock's counting.
  const plain = [{ usage: bedrockStreamV5, response: { modelId: "claude-haiku-4-5" } }];
  close(t.estimateStepsCost(plain, { provider: "amazon-bedrock" }).steps[0].inputUSD, 5000 * M);
  close(t.estimateStepsCost(plain).steps[0].inputUSD, 3000 * M);

  const tracker = t.createStepCostTracker({ provider: "bedrock" });
  tracker.onStepFinish(plain[0]);
  close(tracker.total().inputUSD, 5000 * M);
});

test("steps: provider option looks the step's model up in that provider", () => {
  const catalog2 = createCatalog([
    { provider: "anthropic", model: "claude-x", limits: { context: 1000 }, pricing: { input: 1, output: 5 } },
    { provider: "amazon-bedrock", model: "claude-x", limits: { context: 1000 }, pricing: { input: 1.1, output: 5.5 } },
  ]);
  const t2 = createTariff(catalog2);
  const step = { usage: { inputTokens: 1000, outputTokens: 100 }, response: { modelId: "claude-x" } };
  assert.equal(t2.estimateStepsCost([step]).steps[0].model, "anthropic:claude-x");
  const r = t2.estimateStepsCost([step], { provider: "bedrock" });
  assert.equal(r.steps[0].model, "amazon-bedrock:claude-x");
  close(r.totalUSD, (1100 + 550) * M);
  // The fallback modelId is looked up in the hint too, for steps with no id.
  const noId = { usage: { inputTokens: 1000, outputTokens: 100 } };
  assert.equal(t2.estimateStepsCost([noId], { provider: "bedrock", modelId: "claude-x" }).steps[0].model, "amazon-bedrock:claude-x");
  // AI SDK 6 and later steps name their own provider, which wins over the option.
  const own = { ...step, model: { provider: "anthropic.messages", modelId: "claude-x" } };
  assert.equal(t2.estimateStepsCost([own], { provider: "bedrock" }).steps[0].model, "anthropic:claude-x");
});

test("raw Bedrock Converse usage keeps its cache counts with a Bedrock model", () => {
  const raw = { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 8000, cacheWriteInputTokens: 500 };
  const want = (1000 * 1 + 100 * 5 + 8000 * 0.1 + 500 * 1.25) * M;
  close(t.estimateCost({ modelId: BEDROCK, usage: raw }).totalUSD, want);
  close(t.estimateCost({ modelId: BEDROCK, usage: raw, provider: "bedrock" }).totalUSD, want);
  close(t.estimateCost({ modelId: "claude-haiku-4-5", usage: raw, provider: "bedrock" }).totalUSD, want);
});

test("provider option turns the Bedrock rule off for usage counted the OpenAI way", () => {
  // inputTokens includes the 2000 reads here (an OpenAI-compatible proxy in front of Bedrock).
  const proxied = { inputTokens: 5000, outputTokens: 120, cachedInputTokens: 2000 };
  const t3 = createTariff(
    createCatalog([
      { provider: "amazon-bedrock", model: "us.anthropic.claude-haiku-4-5-20251001-v1:0", limits: { context: 200_000 }, pricing: { input: 1, output: 5, cacheRead: 0.1 } },
      { provider: "openai", model: "gpt-x", limits: { context: 1000 }, pricing: { input: 1, output: 1 } },
    ]),
  );
  close(t3.estimateCost({ modelId: BEDROCK, usage: proxied }).inputUSD, 5000 * M);
  close(t3.estimateCost({ modelId: BEDROCK, usage: proxied, provider: "openai" }).inputUSD, 3000 * M);
  // A provider the catalog doesn't know doesn't override the model's.
  close(t3.estimateCost({ modelId: BEDROCK, usage: proxied, provider: "nope" }).inputUSD, 5000 * M);
});

test("getTokenCosts takes the provider option", () => {
  const c = t.getTokenCosts({ modelId: "claude-haiku-4-5", usage: bedrockStreamV5, provider: "amazon-bedrock" });
  close(c.inputUSD, 5000 * M);
  close(c.inputTokenUSD, 5000 * M);
});

test("steps: provider option with AI SDK 4 metadata, AI Gateway and AI SDK 6 steps", () => {
  // AI SDK 4: promptTokens leaves out the cache, metadata adds it once.
  const v4 = {
    usage: { promptTokens: 1200, completionTokens: 80 },
    response: { modelId: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
    providerMetadata: { bedrock: { usage: { cacheReadInputTokens: 3000, cacheWriteInputTokens: 500 } } },
  };
  const r4 = t.estimateStepsCost([v4], { provider: "bedrock" });
  close(r4.totalUSD, (1200 * 1 + 80 * 5 + 3000 * 0.1 + 500 * 1.25) * M);
  // Through AI Gateway the counts are left as the gateway reported them.
  const gw = {
    usage: bedrockStreamV5,
    response: { modelId: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
    providerMetadata: { gateway: { cost: "0.01" } },
  };
  close(t.estimateStepsCost([gw], { provider: "bedrock" }).steps[0].inputUSD, 3000 * M);
  // AI SDK 6: the usage has its own split; the option changes nothing.
  const v6 = {
    usage: {
      inputTokens: 7000,
      outputTokens: 120,
      inputTokenDetails: { noCacheTokens: 5000, cacheReadTokens: 2000 },
      raw: { inputTokens: 5000, outputTokens: 120, cacheReadInputTokens: 2000 },
    },
    model: { provider: "amazon-bedrock", modelId: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
    response: { modelId: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
  };
  const a = t.estimateStepsCost([v6]);
  const b = t.estimateStepsCost([v6], { provider: "bedrock" });
  close(a.inputUSD, 5000 * M);
  close(b.totalUSD, a.totalUSD);
});

// ---------- Google and Vertex ----------

const geminiV5 = {
  usage: { inputTokens: 10_000, outputTokens: 300, totalTokens: 11_500, reasoningTokens: 1200, cachedInputTokens: 6000 },
  providerMetadata: {
    google: {
      groundingMetadata: null,
      urlContextMetadata: null,
      safetyRatings: null,
      usageMetadata: {
        promptTokenCount: 10_000,
        candidatesTokenCount: 300,
        totalTokenCount: 11_500,
        thoughtsTokenCount: 1200,
        cachedContentTokenCount: 6000,
        promptTokensDetails: [{ modality: "TEXT", tokenCount: 10_000 }],
        candidatesTokensDetails: [{ modality: "TEXT", tokenCount: 300 }],
        trafficType: "ON_DEMAND",
      },
    },
  },
};

test("AI SDK 5 Google: thinking tokens are not taken out of outputTokens", () => {
  const { usage, providerMetadata: pm } = geminiV5;
  assert.deepEqual(buckets(usage, pm), { input: 4000, output: 300, reasoning: 1200, cacheRead: 6000, cacheWrite: 0 });
  // Without metadata, reasoning larger than outputTokens is read as additive too.
  assert.equal(toBuckets(usage).output, 300);
  assert.equal(toBuckets(usage).reasoning, 1200);
  // Reasoning inside the total (OpenAI) is still taken out of it.
  assert.equal(toBuckets({ inputTokens: 10, outputTokens: 300, reasoningTokens: 200 }).output, 100);
  const c = t.estimateCost({ modelId: GEMINI, usage, providerMetadata: pm });
  close(c.totalUSD, (4000 * 0.5 + 300 * 3 + 1200 * 3 + 6000 * 0.05) * M);
});

test("AI SDK 5 Google: same reading through AI Gateway", () => {
  const viaGw = { ...geminiV5.providerMetadata, gateway: { cost: "0.004", routing: { finalProvider: "vertex" } } };
  assert.deepEqual(buckets(geminiV5.usage, viaGw), buckets(geminiV5.usage, geminiV5.providerMetadata));
});

test("AI SDK 5 Google: usageMetadata without candidates falls back to outputTokens", () => {
  const pm = { google: { usageMetadata: { promptTokenCount: 800, thoughtsTokenCount: 50 } } };
  const usage = { inputTokens: 800, outputTokens: 40, reasoningTokens: 50 };
  assert.deepEqual(buckets(usage, pm), { input: 800, output: 40, reasoning: 50, cacheRead: 0, cacheWrite: 0 });
  // usageMetadata: null (no usage in the response) leaves usage alone.
  assert.equal(usageWithMetadata(usage, { google: { usageMetadata: null } }), usage);
});

test("missing or NaN counts stay unpriced rather than free", () => {
  const v4 = { promptTokens: NaN, completionTokens: NaN };
  assert.equal(usageWithMetadata(v4, { bedrock: { usage: { cacheReadInputTokens: 10, cacheWriteInputTokens: 0 } } }), v4);
  const v5 = { outputTokens: 0, cachedInputTokens: undefined };
  assert.equal(usageWithMetadata(v5, { bedrock: { stopSequence: "END" } }), v5);
});

test("AI SDK 4 Google: metadata has no token counts, usage is left alone", () => {
  const usage = { promptTokens: 900, completionTokens: 60 };
  assert.equal(usageWithMetadata(usage, { google: { groundingMetadata: null, safetyRatings: null } }), usage);
});

test("steps: a Gemini step is priced with its thinking tokens", () => {
  const step = { stepType: "initial", ...geminiV5, response: { modelId: "gemini-9-flash" } };
  const r = t.estimateStepsCost({ steps: [step] }, { modelId: GEMINI });
  close(r.totalUSD, (4000 * 0.5 + 300 * 3 + 1200 * 3 + 6000 * 0.05) * M);
});

// ---------- Anthropic through AI Gateway (AI SDK 5) ----------

test("AI SDK 5 Anthropic through AI Gateway: input side read from Anthropic's raw usage", () => {
  const raw = {
    input_tokens: 1500,
    cache_creation_input_tokens: 4000,
    cache_read_input_tokens: 9000,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 4000 },
    output_tokens: 1,
    service_tier: "standard",
  };
  const pm = { anthropic: { usage: raw, cacheCreationInputTokens: 4000 }, gateway: { cost: "0.02" } };
  // inputTokens is an arbitrary value here, to show the gateway's own count is not used for the split; output comes from the SDK usage
  // (raw output_tokens is the message_start count in a stream).
  const usage = { inputTokens: 14_500, outputTokens: 220, cachedInputTokens: 9000 };
  const u = usageWithMetadata(usage, pm);
  assert.deepEqual(
    { ...toBuckets(u) },
    { input: 1500, output: 220, reasoning: 0, cacheRead: 9000, cacheWrite: 4000, cacheWrite1h: 4000 },
  );
  // No raw usage: nothing to check against, so the usage is left alone.
  const bare = { anthropic: { cacheCreationInputTokens: 4000 }, gateway: { cost: "0.02" } };
  assert.equal(usageWithMetadata(usage, bare), usage);
});
