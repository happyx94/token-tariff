#!/usr/bin/env node
// Refresh data/catalog.json from models.dev.
//
//   node scripts/update-data.mjs                    fetch, validate, write
//   node scripts/update-data.mjs --input f.json     use a local copy of api.json
//   node scripts/update-data.mjs --input-v2 f.json  use a local copy of the v2 api.json
//   node scripts/update-data.mjs --no-v2            v1 only (keeps the last v2 extras)
//   node scripts/update-data.mjs --force            skip the change-size checks
//
// The v1 api.json is the main source. Text models that models.dev only lists in
// its experimental v2 API (for example openai:chat-latest) are added from v2 when
// v1 has no entry with that id. v2 is best effort: if it can't be fetched or looks
// wrong, the extras from the last catalog are kept and the run carries on.
//
// Exits non-zero (and writes nothing) when upstream data looks malformed or the
// change is too large to ship without a human look.
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "data", "catalog.json");
const SOURCE = "https://models.dev/api.json";
const SOURCE_V2 = "https://models.dev/experimental/v2.0/api.json";

export const PROVIDERS = [
  "openai", "anthropic", "google", "google-vertex", "google-vertex-anthropic",
  "amazon-bedrock", "azure", "xai", "mistral", "deepseek", "groq", "cerebras",
  "togetherai", "fireworks-ai", "deepinfra", "perplexity", "cohere", "moonshotai",
  "alibaba", "zai", "minimax", "meta", "inception", "nvidia", "huggingface",
  "baseten", "vercel", "openrouter",
];
const REQUIRED = ["openai", "anthropic", "google", "xai", "mistral", "deepseek", "vercel", "openrouter"];
const SENTINELS = ["openai:gpt-4o", "openai:gpt-4o-mini", "anthropic:claude-haiku-4-5", "google:gemini-2.5-flash"];

const MAX_PRICE = 5000; // USD per 1M tokens
const MAX_TOKENS = 100_000_000;
const MAX_INVALID_RATIO = 0.02;
const MAX_MODEL_DROP_RATIO = 0.1;
const BIG_PRICE_CHANGE = 0.5; // relative
const MAX_BIG_PRICE_CHANGES = 25;
const MAX_BIG_PRICE_CHANGE_RATIO = 0.05;

// models.dev's experimental per-model modes (OpenAI priority/flex, Anthropic fast, ...).
const MODE_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MAX_MODE_DROP_RATIO = 0.5;
const MIN_MODES_FOR_CHECK = 20;

const PRICE_KEYS = ["input", "output", "cache_read", "cache_write", "reasoning", "input_audio", "output_audio"];
const LIMIT_KEYS = ["context", "input", "output"];

// More v2-only additions than this means v2 changed shape or we read it wrong.
const MAX_V2_EXTRAS = 150;
// Share of models in both v1 and v2 whose translated v2 input/output prices must
// match v1 before we trust v2 at all.
const MIN_V2_AGREEMENT = 0.95;

// models.dev leaves allowlist-only models out of its catalog ("Restricted models"
// in its AGENTS.md), but OpenAI's cyber models are still listed as v2-only entries.
// models.dev's own gpt-6-cyber file notes access needs OpenAI's Daybreak Red program
// plus approval (https://openai.com/daybreak/).
export const RESTRICTED = [/(?:^|[/.])gpt-[\d.]+-(?:cyber|rosalind|astra-law)(?:$|[-:@])/];
export const isRestricted = (id) => RESTRICTED.some((re) => re.test(id));

export class DataError extends Error {}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

function cleanPrices(src, where, problems) {
  const out = {};
  for (const k of PRICE_KEYS) {
    if (src[k] === undefined || src[k] === null) continue;
    if (!isNum(src[k]) || src[k] < 0 || src[k] > MAX_PRICE) {
      problems.push(`${where}.${k}=${JSON.stringify(src[k])}`);
      return null;
    }
    out[k] = src[k];
  }
  return out;
}

