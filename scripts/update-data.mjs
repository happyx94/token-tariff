#!/usr/bin/env node
// Refresh data/catalog.json from models.dev.
//
//   node scripts/update-data.mjs                 fetch, validate, write
//   node scripts/update-data.mjs --input f.json  use a local copy of api.json
//   node scripts/update-data.mjs --force         skip the change-size checks
//
// Exits non-zero (and writes nothing) when upstream data looks malformed or the
// change is too large to ship without a human look.
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "data", "catalog.json");
const SOURCE = "https://models.dev/api.json";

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

const PRICE_KEYS = ["input", "output", "cache_read", "cache_write", "reasoning"];
const LIMIT_KEYS = ["context", "input", "output"];

class DataError extends Error {}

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

/** Normalize one models.dev model. Returns null for entries we skip, throws-free. */
export function cleanModel(id, m, where, problems) {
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
  return out;
}

export function buildCatalog(upstream) {
  if (!upstream || typeof upstream !== "object" || Array.isArray(upstream))
    throw new DataError("upstream is not a JSON object");
  const problems = [];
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
      const clean = cleanModel(id, m, `${p}:${id}`, problems);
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
  for (const s of SENTINELS) {
    const [p, id] = s.split(":");
    if (!providers[p]?.[id]?.cost) throw new DataError(`sentinel model missing or unpriced: ${s}`);
  }
  return { source: SOURCE, license: "MIT, Copyright (c) 2025 models.dev", providers };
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
    for (const k of ["input", "output"]) {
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
  return { before: a.size, after: b.size, bigPriceChanges: big };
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

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const inputIdx = args.indexOf("--input");
  let upstream;
  if (inputIdx >= 0) {
    upstream = JSON.parse(readFileSync(args[inputIdx + 1], "utf8"));
  } else {
    const res = await fetch(SOURCE, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new DataError(`fetch ${SOURCE}: HTTP ${res.status}`);
    const text = await res.text();
    try {
      upstream = JSON.parse(text);
    } catch {
      throw new DataError("upstream is not valid JSON");
    }
  }
  const next = buildCatalog(upstream);
  const prevText = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
  const nextText = serialize(next);
  const changed = prevText !== nextText;
  if (changed && prevText && !force) {
    const stats = checkChange(JSON.parse(prevText), next);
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
