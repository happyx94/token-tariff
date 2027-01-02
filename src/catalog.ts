import type {
  Catalog,
  CatalogLike,
  ModelInfo,
  ModelMode,
  ModelsDevCatalog,
  ModelsDevModel,
  ModelsDevProvider,
  PriceTier,
  Pricing,
} from "./types.js";
import { parseMultipliers } from "./multipliers.js";

/** First-party providers win when a model id is given without a provider. */
const PROVIDER_PRIORITY = [
  "openai",
  "anthropic",
  "google",
  "xai",
  "mistral",
  "deepseek",
  "cohere",
  "perplexity",
  "moonshotai",
  "alibaba",
  "zai",
  "minimax",
  "meta",
  "inception",
  "google-vertex",
  "google-vertex-anthropic",
  "amazon-bedrock",
  "azure",
];

/** Gateways key models as "vendor/model"; they are searched last. */
const GATEWAYS = ["vercel", "openrouter"];

const PROVIDER_ALIASES: Record<string, string> = {
  gemini: "google",
  "google-ai": "google",
  "google-genai": "google",
  "google.generative-ai": "google",
  vertex: "google-vertex",
  "vertex-ai": "google-vertex",
  "google.vertex": "google-vertex",
  "google.vertex.anthropic": "google-vertex-anthropic",
  bedrock: "amazon-bedrock",
  "aws-bedrock": "amazon-bedrock",
  aws: "amazon-bedrock",
  "x-ai": "xai",
  grok: "xai",
  mistralai: "mistral",
  together: "togetherai",
  "together-ai": "togetherai",
  fireworks: "fireworks-ai",
  fireworksai: "fireworks-ai",
  moonshot: "moonshotai",
  qwen: "alibaba",
  dashscope: "alibaba",
  "z-ai": "zai",
  zhipu: "zai",
  "azure-openai": "azure",
  "meta-llama": "meta",
  gateway: "vercel",
  "ai-gateway": "vercel",
  "vercel-ai-gateway": "vercel",
  hf: "huggingface",
  // AI Gateway routing names.
  vertexanthropic: "google-vertex-anthropic",
  "vertex-anthropic": "google-vertex-anthropic",
};

/** OpenRouter suffixes that don't change the token price. */
const ROUTING_SUFFIX = /:(nitro|floor|exacto|online)$/;

interface CatalogIndex {
  byProvider: Map<string, Map<string, ModelInfo>>;
  byModel: Map<string, ModelInfo>;
}

const indexCache = new WeakMap<object, CatalogIndex>();
const convertedCache = new WeakMap<object, Catalog>();

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function pricingFromModelsDev(cost: ModelsDevModel["cost"]): Pricing | undefined {
  if (!cost || typeof cost !== "object") return undefined;
  const p: Pricing = {};
  if (isNum(cost.input)) p.input = cost.input;
  if (isNum(cost.output)) p.output = cost.output;
  if (isNum(cost.cache_read)) p.cacheRead = cost.cache_read;
  if (isNum(cost.cache_write)) p.cacheWrite = cost.cache_write;
  if (isNum(cost.reasoning)) p.reasoning = cost.reasoning;
  if (isNum(cost.input_audio)) p.inputAudio = cost.input_audio;
  if (isNum(cost.output_audio)) p.outputAudio = cost.output_audio;
  const tiers: PriceTier[] = [];
  if (Array.isArray(cost.tiers)) {
    for (const t of cost.tiers) {
      if (!t || t.tier?.type !== "context" || !isNum(t.tier.size)) continue;
      const tier: PriceTier = { above: t.tier.size };
      if (isNum(t.input)) tier.input = t.input;
      if (isNum(t.output)) tier.output = t.output;
      if (isNum(t.cache_read)) tier.cacheRead = t.cache_read;
      if (isNum(t.cache_write)) tier.cacheWrite = t.cache_write;
      if (isNum(t.reasoning)) tier.reasoning = t.reasoning;
      if (isNum(t.input_audio)) tier.inputAudio = t.input_audio;
      if (isNum(t.output_audio)) tier.outputAudio = t.output_audio;
      tiers.push(tier);
    }
  } else if (cost.context_over_200k && typeof cost.context_over_200k === "object") {
    const o = cost.context_over_200k;
    const tier: PriceTier = { above: 200_000 };
    if (isNum(o.input)) tier.input = o.input;
    if (isNum(o.output)) tier.output = o.output;
    if (isNum(o.cache_read)) tier.cacheRead = o.cache_read;
    if (isNum(o.cache_write)) tier.cacheWrite = o.cache_write;
    tiers.push(tier);
  }
  if (tiers.length) p.tiers = tiers.sort((a, b) => a.above - b.above);
  const multipliers = parseMultipliers(cost.multipliers);
  if (multipliers && Object.keys(p).length) p.multipliers = multipliers;
  return Object.keys(p).length ? p : undefined;
}