/** `service_tier` from a mode's request body (Bedrock nests it in additionalModelRequestFields). */
function serviceTierOf(body) {
  if (!body || typeof body !== "object") return undefined;
  const v = body.service_tier ?? body.additionalModelRequestFields?.service_tier;
  return typeof v === "string" && v.trim() ? v.trim().toLowerCase() : undefined;
}

/**
 * Normalize `experimental.modes`. A bad mode is left out (noted in `notes`) without dropping
 * the model, since modes are an extra. Returns undefined when there are none.
 */
export function cleanModes(raw, where, notes = []) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    notes.push(`${where}.modes not an object`);
    return undefined;
  }
  const out = {};
  for (const [key, md] of Object.entries(raw)) {
    const name = key.toLowerCase();
    if (!MODE_NAME.test(name) || !md || typeof md !== "object" || out[name]) {
      notes.push(`${where}.modes.${key}`);
      continue;
    }
    const mode = {};
    const tier = serviceTierOf(md.provider?.body);
    if (tier) mode.service_tier = tier;
    if (md.cost !== undefined) {
      const bad = [];
      const cost = md.cost && typeof md.cost === "object" ? cleanPrices(md.cost, `${where}.modes.${name}.cost`, bad) : null;
      if (!cost) {
        notes.push(bad[0] ?? `${where}.modes.${name}.cost not an object`);
        continue;
      }
      if (isNum(cost.input) || isNum(cost.output)) mode.cost = cost;
    }
    out[name] = mode;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Normalize one models.dev model. Returns null for entries we skip, throws-free. */
export function cleanModel(id, m, where, problems, notes = []) {
  if (!m || typeof m !== "object") {
    problems.push(`${where}: not an object`);
    return null;
  }
  const out = {};
  const outMods = m.modalities?.output;
  if (Array.isArray(outMods) && !outMods.includes("text") && !/embed/.test(id)) return null;
  if (typeof m.name === "string" && m.name.trim()) out.name = m.name.trim();

  if (m.limit !== undefined) {
    if (!m.limit || typeof m.limit !== "object") {
      problems.push(`${where}.limit not an object`);
      return null;
    }
    const limit = {};
    for (const k of LIMIT_KEYS) {
      const v = m.limit[k];
      if (v === undefined || v === null || v === 0) continue;
      if (!isNum(v) || v < 0 || v > MAX_TOKENS || !Number.isInteger(v)) {
        problems.push(`${where}.limit.${k}=${JSON.stringify(v)}`);
        return null;
      }
      limit[k] = v;
    }
    if (Object.keys(limit).length) out.limit = limit;
  }

  if (m.cost !== undefined) {
    if (!m.cost || typeof m.cost !== "object") {
      problems.push(`${where}.cost not an object`);
      return null;
    }
    const cost = cleanPrices(m.cost, `${where}.cost`, problems);
    if (!cost) return null;
    const tiers = [];
    if (Array.isArray(m.cost.tiers)) {
      for (const [i, t] of m.cost.tiers.entries()) {
        if (!t || t.tier?.type !== "context") continue;
        if (!isNum(t.tier.size) || t.tier.size <= 0 || t.tier.size > MAX_TOKENS) {
          problems.push(`${where}.cost.tiers[${i}].tier.size`);
          return null;
        }
        const p = cleanPrices(t, `${where}.cost.tiers[${i}]`, problems);
        if (!p) return null;
        tiers.push({ size: t.tier.size, ...p });
      }
    } else if (m.cost.context_over_200k && typeof m.cost.context_over_200k === "object") {
      const p = cleanPrices(m.cost.context_over_200k, `${where}.cost.context_over_200k`, problems);
      if (!p) return null;
      tiers.push({ size: 200000, ...p });
    }
    if (tiers.length) cost.tiers = tiers.sort((a, b) => a.size - b.size);
    if (Object.keys(cost).length) out.cost = cost;
  }
  if (typeof m.status === "string" && m.status) out.status = m.status;
  if (!out.limit && !out.cost) return null;
  const modes = cleanModes(m.experimental?.modes, where, notes);
  if (modes) out.modes = modes;
  return out;
}

export function buildCatalog(upstream) {
  if (!upstream || typeof upstream !== "object" || Array.isArray(upstream))
    throw new DataError("upstream is not a JSON object");
  const problems = [];
  const notes = [];
  let seen = 0;
  const providers = {};
  for (const p of PROVIDERS) {
    const prov = upstream[p];
    if (!prov || typeof prov !== "object" || !prov.models || typeof prov.models !== "object") {
      if (REQUIRED.includes(p)) throw new DataError(`required provider missing: ${p}`);
      console.warn(`warn: provider missing upstream, skipped: ${p}`);
      continue;
    }
    const models = {};
    for (const [rawId, m] of Object.entries(prov.models)) {
      seen++;
      const id = rawId.toLowerCase();
      const clean = cleanModel(id, m, `${p}:${id}`, problems, notes);
      if (clean) models[id] = clean;
    }
    if (REQUIRED.includes(p) && Object.keys(models).length === 0)
      throw new DataError(`required provider has no usable models: ${p}`);
    providers[p] = models;
  }
  if (problems.length) {
    console.warn(`warn: ${problems.length} invalid entries dropped:\n  ${problems.slice(0, 20).join("\n  ")}`);
    if (problems.length / Math.max(1, seen) > MAX_INVALID_RATIO)
      throw new DataError(`too many invalid entries (${problems.length} of ${seen})`);
  }
  if (notes.length) console.warn(`warn: ${notes.length} invalid modes skipped:\n  ${notes.slice(0, 10).join("\n  ")}`);
  for (const s of SENTINELS) {
    const [p, id] = s.split(":");
    if (!providers[p]?.[id]?.cost) throw new DataError(`sentinel model missing or unpriced: ${s}`);
  }
  return { source: SOURCE, license: "MIT, Copyright (c) 2025 models.dev", providers };
}


// --- models.dev v2 -----------------------------------------------------------
// Mirrors models.dev's own v2 to v1 cost translation (packages/core/src/translate.ts):
// per-token text prices only, context overrides become tiers, the first cache
// write lifetime listed is the v1 cache_write price.

const perToken = (unit) => unit === undefined || unit === "token";
const firstPrice = (w) => (w && typeof w === "object" ? Object.values(w)[0] : w);
const cacheWrite = (c) =>
  c && typeof c === "object" ? firstPrice(c.write) ?? firstPrice(c.explicit?.write) : undefined;
const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const isContextOnly = (when) =>
  !!when && typeof when === "object" && Object.keys(when).length > 0 && Object.keys(when).every((k) => k === "context");

/**
 * v2 `cost` to the v1 shape, or undefined when it has no per-token text price pair.
 * `reasons` is the model's reasoning support. Upstream uses the resolved value
 * (inherited from base_model); v2 publishes it resolved on the model.
 */
export function v2CostToV1(cost, reasons = true) {
  const input = cost?.text?.input;
  const output = cost?.text?.output;
  if (!input || !output || typeof input !== "object" || typeof output !== "object") return undefined;
  if (!perToken(input.unit) || !perToken(output.unit)) return undefined;
  const tiers = new Map();
  const tierFor = (when) => {
    const size = when.context?.gt ?? when.context?.gte;
    if (typeof size !== "number") return null;
    let t = tiers.get(size);
    if (!t) tiers.set(size, (t = { tier: { type: "context", size }, input: input.price, output: output.price }));
    return t;
  };
  for (const o of Array.isArray(input.overrides) ? input.overrides : []) {
    if (!isContextOnly(o?.when)) continue;
    const t = tierFor(o.when);
    if (!t) return undefined;
    Object.assign(t, defined({ input: o.price, cache_read: o.cache?.read, cache_write: cacheWrite(o.cache) }));
  }
  for (const o of Array.isArray(output.overrides) ? output.overrides : []) {
    if (!isContextOnly(o?.when)) continue;
    const t = tierFor(o.when);
    if (!t) return undefined;
    Object.assign(t, defined({ output: o.price, reasoning: reasons ? o.reasoning : undefined }));
  }
  return defined({
    input: input.price,
    output: output.price,
    reasoning: reasons ? output.reasoning : undefined,
    cache_read: input.cache?.read,
    cache_write: cacheWrite(input.cache),
    tiers: tiers.size ? [...tiers.values()] : undefined,
  });
}

/**
 * Text models in the v2 catalog that v1 doesn't list for the same provider.
 * Returns { "<provider>:<id>": model } in our catalog shape. Never throws on
 * odd entries; they are skipped and reported in `problems`.
 */
export function v2Extras(upstreamV2, upstream, providers, problems = []) {
  if (!upstreamV2 || typeof upstreamV2 !== "object" || Array.isArray(upstreamV2))
    throw new DataError("v2 upstream is not a JSON object");
  for (const p of REQUIRED) {
    const models = upstreamV2[p]?.models;
    if (!models || typeof models !== "object" || Object.keys(models).length === 0)
      throw new DataError(`v2 upstream has no models for required provider: ${p}`);
  }
  const out = {};
  for (const p of Object.keys(providers)) {
    const prov = upstreamV2[p];
    if (!prov || typeof prov !== "object" || !prov.models || typeof prov.models !== "object") continue;
    const v1Ids = new Set(Object.keys(upstream?.[p]?.models ?? {}).map((k) => k.toLowerCase()));
    for (const [rawId, m] of Object.entries(prov.models)) {
      const id = rawId.toLowerCase();
      if (v1Ids.has(id) || providers[p][id]) continue;
      if (!m || typeof m !== "object" || m.type !== "chat" || isRestricted(id) || /moderation/.test(id)) continue;
      // Text prices only: models that also output or bill audio, video or images
      // would come out far too cheap.
      const outMods = m.modalities?.output;
      if (!Array.isArray(outMods) || outMods.some((x) => x !== "text")) continue;
      if (m.cost && ["audio", "video", "image"].some((k) => m.cost[k] !== undefined)) continue;
      if (out[`${p}:${id}`]) {
        problems.push(`v2 ${p}:${id}: duplicate id (case)`);
        continue;
      }
      const cost = v2CostToV1(m.cost, m.capabilities?.reasoning?.supported !== false);
      if (!cost) continue;
      const clean = cleanModel(
        id,
        { name: m.name, limit: m.limit, status: m.status, modalities: m.modalities, cost },
        `v2 ${p}:${id}`,
        problems,
      );
      if (clean?.cost) out[`${p}:${id}`] = clean;
    }
  }
  return out;
}

/**
 * Throws unless v2 looks like the catalog we know: the sentinel models translate
 * and most models listed in both v1 and v2 get the same input/output prices.
 */
export function checkV2(upstreamV2, upstream) {
  for (const s of SENTINELS) {
    const [p, id] = s.split(":");
    const m = upstreamV2?.[p]?.models?.[id];
    if (!v2CostToV1(m?.cost)) throw new DataError(`v2 sentinel model missing or unpriced: ${s}`);
  }
  let both = 0;
  let same = 0;
  for (const p of PROVIDERS) {
    const a = upstream?.[p]?.models;
    const b = upstreamV2?.[p]?.models;
    if (!a || !b || typeof b !== "object") continue;
    for (const [id, m1] of Object.entries(a)) {
      if (!isNum(m1?.cost?.input) || !isNum(m1?.cost?.output) || !b[id]) continue;
      both++;
      const c = v2CostToV1(b[id].cost);
      if (c && c.input === m1.cost.input && c.output === m1.cost.output) same++;
    }
  }
  if (!both || same / both < MIN_V2_AGREEMENT)
    throw new DataError(`v2 prices match v1 for only ${same} of ${both} shared models`);
  return { both, same };
}

/**
 * Picks the v2 extras for this run. `loadV2` returns the v2 catalog (or throws).
 * Any problem with v2 keeps the extras from `prev` and returns a warning instead
 * of failing the run.
 */
export async function resolveExtras(loadV2, upstream, next, prev) {
  const kept = previousExtras(prev);
  try {
    const upstreamV2 = await loadV2();
    const problems = [];
    const extras = v2Extras(upstreamV2, upstream, next.providers, problems);
    checkV2(upstreamV2, upstream);
    const n = Object.keys(extras).length;
    if (n > MAX_V2_EXTRAS) throw new DataError(`${n} v2-only models, more than ${MAX_V2_EXTRAS}`);
    if (n === 0 && Object.keys(kept).length) throw new DataError("v2 gave no extras, the last catalog had some");
    return { extras, problems };
  } catch (err) {
    // v2 is a bonus, so even an unexpected error (an odd shape we didn't guard)
    // only costs the fresh extras, not the v1 refresh.
    const why = err instanceof DataError ? err.message : `unexpected error: ${err instanceof Error ? err.message : err}`;
    return { extras: kept, problems: [], warning: `v2 skipped, keeping the last v2 extras: ${why}` };
  }
}

/** Adds extras to `catalog` (in place) and records their keys in `catalog.v2_only`. */
export function addExtras(catalog, extras) {
  const keys = [];
  for (const [key, m] of Object.entries(extras)) {
    const i = key.indexOf(":");
    const p = key.slice(0, i);
    const id = key.slice(i + 1);
    if (!catalog.providers[p] || catalog.providers[p][id]) continue;
    catalog.providers[p][id] = m;
    keys.push(key);
  }
  if (keys.length) catalog.v2_only = keys.sort();
  else delete catalog.v2_only;
  return catalog;
}

/** The v2 extras recorded in a previous catalog, to keep when v2 is unavailable. */
export function previousExtras(prev) {
  const out = {};
  for (const key of Array.isArray(prev?.v2_only) ? prev.v2_only : []) {
    const i = key.indexOf(":");
    const m = prev.providers?.[key.slice(0, i)]?.[key.slice(i + 1)];
    if (m && !isRestricted(key.slice(i + 1))) out[key] = m;
  }
  return out;
}

function flatten(catalog) {
  const out = new Map();
  for (const [p, models] of Object.entries(catalog.providers ?? {}))
    for (const [id, m] of Object.entries(models)) out.set(`${p}:${id}`, m);
  return out;
}

/** Throws when the change from `prev` to `next` is suspiciously large. */
export function checkChange(prev, next) {
  const a = flatten(prev);
  const b = flatten(next);
  if (a.size && b.size < a.size * (1 - MAX_MODEL_DROP_RATIO))
    throw new DataError(`model count dropped from ${a.size} to ${b.size}`);
  let common = 0;
  const big = [];
  for (const [key, before] of a) {
    const after = b.get(key);
    if (!after?.cost || !before.cost) continue;
    common++;
    for (const k of ["input", "output", "input_audio", "output_audio"]) {
      const x = before.cost[k];
      const y = after.cost[k];
      if (!isNum(x) || x === 0) continue;
      if (!isNum(y) || Math.abs(y - x) / x > BIG_PRICE_CHANGE) {
        big.push(`${key}.${k}: ${x} -> ${y}`);
        break;
      }
    }
  }
  if (big.length > MAX_BIG_PRICE_CHANGES || (common && big.length / common > MAX_BIG_PRICE_CHANGE_RATIO))
    throw new DataError(`${big.length} large price changes (of ${common}):\n  ${big.slice(0, 20).join("\n  ")}`);
  // Modes are still experimental upstream. If most of them vanish at once, the shape
  // probably moved, and shipping that would quietly drop mode pricing.
  // Counts mode entries, so losing one kind (say every flex mode) is caught too.
  const modeCount = (m) => [...m.values()].reduce((n, x) => n + (x.modes ? Object.keys(x.modes).length : 0), 0);
  const modesBefore = modeCount(a);
  const modesAfter = modeCount(b);
  if (modesBefore >= MIN_MODES_FOR_CHECK && modesAfter < modesBefore * (1 - MAX_MODE_DROP_RATIO))
    throw new DataError(`modes dropped from ${modesBefore} to ${modesAfter}`);
  return { before: a.size, after: b.size, bigPriceChanges: big, modesBefore, modesAfter };
}

function sortKeys(o) {
  if (Array.isArray(o)) return o.map(sortKeys);
  if (!o || typeof o !== "object") return o;
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]));
}

