import type { CostBreakdown, ReportedTotals, StepCost, StepLike, StepsCost, StepsInput } from "./types.js";

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * The steps to price. A result's `usage` / `totalUsage` is never read when `steps` is there:
 * AI SDK 4 and 7 put the sum of all steps in `usage`, 5 and 6 put the last step there and the
 * sum in `totalUsage`, and summed usage loses each step's model, metadata and price tier.
 */
export function stepsOf(input: StepsInput): readonly StepLike[] {
  if (Array.isArray(input)) return input as readonly StepLike[];
  if (!input || typeof input !== "object")
    throw new TypeError("token-tariff: expected an AI SDK result, a steps array or a step.");
  const steps = obj(input).steps;
  if (steps && typeof (steps as { then?: unknown }).then === "function")
    throw new TypeError("token-tariff: `steps` is a promise. With streamText, pass `await result.steps`.");
  if (Array.isArray(steps)) return steps as readonly StepLike[];
  return [input as StepLike];
}

/** What the step tells us about its model, best guess first. */
export function stepModelIds(step: StepLike): {
  provider?: string;
  responseModelId?: string;
  requestModelId?: string;
} {
  const s = obj(step);
  const model = obj(s.model);
  return {
    provider: str(model.provider),
    responseModelId: str(obj(s.response).modelId),
    requestModelId: str(model.modelId),
  };
}

export const stepMetadata = (step: StepLike): unknown => {
  const s = obj(step);
  return s.providerMetadata ?? s.experimental_providerMetadata;
};

export const stepNumber = (step: StepLike, index: number): number => {
  const n = obj(step).stepNumber;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : index;
};

const BUCKETS = [
  "inputUSD",
  "outputUSD",
  "reasoningUSD",
  "cacheReadUSD",
  "cacheWriteUSD",
  "inputAudioUSD",
  "outputAudioUSD",
] as const;

/** Add up priced steps. Totals are left out when any step has no computed cost. */
export function sumSteps(steps: StepCost[]): StepsCost {
  const unpriced = steps.filter((s) => s.totalUSD === undefined).map((s) => s.step);
  const out: StepsCost = { steps, unpriced };
  if (unpriced.length === 0) {
    for (const k of BUCKETS) {
      const vals = steps.map((s) => s[k]).filter((v): v is number => v !== undefined);
      if (vals.length) out[k] = vals.reduce((a, c) => a + c, 0);
    }
    out.totalUSD = steps.reduce((a, s) => a + (s.totalUSD ?? 0), 0);
  }
  const reported = sumReported(steps);
  if (reported) out.reported = reported;
  return out;
}

function sumReported(steps: CostBreakdown[]): ReportedTotals | undefined {
  if (!steps.length) return undefined;
  const r: ReportedTotals = {};
  for (const k of ["totalUSD", "marketUSD", "upstreamUSD"] as const) {
    let sum = 0;
    let all = true;
    for (const s of steps) {
      const v = s.reported?.[k];
      if (v === undefined) {
        all = false;
        break;
      }
      sum += v;
    }
    if (all) r[k] = sum;
  }
  return Object.keys(r).length ? r : undefined;
}