/** Mode names are short lowercase words like "fast" or "flex". */
const MODE_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** `service_tier` from a mode's request body (Bedrock nests it in `additionalModelRequestFields`). */
function serviceTierOf(body: unknown): string | undefined {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const nested = b.additionalModelRequestFields;
  const v =
    b.service_tier ?? (nested && typeof nested === "object" ? (nested as Record<string, unknown>).service_tier : undefined);
  return typeof v === "string" && v.trim() ? v.trim().toLowerCase() : undefined;
}

function modesFromModelsDev(m: ModelsDevModel): Record<string, ModelMode> | undefined {
  const raw = m.experimental?.modes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, ModelMode> = {};
  for (const [key, v] of Object.entries(raw)) {
    const name = key.toLowerCase();
    if (!MODE_NAME.test(name) || !v || typeof v !== "object") continue;
    const mode: ModelMode = {};
    const tier = serviceTierOf(v.provider?.body);
    if (tier) mode.serviceTier = tier;
    if (v.cost !== undefined) {
      // A listed price that doesn't make sense drops the mode, rather than keeping it as unpriced.
      const pricing = v.cost && typeof v.cost === "object" ? pricingFromModelsDev(v.cost) : undefined;
      if (pricing) delete pricing.tiers;
      if (pricing && !Object.values(pricing).every((x) => typeof x === "number" && x >= 0)) continue;
      if (!pricing && (!v.cost || typeof v.cost !== "object")) continue;
      if (pricing && (pricing.input !== undefined || pricing.output !== undefined)) mode.pricing = pricing;
    }
    out[name] = mode;
  }
  return Object.keys(out).length ? out : undefined;
}

function modelFromModelsDev(provider: string, id: string, m: ModelsDevModel): ModelInfo {
  const limit = m.limit && typeof m.limit === "object" ? m.limit : {};
  const info: ModelInfo = {
    id: `${provider}:${id}`,
    provider,
    model: id,
    limits: {},
  };
  if (typeof m.name === "string") info.name = m.name;
  if (isNum(limit.context)) info.limits.context = limit.context;
  if (isNum(limit.input)) info.limits.input = limit.input;
  if (isNum(limit.output)) info.limits.output = limit.output;
  const pricing = pricingFromModelsDev(m.cost);
  if (pricing) info.pricing = pricing;
  const modes = modesFromModelsDev(m);
  if (modes) info.modes = modes;
  if (typeof m.status === "string") info.status = m.status;
  return info;
}

function isProvider(v: unknown): v is ModelsDevProvider {
  return !!v && typeof v === "object" && typeof (v as ModelsDevProvider).models === "object";
}

/** Convert a models.dev catalog (or a single provider entry) into a Catalog. */
export function fromModelsDev(input: ModelsDevCatalog | ModelsDevProvider): Catalog {
  const cached = convertedCache.get(input);
  if (cached) return cached;
  const providers: Record<string, Record<string, ModelInfo>> = {};
  const entries: Array<[string, ModelsDevProvider]> = isProvider(input)
    ? [[String(input.id ?? "unknown"), input]]
    : Object.entries(input).filter((e): e is [string, ModelsDevProvider] => isProvider(e[1]));
  for (const [key, prov] of entries) {
    const pid = key.toLowerCase();
    const models: Record<string, ModelInfo> = {};
    for (const [mid, m] of Object.entries(prov.models)) {
      if (!m || typeof m !== "object") continue;
      models[mid.toLowerCase()] = modelFromModelsDev(pid, mid.toLowerCase(), m);
    }
    providers[pid] = models;
  }
  const catalog: Catalog = { kind: "token-tariff-catalog", providers };
  convertedCache.set(input, catalog);
  return catalog;
}

