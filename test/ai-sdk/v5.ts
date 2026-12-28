// Compile-only check against the real `ai` 5.x types. Run by the ai-sdk-types CI job, one file per tsconfig
// so each major can differ.
import type { generateText, streamText } from "ai";
import { createStepCostTracker, estimateCost, estimateStepsCost, type StepsCost } from "token-tariff";

declare const result: Awaited<ReturnType<typeof generateText>>;
declare const stream: ReturnType<typeof streamText>;

const whole: StepsCost = estimateStepsCost(result);
const list: StepsCost = estimateStepsCost(result.steps);
const one: StepsCost = estimateStepsCost(result.steps[0]);
const single: number | undefined = estimateCost({
  modelId: "anthropic:claude-haiku-4-5",
  usage: result.steps[0].usage,
  providerMetadata: result.steps[0].providerMetadata,
}).totalUSD;

// The tracker callback must fit the SDK's own option type.
const tracker = createStepCostTracker();
const onStep: Parameters<typeof generateText>[0]["onStepFinish"] = tracker.onStepFinish;
const onStreamStep: Parameters<typeof streamText>[0]["onStepFinish"] = tracker.onStepFinish;

async function streamed(): Promise<StepsCost> {
  return estimateStepsCost({ steps: await stream.steps });
}

// @ts-expect-error streamText steps are a promise; pass `await result.steps`.
estimateStepsCost(stream);

// Bedrock streams on AI SDK 5 can arrive without metadata; the provider option says who served them.
const hinted: StepsCost = estimateStepsCost(result, { provider: "amazon-bedrock" });
const hintedTracker = createStepCostTracker({ provider: "amazon-bedrock", modelId: "claude-haiku-4-5" });
const onHinted: Parameters<typeof streamText>[0]["onStepFinish"] = hintedTracker.onStepFinish;
const hintedOne: number | undefined = estimateCost({
  modelId: "claude-haiku-4-5",
  provider: "amazon-bedrock",
  usage: result.steps[0].usage,
}).totalUSD;

export { whole, list, one, single, onStep, onStreamStep, streamed, hinted, onHinted, hintedOne };