/** Stable output with one model per line, so diffs stay readable. */
export function serialize(catalog) {
  const lines = ["{"];
  lines.push(`  "source": ${JSON.stringify(catalog.source)},`);
  lines.push(`  "license": ${JSON.stringify(catalog.license)},`);
  if (catalog.v2_only?.length) lines.push(`  "v2_only": ${JSON.stringify(catalog.v2_only)},`);
  lines.push(`  "providers": {`);
  const provs = Object.keys(catalog.providers).sort();
  provs.forEach((p, i) => {
    lines.push(`    ${JSON.stringify(p)}: {`);
    const ids = Object.keys(catalog.providers[p]).sort();
    ids.forEach((id, j) => {
      const comma = j < ids.length - 1 ? "," : "";
      lines.push(`      ${JSON.stringify(id)}: ${JSON.stringify(sortKeys(catalog.providers[p][id]))}${comma}`);
    });
    lines.push(`    }${i < provs.length - 1 ? "," : ""}`);
  });
  lines.push("  }", "}", "");
  return lines.join("\n");
}

async function fetchJson(url) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  } catch (err) {
    throw new DataError(`fetch ${url}: ${err instanceof Error ? err.message : err}`);
  }
  if (!res.ok) throw new DataError(`fetch ${url}: HTTP ${res.status}`);
  let text;
  try {
    text = await res.text();
  } catch (err) {
    throw new DataError(`read ${url}: ${err instanceof Error ? err.message : err}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new DataError(`${url} is not valid JSON`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const arg = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const input = arg("--input");
  const upstream = input ? JSON.parse(readFileSync(input, "utf8")) : await fetchJson(SOURCE);
  const next = buildCatalog(upstream);
  const prevText = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
  const prev = prevText ? JSON.parse(prevText) : null;

  let extras = previousExtras(prev);
  if (!args.includes("--no-v2")) {
    const inputV2 = arg("--input-v2");
    // A local file is read up front, so a bad path or bad JSON fails the run.
    const localV2 = inputV2 ? JSON.parse(readFileSync(inputV2, "utf8")) : undefined;
    const res = await resolveExtras(() => (inputV2 ? localV2 : fetchJson(SOURCE_V2)), upstream, next, prev);
    if (res.problems.length)
      console.warn(`warn: ${res.problems.length} invalid v2 entries skipped:\n  ${res.problems.slice(0, 10).join("\n  ")}`);
    if (res.warning) {
      console.warn(`warn: ${res.warning}`);
      if (process.env.GITHUB_ACTIONS) console.log(`::warning title=v2 skipped::${res.warning.replace(/\r?\n/g, " ")}`);
    }
    extras = res.extras;
  }
  addExtras(next, extras);
  console.log(`v2-only models added: ${next.v2_only?.length ?? 0}`);

  const nextText = serialize(next);
  const changed = prevText !== nextText;
  if (changed && prev && !force) {
    const stats = checkChange(prev, next);
    console.log(`models: ${stats.before} -> ${stats.after}, large price changes: ${stats.bigPriceChanges.length}`);
  }
  if (changed) writeFileSync(OUT, nextText);
  console.log(changed ? "data changed" : "data unchanged");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err instanceof DataError ? `data check failed: ${err.message}` : err);
    process.exit(1);
  });
}
