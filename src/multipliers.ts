import type { ModeOptions, ModelInfo, PriceCondition, PriceFactor, PriceMultiplier } from "./types.js";

// models.dev price multipliers (`cost.multipliers` in its v2 API), limited to conditions on the time
// and region of a call. A condition that needs a value the caller didn't give (no `at`, no `region`)
// is unknown, and an unknown condition never applies a multiplier, so a call priced without `at`
// costs what it did before multipliers existed.

type Tri = boolean | undefined;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const OPS: Record<string, readonly string[]> = {
  utc_days: ["equals", "in"],
  utc_hours: ["equals", "lt", "lte", "gt", "gte"],
  date: ["equals", "lt", "lte", "gt", "gte"],
  holiday: ["equals", "in"],
  region: ["equals", "in"],
};
const MAX_DEPTH = 6;
const MAX_RULES = 16;
const MAX_FACTOR = 10;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const okFactor = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_FACTOR;

/** "HH:MM" to minutes since midnight. */
function minutes(v: unknown): number | undefined {
  const m = typeof v === "string" ? /^([01]\d|2[0-4]):([0-5]\d)$/.exec(v) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

function validWhen(w: unknown, depth: number): boolean {
  if (!isObj(w) || depth > MAX_DEPTH || !Object.keys(w).length) return false;
  return Object.entries(w).every(([k, v]) => {
    if (k === "all" || k === "any") return Array.isArray(v) && v.length > 0 && v.every((x) => validWhen(x, depth + 1));
    if (k === "not") return validWhen(v, depth + 1);
    const ops = OPS[k];
    if (!ops || !isObj(v) || !Object.keys(v).length) return false;
    return Object.entries(v).every(([op, x]) => {
      if (!ops.includes(op)) return false;
      const one = (y: unknown) =>
        k === "utc_days" ? DAYS.includes(y as string)
        : k === "utc_hours" ? minutes(y) !== undefined
        : k === "date" ? isDate(y)
        : typeof y === "string" && y.length > 0;
      return op === "in" ? Array.isArray(x) && x.length > 0 && x.every(one) : one(x);
    });
  });
}

function validSide(s: unknown, keys: Record<string, (v: unknown) => boolean>): boolean {
  if (okFactor(s)) return true;
  return isObj(s) && Object.entries(s).every(([k, v]) => keys[k] !== undefined && keys[k](v));
}
const validCache = (c: unknown) => validSide(c, { read: okFactor, write: okFactor });
const validInput = (s: unknown) => validSide(s, { price: okFactor, cache: validCache });
const validOutput = (s: unknown) => validSide(s, { price: okFactor, reasoning: okFactor });
const validModality = (m: unknown) => validSide(m, { input: validInput, output: validOutput });

function validFactor(f: unknown): boolean {
  if (okFactor(f)) return true;
  if (!isObj(f)) return false;
  const known = Object.keys(f).filter((k) => k === "text" || k === "audio");
  return known.length > 0 && known.every((k) => validModality(f[k]));
}

/**
 * The multipliers token-tariff can apply from a models.dev list, or undefined when there are none.
 * Rules with other conditions (batch, service tier, image size) or factors it can't read are dropped.
 */
export function parseMultipliers(raw: unknown): PriceMultiplier[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PriceMultiplier[] = [];
  for (const r of raw) {
    if (isObj(r) && validWhen(r.when, 0) && validFactor(r.factor))
      out.push({ when: r.when as PriceCondition, factor: r.factor as PriceFactor });
  }
  return out.length && out.length <= MAX_RULES ? out : undefined;
}

/**
 * DeepSeek's peak hours, from its Models & Pricing page: off-peak rates are half the peak rates, and
 * peak is 01:00-04:00 and 06:00-10:00 UTC, Monday through Friday, except Chinese public holidays.
 * models.dev lists the off-peak rates plus this rule. Used for DeepSeek models whose data has no
 * multipliers (a catalog fetched from models.dev's v1 API, which leaves them out).
 */
function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export const DEEPSEEK_PEAK: PriceMultiplier = deepFreeze({
  when: {
    utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
    any: [
      { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
      { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
    ],
    not: { holiday: { equals: "CN" } },
  },
  factor: 2,
} as PriceMultiplier);

/** The multipliers for a model: its own, else DeepSeek's peak hours for a DeepSeek model. */
export function multipliersFor(model: Pick<ModelInfo, "provider" | "pricing"> | undefined): readonly PriceMultiplier[] {
  if (!model) return [];
  if (model.pricing?.multipliers?.length) return model.pricing.multipliers;
  return model.provider === "deepseek" ? [DEEPSEEK_PEAK] : [];
}

interface CallContext {
  at?: Date;
  region?: string;
  isHoliday?: (country: string, at: Date) => boolean;
}

const NO_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/**
 * The call time from `opts.at`, or undefined when missing or not a valid time. A date-time string
 * with no offset is read as UTC, not the machine's time zone, so the same string prices the same
 * everywhere.
 */
export function callTime(at: ModeOptions["at"]): Date | undefined {
  if (at === undefined || at === null) return undefined;
  if (typeof at === "string" && !at.trim()) return undefined;
  const d = at instanceof Date ? at : typeof at === "string" && NO_OFFSET.test(at.trim()) ? new Date(`${at.trim().replace(" ", "T")}Z`) : new Date(at as string | number);
  return Number.isFinite(d.getTime()) ? d : undefined;
}

function and(xs: Tri[]): Tri {
  if (xs.some((x) => x === false)) return false;
  return xs.some((x) => x === undefined) ? undefined : true;
}
function or(xs: Tri[]): Tri {
  if (xs.some((x) => x === true)) return true;
  return xs.some((x) => x === undefined) ? undefined : false;
}

/** Each operator in `ops` against `value`. */
function compare(value: string | number, ops: Record<string, unknown>, read: (v: unknown) => string | number | undefined): Tri {
  const out: Tri[] = [];
  for (const [op, raw] of Object.entries(ops)) {
    if (op === "in") {
      if (!Array.isArray(raw)) return undefined;
      out.push(raw.some((x) => read(x) === value));
      continue;
    }
    const x = read(raw);
    if (x === undefined) return undefined;
    if (op === "equals") out.push(value === x);
    else if (op === "lt") out.push(value < x);
    else if (op === "lte") out.push(value <= x);
    else if (op === "gt") out.push(value > x);
    else if (op === "gte") out.push(value >= x);
    else return undefined;
  }
  return and(out);
}

const str = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : undefined);
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** true, false, or undefined when the call doesn't say (no `at` for a time condition, no `region`). */
export function evaluate(when: unknown, ctx: CallContext, depth = 0): Tri {
  if (!isObj(when) || depth > MAX_DEPTH || !Object.keys(when).length) return undefined;
  const out: Tri[] = [];
  for (const [k, v] of Object.entries(when)) {
    if (k === "all" || k === "any") {
      if (!Array.isArray(v) || !v.length) return undefined;
      const xs = v.map((x) => evaluate(x, ctx, depth + 1));
      out.push(k === "all" ? and(xs) : or(xs));
      continue;
    }
    if (k === "not") {
      const x = evaluate(v, ctx, depth + 1);
      out.push(x === undefined ? undefined : !x);
      continue;
    }
    if (!isObj(v)) return undefined;
    const at = ctx.at;
    if (k === "utc_days") out.push(at ? compare(DAYS[at.getUTCDay()] as string, v, str) : undefined);
    else if (k === "utc_hours") out.push(at ? compare(at.getUTCHours() * 60 + at.getUTCMinutes(), v, minutes) : undefined);
    else if (k === "date") out.push(at ? compare(iso(at), v, (x) => (isDate(x) ? x : undefined)) : undefined);
    else if (k === "region") out.push(ctx.region ? compare(ctx.region, v, str) : undefined);
    else if (k === "holiday") {
      if (!at) {
        out.push(undefined);
        continue;
      }
      const codes = v.in !== undefined ? v.in : [v.equals];
      if (!Array.isArray(codes) || Object.keys(v).some((op) => op !== "equals" && op !== "in")) return undefined;
      const check = ctx.isHoliday;
      let hit: Tri = false;
      for (const c of codes) {
        if (typeof c !== "string" || !check) continue;
        try {
          if (check(c.toUpperCase(), at) === true) hit = true;
        } catch {
          // A hook that throws can't say, so the rule doesn't apply.
          hit = undefined;
          break;
        }
        if (hit) break;
      }
      out.push(hit);
    } else return undefined;
  }
  return and(out);
}

/** Per-price factors, 1 where a multiplier leaves the price alone. */
export interface Factors {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  inputAudio: number;
  outputAudio: number;
}

const ONE: Factors = Object.freeze({ input: 1, cacheRead: 1, cacheWrite: 1, output: 1, reasoning: 1, inputAudio: 1, outputAudio: 1 });

function sideIn(s: unknown): { price: number; read: number; write: number } {
  if (okFactor(s)) return { price: s, read: s, write: s };
  const o = isObj(s) ? s : {};
  const c = isObj(o.cache) ? o.cache : {};
  return {
    price: okFactor(o.price) ? o.price : 1,
    read: okFactor(c.read) ? c.read : 1,
    write: okFactor(c.write) ? c.write : 1,
  };
}
function sideOut(s: unknown): { price: number; reasoning: number } {
  if (okFactor(s)) return { price: s, reasoning: s };
  const o = isObj(s) ? s : {};
  const price = okFactor(o.price) ? o.price : 1;
  return { price, reasoning: okFactor(o.reasoning) ? o.reasoning : price };
}

/** One multiplier's factor as per-price factors. */
export function factorsOf(f: PriceFactor): Factors {
  if (okFactor(f)) return { input: f, cacheRead: f, cacheWrite: f, output: f, reasoning: f, inputAudio: f, outputAudio: f };
  const out: Factors = { ...ONE };
  if (!isObj(f)) return out;
  const text = f.text;
  if (text !== undefined) {
    const i = sideIn(okFactor(text) ? text : isObj(text) ? text.input : undefined);
    const o = sideOut(okFactor(text) ? text : isObj(text) ? text.output : undefined);
    Object.assign(out, { input: i.price, cacheRead: i.read, cacheWrite: i.write, output: o.price, reasoning: o.reasoning });
  }
  const audio = f.audio;
  if (audio !== undefined) {
    out.inputAudio = sideIn(okFactor(audio) ? audio : isObj(audio) ? audio.input : undefined).price;
    out.outputAudio = sideOut(okFactor(audio) ? audio : isObj(audio) ? audio.output : undefined).price;
  }
  return out;
}

/**
 * The combined factors of every multiplier that matches the call, or undefined when none does.
 * Matching multipliers multiply together.
 */
export function matchingFactors(
  model: Pick<ModelInfo, "provider" | "pricing"> | undefined,
  opts: ModeOptions | undefined,
): Factors | undefined {
  const rules = multipliersFor(model);
  if (!rules.length || !opts) return undefined;
  const at = callTime(opts.at);
  const region = typeof opts.region === "string" && opts.region.trim() ? opts.region.trim().toLowerCase() : undefined;
  if (!at && !region) return undefined;
  const ctx: CallContext = { at, region, isHoliday: typeof opts.isHoliday === "function" ? opts.isHoliday : undefined };
  let out: Factors | undefined;
  for (const r of rules) {
    if (evaluate(r.when, ctx) !== true) continue;
    const f = factorsOf(r.factor);
    out ??= { ...ONE };
    for (const k of Object.keys(out) as Array<keyof Factors>) out[k] *= f[k];
  }
  return out;
}
