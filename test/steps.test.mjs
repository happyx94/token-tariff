import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, createTariff, usageWithMetadata } from "../dist/core.js";
import { estimateStepsCost, createStepCostTracker } from "../dist/index.js";

// Fixed prices so the numbers are easy to check. USD per 1M tokens.
const catalog = createCatalog([
  {
    provider: "anthropic",
    model: "claude-haiku-4-5",
    limits: { context: 200_000 },
    pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
  {
    provider: "openai",
    model: "gpt-6",
    limits: { context: 400_000 },
    pricing: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  },
  {
    provider: "openai",
    model: "gpt-6-mini",
    limits: { context: 400_000 },
    pricing: { input: 0.25, output: 2, cacheRead: 0.025 },
  },
  {
    provider: "amazon-bedrock",
    model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    limits: { context: 200_000 },
    pricing: { input: 1.1, output: 5.5, cacheRead: 0.11, cacheWrite: 1.375 },
  },
  {
    provider: "google",
    model: "gemini-9-pro",
    limits: { context: 1_000_000 },
    pricing: { input: 2, output: 12, tiers: [{ above: 200_000, input: 4, output: 18 }] },
  },
  // The same open model at several hosts, to check a step stays with its own provider.
  { provider: "azure", model: "gpt-oss-120b", limits: { context: 131_072 }, pricing: { input: 0.2, output: 0.8 } },
  { provider: "vercel", model: "openai/gpt-oss-120b", limits: { context: 131_072 }, pricing: { input: 0.12, output: 0.6 } },
  { provider: "groq", model: "openai/gpt-oss-120b", limits: { context: 131_072 }, pricing: { input: 0.15, output: 0.75 } },
  { provider: "deepseek", model: "deepseek-v4-flash", limits: { context: 128_000 }, pricing: { input: 0.15, output: 0.6 } },
  { provider: "openrouter", model: "deepseek/deepseek-v4-flash", limits: { context: 128_000 }, pricing: { input: 0.09, output: 0.4 } },
]);
const t = createTariff(catalog);
const M = 1e-6;
const close = (a, b) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-12, `${a} != ${b}`);

// ---------- AI SDK 4: generateText result. usage is the sum of the steps, cache counts sit in providerMetadata. ----------
const v4Steps = [
  {
    stepType: "initial",
    text: "",
    toolCalls: [{ type: "tool-call", toolCallId: "toolu_01", toolName: "weather", args: { city: "Oslo" } }],
    toolResults: [{ type: "tool-result", toolCallId: "toolu_01", toolName: "weather", args: { city: "Oslo" }, result: { c: 3 } }],
    finishReason: "tool-calls",
    usage: { promptTokens: 1200, completionTokens: 80, totalTokens: 1280 },
    warnings: [],
    request: {},
    response: { id: "msg_01", timestamp: new Date(0), modelId: "claude-haiku-4-5-20251001", headers: {}, messages: [] },
    providerMetadata: { anthropic: { cacheCreationInputTokens: 4000, cacheReadInputTokens: 0 } },
    experimental_providerMetadata: { anthropic: { cacheCreationInputTokens: 4000, cacheReadInputTokens: 0 } },
    isContinued: false,
  },
  {
    stepType: "tool-result",
    text: "3 degrees in Oslo.",
    toolCalls: [],
    toolResults: [],
    finishReason: "stop",
    usage: { promptTokens: 300, completionTokens: 150, totalTokens: 450 },
    warnings: [],
    request: {},
    response: { id: "msg_02", timestamp: new Date(0), modelId: "claude-haiku-4-5-20251001", headers: {}, messages: [] },
    providerMetadata: { anthropic: { cacheCreationInputTokens: 0, cacheReadInputTokens: 4000 } },
    experimental_providerMetadata: { anthropic: { cacheCreationInputTokens: 0, cacheReadInputTokens: 4000 } },
    isContinued: false,
  },
];
const v4Result = {
  text: "3 degrees in Oslo.",
  usage: { promptTokens: 1500, completionTokens: 230, totalTokens: 1730 },
  steps: v4Steps,
  response: v4Steps[1].response,
  providerMetadata: v4Steps[1].providerMetadata,
};