/** Build a Catalog from your own model list. */
export function createCatalog(models: Array<Omit<ModelInfo, "id"> & { id?: string }>): Catalog {
  const providers: Record<string, Record<string, ModelInfo>> = {};
  for (const m of models) {
    const provider = m.provider.toLowerCase();
    const model = m.model.toLowerCase();
    (providers[provider] ??= {})[model] = { ...m, provider, model, id: `${provider}:${model}` };
  }
  return { kind: "token-tariff-catalog", providers };
}

export function toCatalog(input: CatalogLike): Catalog {
  if ((input as Catalog).kind === "token-tariff-catalog") return input as Catalog;
  return fromModelsDev(input as ModelsDevCatalog | ModelsDevProvider);
}

function providerRank(p: string): number {
  const i = PROVIDER_PRIORITY.indexOf(p);
  if (i >= 0) return i;
  if (GATEWAYS.includes(p)) return 10_000;
  return 1_000;
}

function buildIndex(catalog: Catalog): CatalogIndex {
  const byProvider = new Map<string, Map<string, ModelInfo>>();
  const byModel = new Map<string, ModelInfo>();
  const order = Object.keys(catalog.providers).sort(
    (a, b) => providerRank(a) - providerRank(b) || (a < b ? -1 : a > b ? 1 : 0),
  );
  for (const p of order) {
    const models = new Map<string, ModelInfo>();
    for (const [mid, info] of Object.entries(catalog.providers[p] ?? {})) {
      models.set(mid, info);
      if (!byModel.has(mid)) byModel.set(mid, info);
    }
    byProvider.set(p, models);
  }
  return { byProvider, byModel };
}

function getIndex(catalog: Catalog): CatalogIndex {
  let idx = indexCache.get(catalog);
  if (!idx) {
    idx = buildIndex(catalog);
    indexCache.set(catalog, idx);
  }
  return idx;
}

/** Map a provider name (or AI SDK provider string like "google.vertex.chat") to a catalog key. */
function resolveProvider(raw: string, idx: CatalogIndex): string | undefined {
  return resolveName(raw, (name) => idx.byProvider.has(name));
}

function resolveName(raw: string, has: (name: string) => boolean): string | undefined {
  let p = raw;
  for (;;) {
    for (const cand of [p, PROVIDER_ALIASES[p], p.replace(/\./g, "-")]) {
      if (cand && has(cand)) return cand;
      const aliased = cand ? PROVIDER_ALIASES[cand] : undefined;
      if (aliased && has(aliased)) return aliased;
    }
    const dot = p.lastIndexOf(".");
    if (dot <= 0) return undefined;
    p = p.slice(0, dot);
  }
}

const KNOWN_PROVIDERS = new Set([...PROVIDER_PRIORITY, ...GATEWAYS, ...Object.values(PROVIDER_ALIASES)]);

/**
 * The provider a provider name or an id's "provider:" / "provider/" prefix asks for, as a catalog key.
 * Also answers for well-known providers this catalog doesn't list ("azure" in a catalog with only openai).
 * With `fromId`, the prefix of a model id is read instead.
 */
export function requestedProvider(catalog: Catalog, raw: string, fromId = false): string | undefined {
  if (typeof raw !== "string") return undefined;
  let p = raw.trim().toLowerCase();
  if (fromId) {
    const sep = p.search(/[:/]/);
    if (sep <= 0) return undefined;
    p = p.slice(0, sep);
  }
  if (!p) return undefined;
  return resolveProvider(p, getIndex(catalog)) ?? resolveName(p, (name) => KNOWN_PROVIDERS.has(name));
}

const dotToDash = (s: string) => s.replace(/(\d)\.(\d)/g, "$1-$2");
const dashToDot = (s: string) => s.replace(/(\d)-(\d)(?!\d)/g, "$1.$2");
const stripVersionSuffix = (s: string) =>
  s.replace(/(-\d{8}|-\d{4}-\d{2}-\d{2}|@\d{8}|-latest)$/, "");

