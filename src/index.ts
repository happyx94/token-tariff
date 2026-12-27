import { createTariff, type Tariff } from "./api.js";
import { decodeCompact } from "./compact.js";
import { DATA } from "./generated/data.js";
import type { Catalog } from "./types.js";

export * from "./core.js";

let decoded: Catalog | undefined;

/** The bundled catalog (decoded on first use). */
export function getDefaultCatalog(): Catalog {
  return (decoded ??= decodeCompact(DATA));
}

const tariff = /* @__PURE__ */ createTariff(getDefaultCatalog);

/** Look up a model by id ("openai:gpt-4o", "anthropic/claude-sonnet-4.5", "gpt-4o", ...). */
export const getModel: Tariff["getModel"] = tariff.getModel;
/** List bundled models, optionally for one provider. */
export const listModels: Tariff["listModels"] = tariff.listModels;
/**
 * Cost in USD for a usage object. `{}` when the model or its pricing is unknown, apart from
 * `reported`, which is set whenever the usage or provider metadata carries a gateway's own cost.
 */
export const estimateCost: Tariff["estimateCost"] = tariff.estimateCost;
/**
 * Cost of a multi-step AI SDK call, priced step by step with each step's own model, usage and
 * provider metadata. Pass a `generateText` result, `await result.steps` from `streamText`, an `onFinish`
 * event, a `steps` array or one step.
 */
export const estimateStepsCost: Tariff["estimateStepsCost"] = tariff.estimateStepsCost;
/** Running cost for `onStepFinish`: `const t = createStepCostTracker(); generateText({ ..., onStepFinish: t.onStepFinish })`. */
export const createStepCostTracker: Tariff["createStepCostTracker"] = tariff.createStepCostTracker;
/** tokenlens-compatible: context limits for a model. */
export const getContext: Tariff["getContext"] = tariff.getContext;
/** tokenlens-compatible: `{ context, costUSD }` for a model and usage. */
export const getUsage: Tariff["getUsage"] = tariff.getUsage;
/** tokenlens-compatible: cost with both field naming styles. */
export const getTokenCosts: Tariff["getTokenCosts"] = tariff.getTokenCosts;
/** tokenlens-compatible: raw context caps. */
export const getContextWindow: Tariff["getContextWindow"] = tariff.getContextWindow;
/** Remaining room in the context window. */
export const remainingContext: Tariff["remainingContext"] = tariff.remainingContext;
/** True when `tokens` (plus reserveOutput) fit the window. False for unknown models. */
export const fitsContext: Tariff["fitsContext"] = tariff.fitsContext;
/** 1 - percentUsed. */
export const percentRemaining: Tariff["percentRemaining"] = tariff.percentRemaining;
/** True when usage reaches `threshold` (default 0.85) of the window. */
export const shouldCompact: Tariff["shouldCompact"] = tariff.shouldCompact;
/** Tokens to drop to get back to `targetPercent` (default 0.6) of the window. */
export const tokensToCompact: Tariff["tokensToCompact"] = tariff.tokensToCompact;
/** "ok", "warn" or "compact" based on window usage. */
export const contextHealth: Tariff["contextHealth"] = tariff.contextHealth;