test("AI SDK 4: steps priced with Anthropic cache counts from providerMetadata", () => {
  const r = t.estimateStepsCost(v4Result);
  assert.equal(r.steps.length, 2);
  assert.deepEqual(
    r.steps.map((s) => [s.step, s.model]),
    [
      [0, "anthropic:claude-haiku-4-5"],
      [1, "anthropic:claude-haiku-4-5"],
    ],
  );
  // step 0: 1200 input + 80 output + 4000 cache writes (Anthropic promptTokens excludes cache)
  close(r.steps[0].totalUSD, (1200 * 1 + 80 * 5 + 4000 * 1.25) * M);
  // step 1: 300 input + 150 output + 4000 cache reads
  close(r.steps[1].totalUSD, (300 * 1 + 150 * 5 + 4000 * 0.1) * M);
  close(r.totalUSD, (6600 + 1450) * M);
  close(r.cacheWriteUSD, 5000 * M);
  close(r.cacheReadUSD, 400 * M);
  assert.deepEqual(r.unpriced, []);
  // Pricing the summed usage instead misses all cache traffic.
  close(t.estimateCost({ modelId: "anthropic:claude-haiku-4-5", usage: v4Result.usage }).totalUSD, 2650 * M);
  // An awaited steps array gives the same answer.
  assert.deepEqual(t.estimateStepsCost(v4Steps), r);
});

test("AI SDK 4: OpenAI cachedPromptTokens and reasoningTokens from providerMetadata", () => {
  const step = {
    stepType: "initial",
    usage: { promptTokens: 2000, completionTokens: 200, totalTokens: 2200 },
    response: { id: "chatcmpl-1", timestamp: new Date(0), modelId: "gpt-6", headers: {} },
    providerMetadata: { openai: { cachedPromptTokens: 1024, reasoningTokens: 64 } },
  };
  const r = t.estimateStepsCost({ steps: [step] });
  close(r.steps[0].inputUSD, 976 * 2 * M);
  close(r.steps[0].cacheReadUSD, 1024 * 0.2 * M);
  close(r.steps[0].outputUSD, 136 * 10 * M);
  close(r.steps[0].reasoningUSD, 64 * 10 * M);
  close(r.totalUSD, (1952 + 204.8 + 1360 + 640) * M);
  // estimateCost reads the same metadata for a single call.
  close(
    t.estimateCost({ modelId: "openai:gpt-6", usage: step.usage, providerMetadata: step.providerMetadata }).totalUSD,
    r.totalUSD,
  );
});

test("AI SDK 4 streams without a response model id use the modelId option", () => {
  const step = { usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, response: { id: "x", headers: {} } };
  assert.deepEqual(t.estimateStepsCost([step]).unpriced, [0]);
  const r = t.estimateStepsCost([step], { modelId: "openai:gpt-6-mini" });
  assert.equal(r.steps[0].model, "openai:gpt-6-mini");
  close(r.totalUSD, (10 * 0.25 + 5 * 2) * M);
});

// ---------- AI SDK 5: usage is the last step, totalUsage the sum. Anthropic inputTokens excludes cache. ----------
const anthropicRawV5 = (input, out, read, w5m, w1h) => ({
  input_tokens: input,
  cache_creation_input_tokens: w5m + w1h,
  cache_read_input_tokens: read,
  cache_creation: { ephemeral_5m_input_tokens: w5m, ephemeral_1h_input_tokens: w1h },
  output_tokens: out,
  service_tier: "standard",
});
const v5Steps = [
  {
    content: [{ type: "tool-call", toolCallId: "call_1", toolName: "search", input: { q: "x" } }],
    finishReason: "tool-calls",
    usage: { inputTokens: 900, outputTokens: 120, totalTokens: 1020, reasoningTokens: 40, cachedInputTokens: 512 },
    warnings: [],
    request: {},
    response: { id: "resp_1", timestamp: new Date(0), modelId: "gpt-6-mini", headers: {}, messages: [] },
    providerMetadata: { openai: { responseId: "resp_1", serviceTier: "default" } },
  },
  {
    content: [{ type: "text", text: "Done." }],
    finishReason: "stop",
    usage: { inputTokens: 1200, outputTokens: 80, totalTokens: 1280, cachedInputTokens: 0 },
    warnings: [],
    request: {},
    response: { id: "msg_1", timestamp: new Date(0), modelId: "claude-haiku-4-5-20251001", headers: {}, messages: [] },
    providerMetadata: {
      anthropic: {
        usage: anthropicRawV5(1200, 80, 0, 0, 4000),
        cacheCreationInputTokens: 4000,
        stopSequence: null,
      },
    },
  },
];
const sumV5 = { inputTokens: 2100, outputTokens: 200, totalTokens: 2300, reasoningTokens: 40, cachedInputTokens: 512 };
const v5Result = { text: "Done.", usage: v5Steps[1].usage, totalUsage: sumV5, steps: v5Steps, providerMetadata: v5Steps[1].providerMetadata };

