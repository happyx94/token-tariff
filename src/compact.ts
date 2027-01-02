import type { Catalog, ModelInfo, ModelMode, PriceTier, Pricing } from "./types.js";
import { parseMultipliers } from "./multipliers.js";

/**
 * Compact row: [name, context, inputLimit, outputLimit, input, output, cacheRead,
 * cacheWrite, reasoning, tiers, status, inputAudio, outputAudio, modes, multipliers]. Trailing empty fields are dropped.
 * `multipliers` is the models.dev list as is (see `PriceMultiplier`).
 * Tier row: [above, input, output, cacheRead, cacheWrite, reasoning, inputAudio, outputAudio].
 * Mode row, keyed by mode name: [serviceTier, input, output, cacheRead, cacheWrite, reasoning, inputAudio, outputAudio].
 */
export type CompactModeRow = Array<string | number | null>;
export type CompactRow = Array<
  string | number | null | Array<Array<number | null>> | Record<string, CompactModeRow> | unknown[]
>;
export interface CompactData {
  v: 1;
  p: Record<string, Record<string, CompactRow>>;
}

const n = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

function tierFrom(row: Array<number | null>): PriceTier {
  const t: PriceTier = { above: row[0] ?? 0 };
  const [, input, output, cacheRead, cacheWrite, reasoning, inputAudio, outputAudio] = row;
  if (n(input) !== undefined) t.input = input as number;
  if (n(output) !== undefined) t.output = output as number;
  if (n(cacheRead) !== undefined) t.cacheRead = cacheRead as number;
  if (n(cacheWrite) !== undefined) t.cacheWrite = cacheWrite as number;
  if (n(reasoning) !== undefined) t.reasoning = reasoning as number;
  if (n(inputAudio) !== undefined) t.inputAudio = inputAudio as number;
  if (n(outputAudio) !== undefined) t.outputAudio = outputAudio as number;
  return t;
}

function modeFrom(row: CompactModeRow): ModelMode {
  const mode: ModelMode = {};
  const [tier, input, output, cacheRead, cacheWrite, reasoning, inputAudio, outputAudio] = row;
  if (typeof tier === "string" && tier) mode.serviceTier = tier;
  const p: Pricing = {};
  if (n(input) !== undefined) p.input = input as number;
  if (n(output) !== undefined) p.output = output as number;
  if (n(cacheRead) !== undefined) p.cacheRead = cacheRead as number;
  if (n(cacheWrite) !== undefined) p.cacheWrite = cacheWrite as number;
  if (n(reasoning) !== undefined) p.reasoning = reasoning as number;
  if (n(inputAudio) !== undefined) p.inputAudio = inputAudio as number;
  if (n(outputAudio) !== undefined) p.outputAudio = outputAudio as number;
  if (p.input !== undefined || p.output !== undefined) mode.pricing = p;
  return mode;
}

export function decodeCompact(data: CompactData): Catalog {
  const providers: Record<string, Record<string, ModelInfo>> = {};
  for (const [provider, models] of Object.entries(data.p)) {
    const out: Record<string, ModelInfo> = {};
    for (const [model, row] of Object.entries(models)) {
      const [name, ctx, inLim, outLim, pIn, pOut, pCR, pCW, pR, tiers, status, pInA, pOutA, modes, rules] = row;
      const info: ModelInfo = { id: `${provider}:${model}`, provider, model, limits: {} };
      if (typeof name === "string" && name) info.name = name;
      if (n(ctx) !== undefined) info.limits.context = ctx as number;
      if (n(inLim) !== undefined) info.limits.input = inLim as number;
      if (n(outLim) !== undefined) info.limits.output = outLim as number;
      const p: Pricing = {};
      if (n(pIn) !== undefined) p.input = pIn as number;
      if (n(pOut) !== undefined) p.output = pOut as number;
      if (n(pCR) !== undefined) p.cacheRead = pCR as number;
      if (n(pCW) !== undefined) p.cacheWrite = pCW as number;
      if (n(pR) !== undefined) p.reasoning = pR as number;
      if (n(pInA) !== undefined) p.inputAudio = pInA as number;
      if (n(pOutA) !== undefined) p.outputAudio = pOutA as number;
      if (Array.isArray(tiers) && tiers.length) p.tiers = (tiers as Array<Array<number | null>>).map(tierFrom);
      const multipliers = parseMultipliers(rules);
      if (multipliers) p.multipliers = multipliers;
      if (Object.keys(p).length) info.pricing = p;
      if (modes && typeof modes === "object" && !Array.isArray(modes)) {
        const out: Record<string, ModelMode> = {};
        for (const [k, r] of Object.entries(modes)) if (Array.isArray(r)) out[k] = modeFrom(r);
        if (Object.keys(out).length) info.modes = out;
      }
      if (typeof status === "string" && status) info.status = status;
      out[model] = info;
    }
    providers[provider] = out;
  }
  return { kind: "token-tariff-catalog", providers };
}
