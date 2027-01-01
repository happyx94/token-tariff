import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, createTariff, toBuckets, fromModelsDev } from "../dist/core.js";
import { readFileSync } from "node:fs";
import { getModel, listModels, breakdownTokens, estimateCost } from "../dist/index.js";

// Usage shapes follow openai-node (CompletionUsage, RealtimeResponseUsage, Transcription
// usage), @google/genai (GenerateContentResponseUsageMetadata, Live UsageMetadata) and
// @ai-sdk/google / @ai-sdk/openai, which pass those objects through as `usage.raw`.
const catalog = createCatalog([
  {
    provider: "acme",
    model: "voice-1",
    limits: { context: 128_000 },
    pricing: { input: 4, output: 16, cacheRead: 0.4, inputAudio: 32, outputAudio: 64 },
  },
  {
    provider: "acme",
    model: "text-1",
    limits: { context: 128_000 },
    pricing: { input: 1, output: 2 },
  },
  {
    provider: "acme",
    model: "long-1",
    limits: { context: 1_000_000 },
    pricing: { input: 1, output: 4, inputAudio: 2, tiers: [{ above: 200_000, input: 2, output: 8, inputAudio: 5 }] },
  },
  {
    provider: "acme",
    model: "audio-only-price",
    limits: { context: 128_000 },
    pricing: { inputAudio: 3 },
  },
]);
const t = createTariff(catalog);
const close = (a, b) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const M = 1_000_000;

test("models.dev input_audio and output_audio become inputAudio and outputAudio", () => {
  const c = fromModelsDev({
    id: "acme",
    models: {
      live: {
        cost: {
          input: 0.75,
          output: 4.5,
          input_audio: 3,
          output_audio: 12,
          tiers: [{ input: 1.5, input_audio: 6, tier: { type: "context", size: 200_000 } }],
        },
      },
    },
  });
  const m = createTariff(c).getModel("acme:live");
  assert.equal(m.pricing.inputAudio, 3);
  assert.equal(m.pricing.outputAudio, 12);
  assert.equal(m.pricing.tiers[0].inputAudio, 6);
});

test("bundled data decodes every audio price in data/catalog.json", () => {
  const raw = JSON.parse(readFileSync(new URL("../data/catalog.json", import.meta.url), "utf8"));
  let n = 0;
  for (const [p, models] of Object.entries(raw.providers)) {
    for (const [id, m] of Object.entries(models)) {
      const c = m.cost ?? {};
      if (c.input_audio === undefined && c.output_audio === undefined) continue;
      n++;
      const model = getModel(`${p}:${id}`);
      const got = model?.pricing;
      assert.equal(got?.inputAudio, c.input_audio, `${p}:${id}`);
      assert.equal(got?.outputAudio, c.output_audio, `${p}:${id}`);
      assert.equal(got?.input, c.input, `${p}:${id}`);
      assert.equal(model?.status, m.status, `${p}:${id}`);
    }
  }
  assert.ok(n > 20, `only ${n} models with audio prices in data/catalog.json`);
});

test("bundled data carries audio prices", () => {
  const priced = listModels().filter((m) => m.pricing?.inputAudio !== undefined);
  assert.ok(priced.length > 20, `only ${priced.length} models with audio prices`);
  assert.ok(priced.some((m) => m.pricing.inputAudio > m.pricing.input));
  for (const m of priced) assert.equal(getModel(m.id).pricing.inputAudio, m.pricing.inputAudio);
});

