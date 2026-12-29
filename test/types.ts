// Compile-only checks against the built type declarations.
import {
  getUsage,
  estimateCost,
  getModel,
  type ModelInfo,
  type CostBreakdown,
  type UsageData,
} from "token-tariff";
import { createTariff, fromModelsDev, type Catalog } from "token-tariff/core";

// The exact call AI Elements' Context component makes.
const modelId: string = "openai:gpt-5";
const costUSD: number | undefined = getUsage({
  modelId,
  usage: { input: 10, output: 20 },
}).costUSD?.totalUSD;

const reasoningCost: number | undefined = getUsage({ modelId, usage: { reasoningTokens: 5 } }).costUSD?.totalUSD;
const cacheCost: number | undefined = getUsage({ modelId, usage: { cacheReads: 5, input: 0, output: 0 } }).costUSD
  ?.totalUSD;

// AI SDK LanguageModelUsage-shaped object.
const sdkUsage = {
  inputTokens: 10,
  inputTokenDetails: { noCacheTokens: 5, cacheReadTokens: 5, cacheWriteTokens: undefined },
  outputTokens: 3,
  outputTokenDetails: { textTokens: 1, reasoningTokens: 2 },
  totalTokens: 13,
};
// Interface-typed usage (like the OpenAI SDK's CompletionUsage) must be accepted too.
interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}
const chatUsage: ChatUsage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
const c3: CostBreakdown = estimateCost({ modelId, usage: chatUsage });
const c: CostBreakdown = estimateCost({ modelId, usage: sdkUsage });
const c2: CostBreakdown = estimateCost(modelId, sdkUsage);
const u: UsageData = getUsage(modelId, { input: 1, output: 1 });
const m: ModelInfo | undefined = getModel("anthropic/claude-sonnet-4.5");
const cat: Catalog = fromModelsDev({ x: { id: "x", models: {} } });
const t = createTariff(cat);
const n: number | undefined = t.getContext({ modelId }).maxTotal;

export { c3, costUSD, reasoningCost, cacheCost, c, c2, u, m, n };

// Optional long-lived cache write prices and buckets.
import { createCatalog, toBuckets, type TokenBuckets } from "token-tariff/core";
const longCat: Catalog = createCatalog([
  { provider: "p", model: "m", limits: {}, pricing: { input: 1, cacheWrite1h: 2, cacheWrite12h: 2.5, tiers: [{ above: 1, cacheWrite1h: 3 }] } },
]);
const lb: TokenBuckets = toBuckets({ input_tokens: 1, output_tokens: 1 });
const w1h: number | undefined = lb.cacheWrite1h;
void longCat;
void w1h;
import { breakdownTokens, type TokenBreakdown } from "token-tariff/core";
const tb: TokenBreakdown = breakdownTokens({ cacheWrites: 2, cacheWrites1h: 1 });
const tb1h: number | undefined = tb.cacheWrites1h;
const tb12h: number | undefined = tb.cacheWrites12h;
void tb1h;
void tb12h;
// Gateway cost reports and AI SDK providerMetadata (typed loosely, like the AI SDK's own).
import { reportedCost, lookupInProvider, type ReportedCost } from "token-tariff/core";
const providerMetadata: Record<string, Record<string, unknown>> | undefined = { gateway: { cost: "0.1" } };
const gc: CostBreakdown = estimateCost({ modelId, usage: sdkUsage, providerMetadata });
const rep: ReportedCost | undefined = gc.reported;
const src: "gateway" | "openrouter" | "usage" | undefined = rep?.source;
const pricedAs: string | undefined = getUsage({ modelId, usage: sdkUsage, providerMetadata }).costUSD.pricedAs;
const r2: ReportedCost | undefined = reportedCost(chatUsage, providerMetadata);
const lp: ModelInfo | undefined = lookupInProvider(cat, "bedrock", "x");
void src;
void pricedAs;
void r2;
void lp;
// Multi-step pricing with AI SDK-shaped results (readonly, like the SDK's own types).
import { estimateStepsCost, createStepCostTracker } from "token-tariff";
import type { StepsCost, StepCost, StepLike, StepCostTracker } from "token-tariff/core";
interface SdkStep {
  readonly stepNumber: number;
  readonly model: { readonly provider: string; readonly modelId: string };
  readonly usage: typeof sdkUsage;
  readonly response: { readonly id: string; readonly modelId: string; readonly timestamp: Date };
  readonly providerMetadata: Record<string, Record<string, unknown>> | undefined;
  readonly text: string;
}
interface SdkResult {
  readonly usage: typeof sdkUsage;
  readonly totalUsage: typeof sdkUsage;
  readonly steps: Array<SdkStep>;
}
declare const sdkResult: SdkResult;
const sc: StepsCost = estimateStepsCost(sdkResult, { modelId });
const sc2: StepsCost = estimateStepsCost(sdkResult.steps);
const one: StepCost = sc.steps[0];
const unpriced: number[] = sc.unpriced;
const repTotal: number | undefined = sc.reported?.totalUSD;
const tracker: StepCostTracker = createStepCostTracker();
const onStep: (step: SdkStep) => PromiseLike<void> | void = tracker.onStepFinish;
const added: StepCost = tracker.add(sdkResult.steps[0]);
void added;
// A streamText result has `steps` as a promise and must not type-check.
// @ts-expect-error
estimateStepsCost({ steps: Promise.resolve(sdkResult.steps) });
const sl: StepLike = sdkResult.steps[0];
void sc2;
void one;
void unpriced;
void repTotal;
void onStep;
void sl;

// Audio prices and buckets.
const audioCost: CostBreakdown = estimateCost({ modelId, usage: { input: 10, inputAudio: 4, output: 2, outputAudio: 1 } });
const audioIn: number | undefined = audioCost.inputAudioUSD;
const audioOut: number | undefined = audioCost.outputAudioUSD;
const audioPrice: number | undefined = getModel(modelId)?.pricing?.inputAudio;
const audioTierPrice: number | undefined = getModel(modelId)?.pricing?.tiers?.[0]?.outputAudio;
void audioIn;
void audioOut;
void audioPrice;
void audioTierPrice;

// Modes: options on the cost helpers and the mode field on results.
const fastCost: number | undefined = estimateCost({ modelId, usage: { input: 1 }, serviceTier: "priority" }).totalUSD;
const modeName: string | undefined = getUsage({ modelId, usage: { input: 1 }, mode: "flex" }).costUSD.mode;
const modes: ModelInfo["modes"] = getModel(modelId)?.modes;
void fastCost;
void modeName;
void modes;
// SDKs type service_tier as string | null.
const sdkTier: string | null = null as string | null;
const nullTier: number | undefined = estimateCost({ modelId, usage: { input: 1 }, serviceTier: sdkTier }).totalUSD;
void nullTier;