test("AI SDK 5: two models in one run, each priced at its own rate; 1h writes from anthropic.usage", () => {
  const r = t.estimateStepsCost(v5Result);
  assert.deepEqual(
    r.steps.map((s) => s.model),
    ["openai:gpt-6-mini", "anthropic:claude-haiku-4-5"],
  );
  // OpenAI v5 usage: cached input is part of inputTokens, reasoning part of outputTokens.
  close(r.steps[0].totalUSD, (388 * 0.25 + 512 * 0.025 + 80 * 2 + 40 * 2) * M);
  // Anthropic v5: 1200 uncached input, 4000 1h cache writes at 2x input.
  close(r.steps[1].cacheWriteUSD, 4000 * 2 * M);
  close(r.steps[1].totalUSD, (1200 + 400 + 8000) * M);
  close(r.totalUSD, r.steps[0].totalUSD + r.steps[1].totalUSD);
  // Neither usage (last step) nor totalUsage (sum) is read.
  assert.deepEqual(t.estimateStepsCost({ ...v5Result, usage: { inputTokens: 1e9 }, totalUsage: { inputTokens: 1e9 } }), r);
});

test("AI SDK 5: Anthropic cache reads are not taken out of inputTokens when metadata says Anthropic", () => {
  const usage = { inputTokens: 300, outputTokens: 10, totalTokens: 310, cachedInputTokens: 200 };
  const pm = { anthropic: { usage: anthropicRawV5(300, 10, 200, 0, 0), cacheCreationInputTokens: 0 } };
  const c = t.estimateCost({ modelId: "anthropic:claude-haiku-4-5", usage, providerMetadata: pm });
  close(c.inputUSD, 300 * M);
  close(c.cacheReadUSD, 200 * 0.1 * M);
  // Without metadata the old OpenAI-style reading applies.
  close(t.estimateCost({ modelId: "anthropic:claude-haiku-4-5", usage }).inputUSD, 100 * M);
  // Through AI Gateway the input side comes from Anthropic's raw usage, not the gateway's counts.
  assert.deepEqual(usageWithMetadata(usage, { ...pm, gateway: { cost: "0.1" } }), {
    input: 300,
    output: 10,
    reasoningTokens: 0,
    cacheReads: 200,
    cacheWrites: 0,
  });
  const viaGw = { usage: { ...usage, inputTokens: 500, cachedInputTokens: 0 }, response: { modelId: "anthropic/claude-haiku-4.5" }, providerMetadata: { ...pm, gateway: { cost: "0.1" } } };
  const g = t.estimateStepsCost([viaGw]);
  close(g.steps[0].inputUSD, 300 * M);
  close(g.steps[0].cacheReadUSD, 200 * 0.1 * M);
  close(g.reported.totalUSD, 0.1);
});

test("estimateCost: summed usage with last-step metadata is a mismatch; price the steps instead", () => {
  // AI SDK 4: result.usage is the sum, result.providerMetadata only the last step.
  const mixed = t.estimateCost({ modelId: "anthropic:claude-haiku-4-5", usage: v4Result.usage, providerMetadata: v4Result.providerMetadata });
  assert.notEqual(mixed.totalUSD, t.estimateStepsCost(v4Result).totalUSD);
});

