# token-tariff

LLM model prices and context limits, with cost and context helpers. Works as a drop-in for `tokenlens`.

token-tariff by Lu Labs, maintained by [@happyx94](https://github.com/happyx94).

Data comes from [models.dev](https://models.dev) and is checked for updates every day. TypeScript, ESM and CJS, no runtime dependencies, runs in Node and the browser.

## Install

```sh
npm install token-tariff
```

## Usage

```ts
import { getModel, estimateCost } from "token-tariff";

getModel("anthropic/claude-haiku-4.5");
// { id: "anthropic:claude-haiku-4-5", limits: { context, output }, pricing: { input, output, cacheRead, cacheWrite }, ... }

estimateCost({ modelId: "openai:gpt-4o", usage: result.usage });
// { inputUSD, outputUSD, reasoningUSD, cacheReadUSD, cacheWriteUSD, totalUSD }
```

`usage` can be an AI SDK `LanguageModelUsage` object, a raw OpenAI (chat or responses), Anthropic or Gemini usage object, or explicit buckets:

```ts
estimateCost({
  modelId: "anthropic:claude-haiku-4-5",
  usage: { input: 1200, output: 300, cacheReads: 8000, cacheWrites: 0, reasoningTokens: 0 },
});
```

Explicit buckets are added up as given. Provider and AI SDK shapes are unpacked with their own rules, so cached input and reasoning tokens are not billed twice. Raw Amazon Bedrock Converse usage works too.

Cache writes are priced by lifetime when the usage says which one was used:

| Usage field | Price |
| --- | --- |
| Anthropic `cache_creation.ephemeral_1h_input_tokens`, Bedrock `cacheDetails` with `ttl: "1h"` | 2x input |
| OpenAI `cache_write_tokens_details.ttl_12h_tokens` | 2.5x input (input price on models with no write price) |
| other cache writes (Anthropic 5m, OpenAI 30m) | the model's cache write price, or the input price if none is listed |

With explicit buckets, pass `cacheWrites1h` or `cacheWrites12h` as the part of `cacheWrites` that went to the longer cache. To use your own prices, set `cacheWrite1h` / `cacheWrite12h` in a model's `pricing`.

AI SDK usage only gives a total for cache writes. On AI SDK 6 and later, `result.usage.raw` carries the provider's own usage, and the lifetime split is read from there (Anthropic, OpenAI responses, Bedrock). `totalUsage` from a multi-step call drops `raw`, so price each step's `usage` (`result.steps`) if you use 1h or 12h caching.

`breakdownTokens()` returns `cacheWrites1h` / `cacheWrites12h` when there are any, and its output can be passed back in as explicit buckets.

Prices are USD per 1M tokens. Unknown models, or models without prices, return `{}` (so `totalUSD` is `undefined`).

### Model ids

All of these resolve to Claude Haiku 4.5:

```
anthropic:claude-haiku-4-5
anthropic/claude-haiku-4.5           AI Gateway style
claude-haiku-4-5                     bare id, first-party provider wins
claude-haiku-4-5-20251001            dated snapshot
```

Also handled: provider aliases (`gemini`, `vertex`, `bedrock`, `x-ai`, `mistralai`, ...), AI SDK provider strings (`openai.responses:gpt-4o`, `google.vertex.chat:gemini-2.5-flash`), `models/` prefixes, `-latest` suffixes, and OpenRouter / AI Gateway ids like `meta-llama/llama-3.3-70b-instruct`.

If the named provider doesn't list the model, lookup falls back to any provider that does. Check `model.provider` if that matters to you.

### Context helpers

```ts
import { getContext, remainingContext, shouldCompact } from "token-tariff";

getContext({ modelId: "openai:gpt-4o" }); // { maxTotal, maxInput, maxOutput, ... }
remainingContext({ modelId: "openai:gpt-4o", usage, reserveOutput: 4096 });
shouldCompact({ modelId: "openai:gpt-4o", usage, threshold: 0.8 });
```

Also: `fitsContext`, `percentRemaining`, `tokensToCompact`, `contextHealth`, `getContextWindow`, `normalizeUsage`, `breakdownTokens`, `consumedTokens`, `listModels`.

### Your own data

Every helper takes `{ catalog }` (or `{ providers }`, the tokenlens name). Pass a models.dev catalog or one built with `createCatalog`:

```ts
import { fetchModels, estimateCost } from "token-tariff";

const live = await fetchModels(); // https://models.dev/api.json
estimateCost({ modelId: "openai:gpt-4o", usage, catalog: live });
```

To skip the bundled data entirely, import from `token-tariff/core` and use `createTariff(catalog)`.

## Switching from tokenlens

Change the import:

```diff
- import { getUsage } from "tokenlens";
+ import { getUsage } from "token-tariff";
```

That covers the AI Elements `Context` component, which only calls `getUsage({ modelId, usage }).costUSD?.totalUSD`.

| tokenlens | token-tariff |
| --- | --- |
| `getUsage({ modelId, usage, providers })` | same, returns `{ context, costUSD }` |
| `getTokenCosts`, `getContext` | same |
| `estimateCost({ modelId, usage })` | same result fields |
| `getContextWindow`, `remainingContext`, `fitsContext` | same |
| `percentRemaining`, `shouldCompact`, `tokensToCompact`, `contextHealth` | same |
| `normalizeUsage`, `breakdownTokens`, `consumedTokens` | same names, see differences below |
| `fetchModels()` | same, returns the models.dev catalog |
| `getModelMeta`, `resolveModel`, `getModelRaw` | `getModel` |
| `listModels`, `MODEL_IDS`, `models` | `listModels()` |
| `defaultCatalog` | `getDefaultCatalog()` |
| `createRegistry`, `selectStaticModels`, `sourceFromModels`, `tokenlens/providers/*` | not provided, use `createCatalog` or `{ catalog }` |
| `summarizeUsage`, `pickModelFor`, `percentOfContextUsed`, `tokensRemaining`, `costFromUsage` | not provided, use `getUsage`, `remainingContext`, `estimateCost` |

Differences:

- Reasoning tokens are priced at the output rate when a model has no separate reasoning price. tokenlens left them out, so for most models AI Elements showed $0.00 for reasoning.
- Cache reads and writes fall back to the input price when no cache price is listed.
- Long-context price tiers (for example over 200K prompt tokens) are applied.
- AI SDK and raw provider usage objects don't double count cached or reasoning tokens. Explicit `{ input, output, cacheReads, ... }` buckets behave like tokenlens.
- `normalizeUsage().input` includes cached tokens, since they take up context. `breakdownTokens().input` is uncached input only.
- AI SDK v5 usage has no cache breakdown, so cached input is taken out of `inputTokens` (OpenAI style). If the cache count is larger than `inputTokens` (Anthropic on v5), it is treated as separate. v6 and later report the split directly.
- `provider:model` lookups check the named provider first. tokenlens returned the first provider in the catalog that had a model with that id.

## What's covered

Bundled providers: OpenAI, Anthropic, Google (AI Studio and Vertex, incl. Claude on Vertex), Amazon Bedrock, Azure, xAI, Mistral, DeepSeek, Groq, Cerebras, Together AI, Fireworks, DeepInfra, Perplexity, Cohere, Moonshot, Alibaba, Z.ai, MiniMax, Meta, Inception, NVIDIA, Hugging Face, Baseten, Vercel AI Gateway and OpenRouter. Text and embedding models only.

Most data comes from the models.dev v1 API (`api.json`). Text models that models.dev only publishes in its experimental v2 API, such as `openai:chat-latest`, `openai:gpt-5-search-api` and some Alibaba and Z.ai models, are added from v2 with their text token prices. Models that also bill audio, video or images are skipped, and so are allowlist-only models (OpenAI's cyber models), as models.dev's own rules ask. `fetchModels()` returns the v1 catalog, so it doesn't have these.

About 31 KB gzipped for the main entry, most of it data. `token-tariff/core` is about 5 KB.

Not covered:

- Token counting. Use your provider's usage numbers or a tokenizer.
- Batch, flex and priority tiers, regional pricing, per-request or tool fees, image/audio pricing.
- Prices are list prices from models.dev. They can lag a provider's page by a day or more.

## Data updates

A scheduled workflow pulls models.dev daily, validates it (types, ranges, required providers and models, limits on how much can change at once), runs the tests, and when the data changed, publishes a patch release. Large or odd changes stop the run for a manual look. If the v2 API can't be read, or its prices stop matching v1 for models both list, the run keeps the v2 models from the last release and carries on.

## License

Apache-2.0. Model data is from models.dev under the MIT License; see [NOTICE](NOTICE).