test("Gemini: audio prompt tokens are priced at the audio rate, cached audio at the cache rate", () => {
  const usage = {
    promptTokenCount: 1_000,
    promptTokensDetails: [
      { modality: "TEXT", tokenCount: 200 },
      { modality: "AUDIO", tokenCount: 800 },
    ],
    cachedContentTokenCount: 300,
    cacheTokensDetails: [{ modality: "AUDIO", tokenCount: 300 }],
    candidatesTokenCount: 50,
    candidatesTokensDetails: [{ modality: "TEXT", tokenCount: 50 }],
  };
  const b = toBuckets(usage);
  assert.equal(b.input, 700);
  assert.equal(b.inputAudio, 500);
  assert.equal(b.cacheRead, 300);
  assert.equal(b.outputAudio, undefined);
  const c = t.estimateCost({ modelId: "acme:voice-1", usage });
  close(c.inputAudioUSD, (500 * 32) / M);
  close(c.inputUSD, (200 * 4 + 500 * 32) / M);
  close(c.cacheReadUSD, (300 * 0.4) / M);
  close(c.totalUSD, c.inputUSD + c.outputUSD + c.cacheReadUSD + c.reasoningUSD + c.cacheWriteUSD);
  assert.equal(c.outputAudioUSD, undefined);
});

test("Gemini: tool-use audio counts as audio input", () => {
  const b = toBuckets({
    promptTokenCount: 100,
    toolUsePromptTokenCount: 40,
    toolUsePromptTokensDetails: [{ modality: "AUDIO", tokenCount: 40 }],
    candidatesTokenCount: 1,
  });
  assert.equal(b.input, 140);
  assert.equal(b.inputAudio, 40);
});

test("Gemini Live: responseTokenCount is the output, responseTokensDetails splits audio", () => {
  const usage = {
    promptTokenCount: 400,
    promptTokensDetails: [{ modality: "AUDIO", tokenCount: 400 }],
    responseTokenCount: 250,
    responseTokensDetails: [
      { modality: "AUDIO", tokenCount: 200 },
      { modality: "TEXT", tokenCount: 50 },
    ],
    totalTokenCount: 650,
  };
  const b = toBuckets(usage);
  assert.equal(b.output, 250);
  assert.equal(b.outputAudio, 200);
  assert.equal(b.inputAudio, 400);
  const c = t.estimateCost({ modelId: "acme:voice-1", usage });
  close(c.outputUSD, (50 * 16 + 200 * 64) / M);
  close(c.outputAudioUSD, (200 * 64) / M);
  close(c.inputUSD, (400 * 32) / M);
});

test("OpenAI chat: audio_tokens in prompt and completion details", () => {
  const usage = {
    prompt_tokens: 1_000,
    completion_tokens: 600,
    prompt_tokens_details: { cached_tokens: 100, audio_tokens: 700 },
    completion_tokens_details: { reasoning_tokens: 0, audio_tokens: 500 },
  };
  const b = toBuckets(usage);
  assert.equal(b.input, 900);
  assert.equal(b.inputAudio, 700);
  assert.equal(b.output, 600);
  assert.equal(b.outputAudio, 500);
  const c = t.estimateCost({ modelId: "acme:voice-1", usage });
  close(c.inputUSD, (200 * 4 + 700 * 32) / M);
  close(c.outputUSD, (100 * 16 + 500 * 64) / M);
});

test("Mistral chat: audio_tokens are counted apart from prompt_tokens", () => {
  // Mistral's UsageInfo: prompt_tokens does not count audio, prompt_tokens_details.audio_tokens does,
  // and cached_tokens never holds audio.
  const usage = {
    prompt_tokens: 50,
    completion_tokens: 40,
    total_tokens: 890,
    prompt_audio_seconds: 60,
    prompt_tokens_details: { cached_tokens: 20, audio_tokens: 800 },
  };
  const b = toBuckets(usage);
  assert.equal(b.cacheRead, 20);
  assert.equal(b.input, 830);
  assert.equal(b.inputAudio, 800);
  assert.equal(b.output, 40);
  const c = t.estimateCost({ modelId: "acme:voice-1", usage });
  close(c.inputUSD, (30 * 4 + 800 * 32) / M);
});