// ---------- AI SDK 6: stepNumber and model on each step, usage with details and raw. ----------
const v6Usage = (noCache, read, write, text, reasoning, raw) => ({
  inputTokens: noCache + read + write,
  inputTokenDetails: { noCacheTokens: noCache, cacheReadTokens: read, cacheWriteTokens: write },
  outputTokens: text + reasoning,
  outputTokenDetails: { textTokens: text, reasoningTokens: reasoning },
  totalTokens: noCache + read + write + text + reasoning,
  raw,
});
const v6Steps = [
  {
    stepNumber: 0,
    model: { provider: "anthropic.messages", modelId: "claude-haiku-4-5" },
    content: [],
    finishReason: "tool-calls",
    rawFinishReason: "tool_use",
    usage: v6Usage(1000, 0, 2000, 50, 0, {
      input_tokens: 1000,
      cache_creation_input_tokens: 2000,
      cache_read_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 2000 },
      output_tokens: 50,
    }),
    warnings: [],
    request: {},
    response: { id: "msg_a", timestamp: new Date(0), modelId: "claude-haiku-4-5-20251001", headers: {}, messages: [] },
    providerMetadata: { anthropic: { cacheCreationInputTokens: 2000 } },
  },
  {
    stepNumber: 1,
    model: { provider: "anthropic.messages", modelId: "claude-haiku-4-5" },
    content: [],
    finishReason: "stop",
    rawFinishReason: "end_turn",
    usage: v6Usage(200, 2000, 0, 100, 0, {
      input_tokens: 200,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 2000,
      output_tokens: 100,
    }),
    warnings: [],
    request: {},
    response: { id: "msg_b", timestamp: new Date(0), modelId: "claude-haiku-4-5-20251001", headers: {}, messages: [] },
    providerMetadata: { anthropic: { cacheCreationInputTokens: 0 } },
  },
];
// totalUsage is summed and drops raw, so its writes would be priced at the 5m rate.
const v6Total = { ...v6Usage(1200, 2000, 2000, 150, 0), raw: undefined };
const v6Result = { usage: v6Steps[1].usage, totalUsage: v6Total, steps: v6Steps };
const v6Expected = (1000 + 250 + 2000 * 2 + 200 + 500 + 200) * M;

test("AI SDK 6: per-step raw usage keeps the 1h price that totalUsage loses", () => {
  const r = t.estimateStepsCost(v6Result);
  assert.deepEqual(
    r.steps.map((s) => [s.step, s.model]),
    [
      [0, "anthropic:claude-haiku-4-5"],
      [1, "anthropic:claude-haiku-4-5"],
    ],
  );
  close(r.totalUSD, v6Expected);
  const fromTotal = t.estimateCost({ modelId: "anthropic:claude-haiku-4-5", usage: v6Total }).totalUSD;
  close(fromTotal, v6Expected - 2000 * (2 - 1.25) * M);
});

test("AI SDK 7: usage is the sum again; still priced from steps", () => {
  const v7Result = { usage: v6Total, totalUsage: v6Total, steps: v6Steps, finalStep: v6Steps[1] };
  close(t.estimateStepsCost(v7Result).totalUSD, v6Expected);
});

test("each step gets its own long-context tier", () => {
  const step = (input) => ({
    stepNumber: 0,
    model: { provider: "google.generative-ai", modelId: "gemini-9-pro" },
    usage: v6Usage(input, 0, 0, 1000, 0),
    response: { modelId: "gemini-9-pro" },
  });
  const r = t.estimateStepsCost([step(150_000), { ...step(150_000), stepNumber: 1 }]);
  // Both steps stay under the 200K tier; the summed 300K prompt would not.
  close(r.totalUSD, 2 * (150_000 * 2 + 1000 * 12) * M);
});

test("model choice: response id within the step's provider, then the requested id", () => {
  // Response id that the provider doesn't list falls back to the requested model.
  const s = {
    stepNumber: 0,
    model: { provider: "openai.responses", modelId: "gpt-6-mini" },
    usage: v6Usage(100, 0, 0, 10, 0),
    response: { modelId: "gpt-6-mini-2026-12-01-preview" },
  };
  assert.equal(t.estimateStepsCost(s).steps[0].model, "openai:gpt-6-mini");
  // Response id is only tried in the step's own provider: an OpenAI step answering as "claude-haiku-4-5" stays OpenAI.
  const odd = { ...s, response: { modelId: "claude-haiku-4-5" } };
  assert.equal(t.estimateStepsCost(odd).steps[0].model, "openai:gpt-6-mini");
  // AI Gateway: provider "gateway", id with a slash.
  const gw = { ...s, model: { provider: "gateway", modelId: "anthropic/claude-haiku-4.5" }, response: { modelId: "anthropic/claude-haiku-4.5" } };
  assert.equal(t.estimateStepsCost(gw).steps[0].model, "anthropic:claude-haiku-4-5");
});