function modelVariants(m: string): string[] {
  const out: string[] = [];
  const add = (x: string) => {
    if (x && !out.includes(x)) out.push(x);
  };
  const bases = [m];
  const plain = m.replace(/^models\//, "");
  if (plain !== m) bases.push(plain);
  for (const b of bases) {
    add(b);
    add(dotToDash(b));
    add(dashToDot(b));
  }
  for (const b of bases) {
    const s = stripVersionSuffix(b);
    if (s !== b) {
      add(s);
      add(dotToDash(s));
      add(dashToDot(s));
    }
  }
  return out;
}

/**
 * Find a model. Accepts "provider:model", "provider/model", bare "model",
 * AI Gateway / OpenRouter ids, AI SDK provider strings ("openai.chat:gpt-4o"),
 * date-suffixed snapshots and "3.5" vs "3-5" spellings.
 */
export function lookupModel(catalog: Catalog, modelId: string): ModelInfo | undefined {
  if (typeof modelId !== "string") return undefined;
  const id = modelId.trim().toLowerCase();
  if (!id) return undefined;
  const hit = lookupId(catalog, id);
  if (hit || !ROUTING_SUFFIX.test(id)) return hit;
  // ":free" and ":batch" are separate catalog entries with their own prices, so they are never stripped.
  return lookupId(catalog, id.replace(ROUTING_SUFFIX, ""));
}

/**
 * Find a model in one provider only, with no fallback to other providers.
 * `provider` can be an alias or an AI Gateway routing name ("bedrock", "vertex", "vertexAnthropic").
 */
export function lookupInProvider(catalog: Catalog, provider: string, model: string): ModelInfo | undefined {
  if (typeof provider !== "string" || typeof model !== "string") return undefined;
  const idx = getIndex(catalog);
  const raw = provider.trim().toLowerCase();
  const p = resolveProvider(raw, idx);
  // Claude on Vertex is its own models.dev provider, but routing just says "vertex".
  const vertex = p === "google-vertex" || PROVIDER_ALIASES[raw] === "google-vertex";
  const providers = [p, vertex ? "google-vertex-anthropic" : undefined];
  for (const name of providers) {
    if (!name) continue;
    const models = idx.byProvider.get(name);
    if (!models) continue;
    for (const v of modelVariants(model.trim().toLowerCase())) {
      const hit = models.get(v);
      if (hit) return hit;
    }
  }
  return undefined;
}

function lookupId(catalog: Catalog, id: string): ModelInfo | undefined {
  const idx = getIndex(catalog);

  const sep = id.search(/[:/]/);
  let provider: string | undefined;
  let rest = id;
  let prefix = "";
  if (sep > 0) {
    prefix = id.slice(0, sep);
    provider = resolveProvider(prefix, idx);
    if (provider) rest = id.slice(sep + 1);
  }

  if (provider) {
    const models = idx.byProvider.get(provider);
    if (models) {
      for (const v of modelVariants(rest)) {
        const hit = models.get(v);
        if (hit) return hit;
      }
    }
  }

  // Gateway ids such as "anthropic/claude-sonnet-4.5" or "meta-llama/llama-3.3-70b-instruct".
  if (sep > 0) {
    const tail = id.slice(sep + 1);
    for (const g of GATEWAYS) {
      const models = idx.byProvider.get(g);
      if (!models) continue;
      for (const v of modelVariants(tail)) {
        const hit = models.get(`${prefix}/${v}`);
        if (hit) return hit;
      }
    }
  }

  const tries = rest === id ? [id] : [rest, id];
  for (const t of tries) {
    for (const v of modelVariants(t)) {
      const hit = idx.byModel.get(v);
      if (hit) return hit;
    }
  }
  return undefined;
}

/** True when the catalog knows this provider (aliases and dotted AI SDK provider names included). */
export function hasProvider(catalog: Catalog, provider: string): boolean {
  return typeof provider === "string" && !!resolveProvider(provider.trim().toLowerCase(), getIndex(catalog));
}

export function listCatalogModels(catalog: Catalog, filter?: { provider?: string }): ModelInfo[] {
  const idx = getIndex(catalog);
  const out: ModelInfo[] = [];
  if (filter?.provider) {
    const p = resolveProvider(filter.provider.toLowerCase(), idx);
    const models = p ? idx.byProvider.get(p) : undefined;
    return models ? [...models.values()] : [];
  }
  for (const models of idx.byProvider.values()) out.push(...models.values());
  return out;
}