test("Mistral chat: prompt_audio_seconds alone marks audio as separate", () => {
  // No total_tokens, e.g. a usage object someone rebuilt from the SDK type.
  const b = toBuckets({
    prompt_tokens: 10,
    completion_tokens: 5,
    prompt_audio_seconds: 3,
    prompt_tokens_details: { audio_tokens: 40 },
  });
  assert.equal(b.input, 50);
  assert.equal(b.inputAudio, 40);
});

test("Mistral chat: total_tokens alone marks audio as separate", () => {
  const b = toBuckets({
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 55,
    prompt_tokens_details: { audio_tokens: 40 },
  });
  assert.equal(b.input, 50);
  assert.equal(b.inputAudio, 40);
  // A text-only Mistral call is read as before.
  const text = toBuckets({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_audio_seconds: null });
  assert.equal(text.input, 10);
  assert.equal(text.inputAudio, undefined);
});

test("audio never exceeds the bucket it is part of", () => {
  // All 300 audio tokens could be among the 400 cached ones; only 100 uncached tokens are left.
  const b = toBuckets({
    prompt_tokens: 500,
    completion_tokens: 0,
    prompt_tokens_details: { cached_tokens: 400, audio_tokens: 300 },
  });
  assert.equal(b.input, 100);
  assert.equal(b.inputAudio, 100);
});

test("OpenAI Realtime usage: cached tokens are not billed as input, cached audio is not audio input", () => {
  const usage = {
    total_tokens: 2_300,
    input_tokens: 2_000,
    output_tokens: 300,
    input_token_details: {
      text_tokens: 500,
      audio_tokens: 1_500,
      image_tokens: 0,
      cached_tokens: 1_200,
      cached_tokens_details: { text_tokens: 400, audio_tokens: 800, image_tokens: 0 },
    },
    output_token_details: { text_tokens: 60, audio_tokens: 240 },
  };
  const b = toBuckets(usage);
  assert.deepEqual(b, {
    input: 800,
    output: 300,
    reasoning: 0,
    cacheRead: 1_200,
    cacheWrite: 0,
    inputAudio: 700,
    outputAudio: 240,
  });
  const c = t.estimateCost({ modelId: "acme:voice-1", usage });
  close(c.inputUSD, (100 * 4 + 700 * 32) / M);
  close(c.outputUSD, (60 * 16 + 240 * 64) / M);
  close(c.cacheReadUSD, (1_200 * 0.4) / M);
});

test("OpenAI token-billed transcription usage", () => {
  const usage = {
    type: "tokens",
    input_tokens: 120,
    output_tokens: 40,
    total_tokens: 160,
    input_token_details: { text_tokens: 20, audio_tokens: 100 },
  };
  const b = toBuckets(usage);
  assert.equal(b.input, 120);
  assert.equal(b.inputAudio, 100);
  assert.equal(b.output, 40);
  assert.equal(b.outputAudio, undefined);
});

test("AI SDK 6+: the audio split comes from usage.raw", () => {
  const sdk = {
    inputTokens: 1_000,
    inputTokenDetails: { noCacheTokens: 1_000, cacheReadTokens: 0 },
    outputTokens: 100,
    outputTokenDetails: { textTokens: 100, reasoningTokens: 0 },
  };
  const gemini = {
    promptTokenCount: 1_000,
    promptTokensDetails: [
      { modality: "TEXT", tokenCount: 100 },
      { modality: "AUDIO", tokenCount: 900 },
    ],
    candidatesTokenCount: 100,
  };
  const b = toBuckets({ ...sdk, raw: gemini });
  assert.equal(b.input, 1_000);
  assert.equal(b.inputAudio, 900);
  const chat = {
    prompt_tokens: 1_000,
    completion_tokens: 100,
    prompt_tokens_details: { audio_tokens: 600 },
    completion_tokens_details: { audio_tokens: 80 },
  };
  const b2 = toBuckets({ ...sdk, raw: chat });
  assert.equal(b2.inputAudio, 600);
  assert.equal(b2.outputAudio, 80);
  // No raw, no audio.
  assert.equal(toBuckets(sdk).inputAudio, undefined);
});

