import type { ModelsDevCatalog } from "./types.js";

export const MODELS_DEV_URL = "https://models.dev/api.json";

/**
 * Fetch the live models.dev catalog. Pass the result as `{ catalog }` (or
 * `{ providers }`) to any helper to use it instead of the bundled data.
 */
export async function fetchModels(opts?: {
  url?: string;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}): Promise<ModelsDevCatalog> {
  const f = opts?.fetch ?? globalThis.fetch;
  if (typeof f !== "function") throw new Error("fetchModels: no fetch implementation available");
  const res = await f(opts?.url ?? MODELS_DEV_URL, { signal: opts?.signal });
  if (!res.ok) throw new Error(`fetchModels: HTTP ${res.status}`);
  const json = (await res.json()) as unknown;
  if (!json || typeof json !== "object" || Array.isArray(json))
    throw new Error("fetchModels: unexpected response shape");
  return json as ModelsDevCatalog;
}