test("model choice: ids with a slash stay in the step's provider", () => {
  const groq = { stepNumber: 0, model: { provider: "groq.chat", modelId: "openai/gpt-oss-120b" }, usage: v6Usage(100, 0, 0, 10, 0), response: { modelId: "openai/gpt-oss-120b" } };
  assert.equal(t.estimateStepsCost(groq).steps[0].model, "groq:openai/gpt-oss-120b");
  const or = { ...groq, model: { provider: "openrouter", modelId: "deepseek/deepseek-v4-flash" }, response: { modelId: "deepseek/deepseek-v4-flash" } };
  assert.equal(t.estimateStepsCost(or).steps[0].model, "openrouter:deepseek/deepseek-v4-flash");
});

test("model choice: on AI SDK 4 and 5 the modelId option also picks the provider", () => {
  const u = { promptTokens: 100, completionTokens: 10, totalTokens: 110 };
  for (const id of ["gpt-oss-120b", "openai/gpt-oss-120b"]) {
    const r = t.estimateStepsCost([{ usage: u, response: { modelId: id } }], { modelId: "groq:openai/gpt-oss-120b" });
    assert.equal(r.steps[0].model, "groq:openai/gpt-oss-120b");
  }
});

// AI Gateway metadata on each step: costs as strings, routing to Bedrock on the second step.
const gwMeta = (provider, apiModelId, cost) => ({
  gateway: {
    routing: {
      originalModelId: "anthropic/claude-haiku-4.5",
      resolvedProvider: provider,
      resolvedProviderApiModelId: apiModelId,
      finalProvider: provider,
      modelAttempts: [
        {
          modelId: `${provider}:${apiModelId}`,
          success: true,
          providerAttempts: [{ provider, providerApiModelId: apiModelId, credentialType: "system", success: true }],
        },
      ],
    },
    cost,
    marketCost: cost,
    generationId: `gen_${provider}`,
  },
});

test("gateway: reported costs summed over steps; routing priced per step", () => {
  const base = { model: { provider: "gateway", modelId: "anthropic/claude-haiku-4.5" }, response: { modelId: "anthropic/claude-haiku-4.5" } };
  const steps = [
    { ...base, stepNumber: 0, usage: v6Usage(1000, 0, 0, 100, 0), providerMetadata: gwMeta("anthropic", "claude-haiku-4-5", "0.0015") },
    {
      ...base,
      stepNumber: 1,
      usage: v6Usage(1000, 0, 0, 100, 0),
      providerMetadata: gwMeta("bedrock", "us.anthropic.claude-haiku-4-5-20251001-v1:0", "0.00165"),
    },
  ];
  const r = t.estimateStepsCost({ steps });
  assert.equal(r.steps[0].pricedAs, undefined);
  assert.equal(r.steps[1].pricedAs, "amazon-bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0");
  close(r.totalUSD, (1000 + 500 + 1100 + 550) * M);
  close(r.reported.totalUSD, 0.00315);
  close(r.reported.marketUSD, 0.00315);
  assert.equal(r.reported.upstreamUSD, undefined);
  // A step with no gateway figure means no summed figure.
  const mixed = t.estimateStepsCost([steps[0], { ...steps[1], providerMetadata: undefined }]);
  assert.equal(mixed.reported, undefined);
});

test("unknown models: per-step cost where possible, no totals", () => {
  const r = t.estimateStepsCost([
    v6Steps[0],
    { stepNumber: 1, model: { provider: "acme", modelId: "m-1" }, usage: v6Usage(10, 0, 0, 10, 0), response: { modelId: "m-1" } },
  ]);
  assert.deepEqual(r.unpriced, [1]);
  assert.equal(r.totalUSD, undefined);
  assert.equal(r.inputUSD, undefined);
  assert.equal(r.steps[1].model, undefined);
  assert.ok(r.steps[0].totalUSD > 0);
});