test("AI SDK 6+: Mistral audio in usage.raw is added to the SDK input", () => {
  // @ai-sdk/mistral sets inputTokens to prompt_tokens, which doesn't count audio, and passes
  // Mistral's usage through as raw.
  const raw = {
    prompt_tokens: 50,
    completion_tokens: 40,
    total_tokens: 890,
    prompt_audio_seconds: 60,
    prompt_tokens_details: { cached_tokens: 20, audio_tokens: 800 },
  };
  const usage = {
    inputTokens: 50,
    inputTokenDetails: { noCacheTokens: 30, cacheReadTokens: 20, cacheWriteTokens: undefined },
    outputTokens: 40,
    outputTokenDetails: { textTokens: 40, reasoningTokens: undefined },
    totalTokens: 90,
    raw,
  };
  const b = toBuckets(usage);
  assert.equal(b.cacheRead, 20);
  assert.equal(b.input, 830);
  assert.equal(b.inputAudio, 800);
  assert.equal(b.output, 40);
  const c = t.estimateCost({ modelId: "acme:voice-1", usage });
  close(c.inputUSD, (30 * 4 + 800 * 32) / M);
});

test("AI SDK 6+: Mistral audio from total_tokens alone, no cache", () => {
  const b = toBuckets({
    inputTokens: 10,
    inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0 },
    outputTokens: 5,
    outputTokenDetails: { textTokens: 5 },
    raw: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 55, prompt_tokens_details: { audio_tokens: 40 } },
  });
  assert.equal(b.input, 50);
  assert.equal(b.inputAudio, 40);
});

test("AI SDK 6+: a text-only Mistral call through the SDK is read as before", () => {
  const b = toBuckets({
    inputTokens: 10,
    inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0 },
    outputTokens: 5,
    outputTokenDetails: { textTokens: 5 },
    raw: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_audio_seconds: null },
  });
  assert.equal(b.input, 10);
  assert.equal(b.inputAudio, undefined);
});

test("AI SDK 5: Google usageMetadata modality details are read with providerMetadata", () => {
  const usage = { inputTokens: 1_000, outputTokens: 20, totalTokens: 1_020 };
  const providerMetadata = {
    google: {
      usageMetadata: {
        promptTokenCount: 1_000,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 1_000 }],
        candidatesTokenCount: 20,
      },
    },
  };
  const c = t.estimateCost({ modelId: "acme:voice-1", usage, providerMetadata });
  close(c.inputUSD, (1_000 * 32) / M);
  close(c.inputAudioUSD, (1_000 * 32) / M);
});

test("explicit buckets take inputAudio and outputAudio, and breakdownTokens gives them back", () => {
  const usage = { input: 1_000, output: 200, inputAudio: 400, outputAudio: 150 };
  const c = t.estimateCost({ modelId: "acme:voice-1", usage });
  close(c.inputUSD, (600 * 4 + 400 * 32) / M);
  close(c.outputUSD, (50 * 16 + 150 * 64) / M);
  const back = breakdownTokens(usage);
  assert.equal(back.inputAudio, 400);
  assert.equal(back.outputAudio, 150);
  assert.deepEqual(toBuckets(back), toBuckets(usage));
  assert.equal(breakdownTokens({ input: 1, output: 1 }).inputAudio, undefined);
});

test("models with no audio price bill audio at the text price", () => {
  const audio = t.estimateCost({ modelId: "acme:text-1", usage: { input: 1_000, inputAudio: 1_000, output: 0 } });
  const text = t.estimateCost({ modelId: "acme:text-1", usage: { input: 1_000, output: 0 } });
  close(audio.totalUSD, text.totalUSD);
  close(audio.inputAudioUSD, (1_000 * 1) / M);
});

