import type { Catalog, ModelInfo, PriceTier, Pricing } from "./types.js";

/**
 * Compact row: [name, context, inputLimit, outputLimit, input, output, cacheRead,
 * cacheWrite, reasoning, tiers, status, inputAudio, outputAudio]. Trailing empty fields are dropped.
 * Tier row: [above, input, output, cacheRead, cacheWrite, reasoning, inputAudio, outputAudio].
 */
export type CompactRow = Array<string | number | null | Array<Array<number | null>>>;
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

export function decodeCompact(data: CompactData): Catalog {
  const providers: Record<string, Record<string, ModelInfo>> = {};
  for (const [provider, models] of Object.entries(data.p)) {
    const out: Record<string, ModelInfo> = {};
    for (const [model, row] of Object.entries(models)) {
      const [name, ctx, inLim, outLim, pIn, pOut, pCR, pCW, pR, tiers, status, pInA, pOutA] = row;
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
      if (Array.isArray(tiers) && tiers.length) p.tiers = tiers.map(tierFrom);
      if (Object.keys(p).length) info.pricing = p;
      if (typeof status === "string" && status) info.status = status;
      out[model] = info;
    }
    providers[provider] = out;
  }
  return { kind: "token-tariff-catalog", providers };
}