test("inputs: single step, empty list, promise steps, odd values", () => {
  close(t.estimateStepsCost(v6Steps[0]).totalUSD, (1000 + 250 + 4000) * M);
  assert.deepEqual(t.estimateStepsCost([]), { steps: [], unpriced: [], totalUSD: 0 });
  assert.throws(() => t.estimateStepsCost({ steps: Promise.resolve([]) }), /await result\.steps/);
  assert.throws(() => t.estimateStepsCost(null), TypeError);
  assert.throws(() => t.estimateStepsCost("gpt-6"), TypeError);
  // stepNumber falls back to the index; a step with no usage is not priced as free.
  const r = t.estimateStepsCost([{ response: { modelId: "gpt-6" } }]);
  assert.equal(r.steps[0].step, 0);
  assert.equal(r.steps[0].model, "openai:gpt-6");
  assert.deepEqual(r.unpriced, [0]);
  assert.equal(r.totalUSD, undefined);
});

test("AI SDK 4 streams with NaN counts leave the step unpriced", () => {
  const nan = { usage: { promptTokens: NaN, completionTokens: NaN, totalTokens: NaN }, response: { modelId: "gpt-6" } };
  const ok = { usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, response: { modelId: "gpt-6" } };
  const r = t.estimateStepsCost([ok, nan]);
  assert.deepEqual(r.unpriced, [1]);
  assert.equal(r.steps[1].totalUSD, undefined);
  assert.equal(r.steps[1].inputUSD, undefined);
  assert.equal(r.totalUSD, undefined);
});

test("tracker: onStepFinish prices each step as it lands", () => {
  const tr = t.createStepCostTracker();
  assert.equal(tr.onStepFinish(v6Steps[0]), undefined);
  close(tr.steps[0].totalUSD, (1000 + 250 + 4000) * M);
  // Detached use, as when passed straight to onStepFinish.
  const { onStepFinish } = tr;
  onStepFinish(v6Steps[1]);
  assert.equal(tr.steps.length, 2);
  close(tr.total().totalUSD, v6Expected);
  assert.deepEqual(tr.total(), t.estimateStepsCost(v6Steps));
  // steps is a copy
  tr.steps.length = 0;
  assert.equal(tr.steps.length, 2);
  tr.reset();
  assert.equal(tr.steps.length, 0);
  close(tr.add(v6Steps[0]).totalUSD, (1000 + 250 + 4000) * M);
});

test("main entry exports use the bundled catalog", () => {
  const r = estimateStepsCost([{ usage: { input: 1000, output: 0 }, response: { modelId: "claude-haiku-4-5" } }]);
  assert.equal(r.steps[0].model, "anthropic:claude-haiku-4-5");
  assert.ok(r.totalUSD > 0);
  const tr = createStepCostTracker({ modelId: "openai:gpt-4o" });
  assert.ok(tr.add({ usage: { input: 1000 } }).totalUSD > 0);
});

test("usageWithMetadata leaves AI SDK 6+ and OpenRouter usage alone", () => {
  const u = v6Steps[0].usage;
  assert.equal(usageWithMetadata(u, { anthropic: { cacheCreationInputTokens: 5 } }), u);
  const or = { promptTokens: 10, completionTokens: 5, promptTokensDetails: { cachedTokens: 2 } };
  assert.equal(usageWithMetadata(or, { openai: { cachedPromptTokens: 9 } }), or);
  const plain = { promptTokens: 10, completionTokens: 5 };
  assert.equal(usageWithMetadata(plain, { anthropic: { cacheCreationInputTokens: null, cacheReadInputTokens: null } }), plain);
  assert.equal(usageWithMetadata(plain, undefined), plain);
  // counts larger than the totals are clamped
  assert.deepEqual(usageWithMetadata(plain, { openai: { cachedPromptTokens: 50, reasoningTokens: 50 } }), {
    input: 0, output: 0, cacheReads: 10, reasoningTokens: 5,
  });
});