test("audio prices follow long-context tiers", () => {
  const low = t.estimateCost({ modelId: "acme:long-1", usage: { input: 100_000, inputAudio: 100_000, output: 0 } });
  close(low.inputUSD, (100_000 * 2) / M);
  const high = t.estimateCost({ modelId: "acme:long-1", usage: { input: 300_000, inputAudio: 100_000, output: 0 } });
  close(high.inputUSD, (200_000 * 2 + 100_000 * 5) / M);
});

test("missing prices stay unpriced instead of free", () => {
  // Audio has a price but the text part doesn't.
  const mixed = t.estimateCost({ modelId: "acme:audio-only-price", usage: { input: 10, inputAudio: 5, output: 0 } });
  assert.equal(mixed.inputUSD, undefined);
  assert.equal(mixed.inputAudioUSD, undefined);
  // All of it is audio.
  const all = t.estimateCost({ modelId: "acme:audio-only-price", usage: { input: 10, inputAudio: 10, output: 0 } });
  close(all.inputUSD, (10 * 3) / M);
});

test("bundled Gemini model with a higher audio price costs more for audio input", () => {
  const m = listModels({ provider: "google" }).find(
    (x) => x.pricing?.inputAudio !== undefined && x.pricing.inputAudio > (x.pricing.input ?? Infinity),
  );
  assert.ok(m, "no bundled google model with a separate audio price");
  const usage = {
    promptTokenCount: 1_000,
    promptTokensDetails: [{ modality: "AUDIO", tokenCount: 1_000 }],
    candidatesTokenCount: 0,
  };
  const c = estimateCost({ modelId: m.id, usage });
  close(c.inputUSD, (1_000 * m.pricing.inputAudio) / M);
});

test("a tier that raises the text price never prices audio below it", () => {
  const c = createTariff(
    createCatalog([
      {
        provider: "acme",
        model: "tiered",
        limits: { context: 1_000_000 },
        pricing: { input: 1, output: 2, inputAudio: 3, tiers: [{ above: 200_000, input: 6 }] },
      },
    ]),
  );
  const r = c.estimateCost({ modelId: "acme:tiered", usage: { input: 300_000, inputAudio: 100_000, output: 0 } });
  close(r.inputUSD, (300_000 * 6) / M);
  const low = c.estimateCost({ modelId: "acme:tiered", usage: { input: 100_000, inputAudio: 100_000, output: 0 } });
  close(low.inputUSD, (100_000 * 3) / M);
});

test("Realtime: more cached audio than audio input clamps to zero", () => {
  const b = toBuckets({
    input_tokens: 100,
    output_tokens: 0,
    input_token_details: { audio_tokens: 10, cached_tokens: 50, cached_tokens_details: { audio_tokens: 20 } },
  });
  assert.equal(b.input, 50);
  assert.equal(b.inputAudio, undefined);
});

test("AI SDK 5: cached audio from Google metadata is not audio input", () => {
  const usage = { inputTokens: 1_000, outputTokens: 0 };
  const providerMetadata = {
    google: {
      usageMetadata: {
        promptTokenCount: 1_000,
        cachedContentTokenCount: 600,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 1_000 }],
        cacheTokensDetails: [{ modality: "AUDIO", tokenCount: 600 }],
        candidatesTokenCount: 0,
      },
    },
  };
  const c = t.estimateCost({ modelId: "acme:voice-1", usage, providerMetadata });
  close(c.inputAudioUSD, (400 * 32) / M);
  close(c.cacheReadUSD, (600 * 0.4) / M);
});

test("estimateStepsCost adds up the audio parts", () => {
  const steps = [
    { usage: { input: 100, inputAudio: 100, output: 10, outputAudio: 10 }, model: { provider: "acme", modelId: "voice-1" } },
    { usage: { input: 100, output: 10 }, model: { provider: "acme", modelId: "voice-1" } },
  ];
  const r = t.estimateStepsCost(steps);
  close(r.inputAudioUSD, (100 * 32) / M);
  close(r.outputAudioUSD, (10 * 64) / M);
  close(r.inputUSD, (100 * 32 + 100 * 4) / M);
});
