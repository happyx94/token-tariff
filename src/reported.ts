import type { ReportedCost, UsageInput } from "./types.js";

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Gateways send costs as numbers (OpenRouter) or decimal strings (AI Gateway). */
const usd = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? (/^\d+(\.\d+)?(e[+-]?\d+)?$/i.test(v.trim()) ? Number(v) : undefined) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
};

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

/** Drop undefined fields; undefined when nothing but `source` is left. */
function clean(r: ReportedCost): ReportedCost | undefined {
  const out = Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) as ReportedCost;
  return Object.keys(out).length > 1 ? out : undefined;
}

function last(a: unknown, pick: (x: Record<string, unknown>) => boolean): Record<string, unknown> | undefined {
  if (!Array.isArray(a)) return undefined;
  for (let i = a.length - 1; i >= 0; i--) {
    const x = obj(a[i]);
    if (pick(x)) return x;
  }
  return undefined;
}

/** Where AI Gateway says a request was served. */
export function gatewayRoute(providerMetadata: unknown): { provider?: string; model?: string } {
  const r = obj(obj(obj(providerMetadata).gateway).routing);
  return {
    provider: str(r.finalProvider) ?? str(r.resolvedProvider),
    model: str(r.resolvedProviderApiModelId),
  };
}

function fromGateway(g: Record<string, unknown>): ReportedCost | undefined {
  const r = obj(g.routing);
  const route = gatewayRoute({ gateway: g });
  const attempt = last(last(r.modelAttempts, (a) => a.success === true)?.providerAttempts, (a) => a.success === true);
  const cred = str(attempt?.credentialType);
  return clean({
    source: "gateway",
    totalUSD: usd(g.cost),
    marketUSD: usd(g.marketCost),
    byok: cred ? cred === "byok" : undefined,
    provider: route.provider,
    providerModelId: route.model,
    generationId: str(g.generationId),
  });
}

function fromOpenRouterMetadata(o: Record<string, unknown>): ReportedCost | undefined {
  const u = obj(o.usage);
  return clean({
    source: "openrouter",
    totalUSD: usd(u.cost),
    upstreamUSD: usd(obj(u.costDetails).upstreamInferenceCost),
    byok: bool(u.isByok),
    provider: str(o.provider),
  });
}

function fromUsage(usage: unknown, nested = false): ReportedCost | undefined {
  const u = obj(usage);
  // AI SDK 6+ passes the provider's own usage through as `raw` (OpenRouter's has `cost`). One level only.
  if (!nested && u.cost === undefined && u.raw && typeof u.raw === "object") return fromUsage(u.raw, true);
  const r = clean({
    source: "usage",
    totalUSD: usd(u.cost),
    marketUSD: usd(u.market_cost),
    upstreamUSD: usd(obj(u.cost_details).upstream_inference_cost) ?? usd(obj(u.costDetails).upstreamInferenceCost),
    byok: bool(u.is_byok) ?? bool(u.isByok),
  });
  // A lone is_byok flag is not a cost report.
  return r && (r.totalUSD ?? r.marketUSD ?? r.upstreamUSD) !== undefined ? r : undefined;
}

/**
 * The cost a gateway reported for a request, as opposed to the cost token-tariff works out
 * from list prices. Reads, in this order:
 * - AI Gateway `providerMetadata.gateway` (`cost`, `marketCost`, routing)
 * - OpenRouter `providerMetadata.openrouter` (`usage.cost`, `costDetails.upstreamInferenceCost`, `isByok`)
 * - a raw usage object with `cost` (OpenRouter chat and responses usage), also inside AI SDK `usage.raw`
 *
 * Returns undefined when none of them carry a cost.
 */
export function reportedCost(usage?: UsageInput, providerMetadata?: unknown): ReportedCost | undefined {
  const pm = obj(providerMetadata);
  const g = pm.gateway && typeof pm.gateway === "object" ? fromGateway(obj(pm.gateway)) : undefined;
  if (g && (g.totalUSD ?? g.marketUSD) !== undefined) return g;
  const o = pm.openrouter && typeof pm.openrouter === "object" ? fromOpenRouterMetadata(obj(pm.openrouter)) : undefined;
  if (o && (o.totalUSD ?? o.upstreamUSD) !== undefined) return o;
  return fromUsage(usage);
}
