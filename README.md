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

For AI SDK calls that can take more than one step (tools, `stopWhen`, agents), use `estimateStepsCost(result)` below. On AI SDK 5 and 6, `result.usage` is only the last step.

`usage` can be an AI SDK `LanguageModelUsage` object, a raw OpenAI (chat, responses or Realtime), OpenRouter, Anthropic or Gemini usage object, or explicit buckets:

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
| Gemini 4 cache writes (`google`, plus the models Vertex lists a write price for) | 1.25x the tier's input price, unless a write price is listed. Batch calls keep the batch input price. |

With explicit buckets, pass `cacheWrites1h` or `cacheWrites12h` as the part of `cacheWrites` that went to the longer cache. To use your own prices, set `cacheWrite1h` / `cacheWrite12h` in a model's `pricing`.

AI SDK usage only gives a total for cache writes. On AI SDK 6 and later, `result.usage.raw` carries the provider's own usage, and the lifetime split is read from there (Anthropic, OpenAI responses, Bedrock). Summed usage from a multi-step call drops `raw`, so use `estimateStepsCost` if you use 1h or 12h caching.

`breakdownTokens()` returns `cacheWrites1h` / `cacheWrites12h` when there are any, and its output can be passed back in as explicit buckets.

### Audio tokens

Audio input and output are priced at the model's audio rates when models.dev lists them (`pricing.inputAudio`, `pricing.outputAudio`), and at the text rates otherwise. Audio often costs more than text: on Gemini 2.5 Flash-Lite audio input is 3x the text price, and on gpt-realtime-2 on AI Gateway it is 8x.

The audio count is read from:

| Usage | Audio fields |
| --- | --- |
| Gemini (also the Live API) | `promptTokensDetails`, `toolUsePromptTokensDetails`, `candidatesTokensDetails` / `responseTokensDetails` with `modality: "AUDIO"`, minus cached audio in `cacheTokensDetails` |
| OpenAI chat, OpenRouter | `prompt_tokens_details.audio_tokens`, `completion_tokens_details.audio_tokens` |
| OpenAI Realtime `response.done`, token-billed transcription | `input_token_details.audio_tokens` minus `cached_tokens_details.audio_tokens`, `output_token_details.audio_tokens` |
| AI SDK 6 and later | the above, from `usage.raw` |
| AI SDK 5 with Google | `providerMetadata.google.usageMetadata` |

`inputUSD` and `outputUSD` include the audio, and `inputAudioUSD` / `outputAudioUSD` say how much of them it was. `breakdownTokens()` returns `inputAudio` / `outputAudio` as the audio part of `input` / `output`, and explicit buckets take the same two fields. Cached audio is priced like other cache reads. OpenAI chat usage doesn't say whether cached tokens were audio, so the audio is taken as uncached (capped at the uncached input), which can overstate the cost when audio was cached.

Prices are USD per 1M tokens. Unknown models, or models without prices, return `{}` (so `totalUSD` is `undefined`), plus `reported` if the gateway sent a cost.

### Service tiers and fast modes

Some models cost more or less depending on how the call was served: OpenAI priority and flex, Anthropic's fast mode, Fireworks priority. models.dev lists these as modes, and they're in the data as `getModel(id).modes`:

```ts
getModel("openai:gpt-5.5")?.modes;
// { fast: { serviceTier: "priority", pricing: { input: 12.5, output: 75, ... } },
//   flex: { serviceTier: "flex", pricing: { input: 2.5, output: 15, ... } } }
```

Pass the `service_tier` the provider sent back, or a mode name:

```ts
estimateCost({ modelId: "openai:gpt-5.5", usage: res.usage, serviceTier: res.service_tier }); // "priority" -> fast
estimateCost({ modelId: "anthropic:claude-opus-5-5", usage: msg.usage, mode: "fast" });
```

- `mode` wins over `serviceTier`. A `serviceTier` is matched against each mode's `serviceTier`, then its name, so "flex" and "fast" work too.
- "default", "auto", or a tier the model has no mode for, prices at the list price.
- The result has `mode` set to the mode it was priced in.
- Some modes are listed with no price (OpenAI's pro reasoning mode, Bedrock ultrafast). For those you get `{ mode }` with no `totalUSD`, not a list price that would be wrong.
- models.dev lists one price per mode. Past a long-context threshold, the mode price goes up by the same factor as the model's own tier price (gpt-5.5 flex above 272K: 2.5 x 2 = 5 per 1M input). That's an estimate, since providers don't always publish long-context mode prices.
- Anthropic turns fast mode on with `speed: "fast"`, not a service tier, so pass `mode: "fast"` for those calls.
- AI SDK calls need nothing extra when the provider metadata has `serviceTier` (`providerMetadata.openai.serviceTier` on the OpenAI responses API). `estimateStepsCost` reads it per step.

The object forms of `estimateCost`, `getUsage` and `getTokenCosts`, plus `estimateStepsCost` and `createStepCostTracker`, take `mode`, `serviceTier` and `batch`. The positional `estimateCost(modelId, usage)` form doesn't.

### Batch API calls

OpenAI's Batch API, Anthropic's Message Batches, Gemini's Batch Mode, Mistral's, Groq's and Scaleway's Batch APIs and Gemini batch inference on Vertex bill half the list price, as do Azure OpenAI's Global and Data Zone Batch and Alibaba Cloud Model Studio's batch inference for some models. xAI's Batch API takes 20% off some Grok models, and Moonshot's 40% off Kimi K3, K3.1 Pro and the deprecated K2.7 Code and K2.6. Pass `batch: true` for those calls:

```ts
estimateCost({ modelId: "anthropic:claude-sonnet-5-5", usage: msg.usage, batch: true });
estimateStepsCost(steps, { batch: true });
```

- OpenAI, Anthropic and Google bill every token in a batch at half the standard price: input, output (thinking included), audio, cache reads and writes, and long-context prices.
- Mistral gives batch requests 50% off on every model, so token-tariff halves every Mistral price, cache reads included.
- Groq bills every batch token at half the standard price, and its cache discount doesn't stack with batch: a cached token in a batch costs half the input price, not half the cache price.
- xAI takes 20% off every token type (cached and reasoning included) on `grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3` and the `grok-4.20-0309` models, long-context rates too. Other xAI models have no batch discount, so they give `{ batch: true }` with no total. The list is `XAI_BATCH_MODELS`.
- One exception: on Gemini 2.x, `gemini-3-flash-preview` and `gemini-3.1-pro-preview` (and `gemini-pro-latest`), cache reads in a batch cost the standard cache price, since Google doesn't stack the two discounts there. Gemini 3.1 Flash-Lite, 3.5 Flash-Lite, 3.6/3.8 Flash and Gemini 4 halve cache reads too.
- Gemini text models on Vertex (`google-vertex`) follow the same rules as Gemini's own API, with two gaps where Vertex's docs don't give a price: a batch call with cache writes (Vertex lists no batch cache write price), and cache reads on `gemini-3-flash-preview`, `gemini-3.1-pro-preview`, `gemini-3.1-pro-preview-customtools` and `gemini-pro-latest`. Those give `{ batch: true }` with no total. Image, embedding and non-Claude partner models on Vertex aren't batch priced here.
- Claude on Bedrock (`amazon-bedrock`): the AWS price list has batch prices at half the on-demand price for Claude Haiku 4.5, Sonnet 4.5, 4.6 and 5.6, and Opus 4.5, 4.6, 5 and 5.6, global and regional ids alike. It lists no batch cache prices, so a batch call with cache reads or writes gives `{ batch: true }` with no total, and so do other Claude models on Bedrock. The list is `BEDROCK_CLAUDE_BATCH_MODELS`.
- Claude on Vertex (`google-vertex`, `google-vertex-anthropic`): Google's partner model pricing page halves every price in a batch, cache writes and hits included, for the models in `VERTEX_CLAUDE_BATCH_MODELS`. Claude Opus 5.5 gives no total, since Google lists its batch price at $2.50 / $12.50 while Anthropic's rate card says $2 / $10. Claude Sonnet 5 has no batch cache price, and Claude Haiku 5.5 none above 100K input tokens; those calls give no total too. On `google-vertex`, pass `region` for the 10% regional premium.
- Azure OpenAI (`azure`): Global Batch and Data Zone Batch cost 50% less than Global Standard, and the Azure retail price list has batch meters at half price for the models in `AZURE_OPENAI_BATCH_MODELS` (GPT-5: $0.625 input, $0.0625 cached, $5 output). GPT-4.1, GPT-4o and older models have no batch cache meter, and GPT-5.4 lists $0.13 for cached batch input (not half of $0.25) and no long-context batch meter, so those calls give no total. Pass `region` for the Data Zone price, as for standard calls; `apac` is priced for GPT-5.1, the one batch model with an APAC Data Zone batch meter (1.2x global: $0.75 input, $0.075 cached, $6 output), and gives no total for the others. Other Azure models, such as GPT-5.6, have no batch price.
- Alibaba Cloud Model Studio (`alibaba` for Singapore, `alibaba-cn` for Beijing): batch input and output cost 50% of the real-time price for the models in `ALIBABA_BATCH_MODELS`, which differ by region. Batch doesn't support context cache, so a batch call with cache tokens gives no total.
- Moonshot (`moonshotai`, `moonshotai-cn`): batch inference costs 60% of the standard price, cache hits and writes included, on `kimi-k3` and `kimi-k3.1-pro`, and on the deprecated `kimi-k2.7-code` and `kimi-k2.6`, whose batch cache hits follow the listed prices ($0.114 and $0.10) and whose cache writes give no total (`MOONSHOT_BATCH_MODELS`).
- Scaleway (`scaleway`): Batches API requests are billed 50% off its standard model prices.
- Other providers (OpenRouter and other hosts, and non-Claude models on Bedrock) run their own batch products with their own prices. For those you get `{ batch: true }` with no `totalUSD`, not a guess.
- The provider a call ran on comes from the AI Gateway route in `providerMetadata` when there is one, else `provider` (or the step's own provider), else the id's prefix (`bedrock/claude-sonnet-4-6`, `vertex/gemini-2.5-pro`), so those get no total even when the model is only found under the first-party entry. So does an Azure deployment name looked up as `gpt-4o`, and a `provider` name token-tariff doesn't know. Gateway ids like `openai/gpt-4o` are priced as the first party.
- Batch calls run at the standard tier, so a batch call that also asks for a mode or a non-standard service tier (`mode: "fast"`, `serviceTier: "flex"`) gives no total either. A service tier in `providerMetadata` isn't read when `batch` is set.
- The result has `batch: true`. The factors are in `BATCH_FACTORS`, `XAI_BATCH_MODELS`, `BEDROCK_CLAUDE_BATCH_MODELS`, `VERTEX_CLAUDE_BATCH_MODELS`, `AZURE_OPENAI_BATCH_MODELS`, `ALIBABA_BATCH_MODELS` and `MOONSHOT_BATCH_MODELS` from `token-tariff/core`.

### Peak hours and regions

Some prices depend on when or where a call ran. DeepSeek charges twice its off-peak price on weekdays from 01:00 to 04:00 and from 06:00 to 10:00 UTC, except on Chinese public holidays. Anthropic charges 1.1x for US-only inference, and some providers (OpenAI, Azure, Vertex, Mistral) charge more on regional endpoints than on their global one. Pass `at` (when the call was made) and `region` to price those:

```ts
estimateCost({ modelId: "deepseek:deepseek-flash", usage, at: new Date() });
// { ..., totalUSD, multiplier: 2 } at peak hours
estimateCost({ modelId: "anthropic:claude-sonnet-5-5", usage, region: "us" });
estimateStepsCost(steps, { at: result.response.timestamp });
```

- Without `at` or `region`, nothing changes: you get the list price, which for DeepSeek is the off-peak rate.
- `at` takes a `Date`, epoch milliseconds or an ISO 8601 string. A string with no offset (`"2027-01-04T02:00:00"`) is read as UTC. `region` uses models.dev's names: `global`, `us`, `eu`, `apac`.
- token-tariff has no holiday calendar, so a DeepSeek call at a weekday peak hour on a Chinese public holiday is priced at the peak rate. Pass `isHoliday: (country, at) => boolean` to say which days are holidays. `country` is `"CN"` for DeepSeek, and `at` is the exact call time, so check the date in China's time zone (Asia/Shanghai).
- The multipliers come from models.dev's v2 API, which the daily refresh reads, and sit in `pricing.multipliers` on each model. They stack on mode and batch prices. A result that one changed has `multiplier` (total divided by the total without it). models.dev's batch and service tier multipliers aren't used, since `batch` and the model's modes already price those.
- DeepSeek models get the peak rule even with a catalog that has no multipliers, such as one from `fetchModels()`. It's exported as `DEEPSEEK_PEAK` from `token-tariff/core`.

### Gateway costs (OpenRouter, AI Gateway)

OpenRouter and Vercel AI Gateway send back what they charged. Pass the call's `providerMetadata` and that figure comes back in `reported`, next to token-tariff's own numbers. It is never mixed into `totalUSD`:

```ts
const result = await generateText({ model: "anthropic/claude-haiku-4.5", prompt });

estimateCost({
  modelId: "anthropic/claude-haiku-4.5",
  usage: result.usage,
  providerMetadata: result.providerMetadata,
});
// {
//   inputUSD, outputUSD, ..., totalUSD,               list prices
//   reported: { source: "gateway", totalUSD: 0.000087, marketUSD: 0.000087,
//               provider: "anthropic", providerModelId: "claude-haiku-4-5-20251001", generationId: "gen_..." },
// }
```

| Source | `reported` fields |
| --- | --- |
| AI Gateway `providerMetadata.gateway` | `totalUSD` (`cost`), `marketUSD` (`marketCost`), `provider`, `providerModelId`, `byok`, `generationId` |
| OpenRouter `providerMetadata.openrouter` (`@openrouter/ai-sdk-provider`) | `totalUSD` (`usage.cost`), `upstreamUSD` (BYOK provider cost), `byok`, `provider` |
| raw usage with `cost` (OpenRouter chat or responses, also inside AI SDK `usage.raw`), or `market_cost` (AI Gateway's OpenAI-compatible API) | `totalUSD`, `upstreamUSD`, `marketUSD`, `byok` |

When AI Gateway routing says another provider served the call (say `bedrock` for an Anthropic model), the computed cost uses that provider's price if the catalog has the exact model, and `pricedAs` names it. Otherwise the model id is priced as given. `reportedCost(usage, providerMetadata)` returns just the reported part.

OpenRouter chat usage is read as OpenAI-style usage: `cached_tokens` and `cache_write_tokens` are taken out of `prompt_tokens`, and `cache_write_tokens_details.ttl_12h_tokens` is priced as a 12h write. `providerMetadata.openrouter.usage` works as `usage` too. As with the cache split, `providerMetadata` belongs to one step, so use `estimateStepsCost` for multi-step calls.

### Multi-step calls (AI SDK)

A tool loop or agent run makes several model calls, and each step can use a different model, cache and provider. `estimateStepsCost` prices every step on its own and adds them up:

```ts
import { estimateStepsCost } from "token-tariff";

const result = await generateText({ model, tools, stopWhen: stepCountIs(5), prompt });
const cost = estimateStepsCost(result);
// {
//   totalUSD, inputUSD, outputUSD, reasoningUSD, cacheReadUSD, cacheWriteUSD,
//   steps: [{ step: 0, model: "anthropic:claude-haiku-4-5", totalUSD, ... }, ...],
//   unpriced: [],                                     steps with no known model or price
//   reported: { totalUSD, marketUSD },                gateway figures, summed over steps
// }
```

It takes a `generateText` result, `await`ed `streamText` steps (`{ steps: await result.steps }`), the `onFinish` event, a `steps` array or one step. It works the same on AI SDK 4 through 7:

- The result's `usage` and `totalUsage` are not read. AI SDK 4 and 7 put the sum of all steps in `usage`, 5 and 6 put the last step there and the sum in `totalUsage`. Summing per step sidesteps that, and keeps what summed usage loses: each step's model, provider metadata, `raw` cache split and long-context tier.
- Each step's model comes from the step: on AI SDK 6 and later, `response.modelId` and then `model.modelId`, both looked up in the step's own provider. On 4 and 5 steps don't name a provider, so pass `{ modelId }` (say `groq:openai/gpt-oss-120b`): its provider is used to look up `response.modelId`, and it is the fallback for steps that don't name a model the catalog knows.
- AI SDK 4 and 5 keep some token counts in `providerMetadata`, and they are read from there:
  - AI SDK 4: Anthropic and Bedrock cache reads and writes, OpenAI cached and reasoning tokens. Google puts no token counts in its metadata on 4, so Gemini thinking and cached tokens can't be priced there.
  - AI SDK 5: Anthropic and Bedrock cache writes, the Anthropic 1h split, and Google's own `usageMetadata` (Gemini thinking tokens are not part of `outputTokens` there).
  - Through AI Gateway on 5: Anthropic's raw usage and Google's `usageMetadata`. Bedrock usage is left as the gateway reported it.
  - A Bedrock `streamText` step on 5 with no cache writes has no Bedrock metadata, but Bedrock's `inputTokens` still leaves out the cache reads. When the step's model is a Bedrock model (say `us.anthropic.claude-haiku-4-5-20251001-v1:0`, which AI SDK 5 puts in `response.modelId`), the reads are kept separate. If you price it with a non-Bedrock id, pass `{ provider: "amazon-bedrock" }`. The other way round, if a Bedrock model id reached you through something that counts like OpenAI (`inputTokens` including the cache reads, say an OpenAI-compatible proxy), pass that provider, e.g. `{ provider: "openai" }`.

  `estimateCost` does the same when you pass `providerMetadata`, which must come from the same step as `usage`. `estimateCost`, `getUsage`, `getTokenCosts`, `estimateStepsCost` and `createStepCostTracker` take a `provider` option for the provider that served the call (`"amazon-bedrock"`, `"bedrock"`, ...): the model is looked up there first, and the usage is read with its rules. AI SDK 6 and later steps name their own provider, which wins. A result's `providerMetadata` is the last step's, so for a whole result use `estimateStepsCost`.
- Totals are only set when every step was priced. Otherwise `unpriced` lists the steps that weren't, and each priced step still has its own cost. A step with no usage, or NaN counts (AI SDK 4 streams can report those), is unpriced rather than free.

For a running total, pass a tracker to `onStepFinish` (or `onStepEnd` on AI SDK 7):

```ts
import { createStepCostTracker } from "token-tariff";

const tracker = createStepCostTracker();
await generateText({ model, tools, prompt, onStepFinish: tracker.onStepFinish });
tracker.total().totalUSD;
```

Use one tracker per call, or `tracker.reset()` between calls. To get each step's cost back in your own callback, call `tracker.add(step)`.

### Model ids

All of these resolve to Claude Haiku 4.5:

```
anthropic:claude-haiku-4-5
anthropic/claude-haiku-4.5           AI Gateway style
claude-haiku-4-5                     bare id, first-party provider wins
claude-haiku-4-5-20251001            dated snapshot
```

Also handled: provider aliases (`gemini`, `vertex`, `bedrock`, `x-ai`, `mistralai`, ...), AI SDK provider strings (`openai.responses:gpt-4o`, `google.vertex.chat:gemini-2.5-flash`), `models/` prefixes, `-latest` suffixes, and OpenRouter / AI Gateway ids like `meta-llama/llama-3.3-70b-instruct`.

OpenRouter routing suffixes (`:nitro`, `:floor`, `:exacto`, `:online`) are dropped when the full id isn't listed. `:nitro`, `:floor` and `:exacto` only change which provider serves the model, and `:online` adds web search, billed on top. Tokens are priced at the plain model's rate (`:nitro` and `:floor` can also land on priority or flex endpoints), and `reported` shows the full charge. `:free` and `:batch` are separate entries with their own prices and are never dropped.

If the named provider doesn't list the model, lookup falls back to any provider that does. Check `model.provider` if that matters to you.

### Context helpers

```ts
import { getContext, remainingContext, shouldCompact } from "token-tariff";

getContext({ modelId: "openai:gpt-4o" }); // { maxTotal, maxInput, maxOutput, ... }
remainingContext({ modelId: "openai:gpt-4o", usage, reserveOutput: 4096 });
shouldCompact({ modelId: "openai:gpt-4o", usage, threshold: 0.8 });
```

Also: `fitsContext`, `percentRemaining`, `tokensToCompact`, `contextHealth`, `getContextWindow`, `normalizeUsage`, `breakdownTokens`, `consumedTokens`, `listModels`, `reportedCost`, `lookupInProvider`, `usageWithMetadata`.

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
- AI SDK v5 usage has no cache breakdown, so cached input is taken out of `inputTokens` (OpenAI style). With Anthropic `providerMetadata` passed in, or if the cache count is larger than `inputTokens`, it is treated as separate, as Anthropic reports it. v6 and later report the split directly.
- `provider:model` lookups check the named provider first. tokenlens returned the first provider in the catalog that had a model with that id.

## What's covered

Bundled providers: OpenAI, Anthropic, Google (AI Studio and Vertex, incl. Claude on Vertex), Amazon Bedrock, Azure, xAI, Mistral, DeepSeek, Groq, Cerebras, Together AI, Fireworks, DeepInfra, Perplexity, Cohere, Moonshot, Alibaba, Z.ai, MiniMax, Meta, Inception, NVIDIA, Hugging Face, Baseten, Vercel AI Gateway and OpenRouter. Covers models that output text (including audio models such as Gemini Live and gpt-realtime-2) and embedding models.

Most data comes from the models.dev v1 API (`api.json`). Text models that models.dev only publishes in its experimental v2 API, such as `openai:chat-latest`, `openai:gpt-5-search-api` and some Alibaba and Z.ai models, are added from v2 with their text token prices. From v2, models that also bill audio, video or images are skipped, and so are allowlist-only models (OpenAI's cyber models), as models.dev's own rules ask. `fetchModels()` returns the v1 catalog, so it doesn't have these.

About 40 KB gzipped for the main entry, most of it data. `token-tariff/core` is about 11 KB.

Not covered:

- Token counting. Use your provider's usage numbers or a tokenizer.
- Batch pricing on providers other than OpenAI, Anthropic, Google, Mistral, Groq and xAI (Gemini and Claude on Vertex and Claude on Bedrock aside), service tiers models.dev doesn't list for a model, regional pricing models.dev doesn't list, per-request or tool fees, image pricing, and audio billed by the minute or character (Whisper, text to speech).
- Prices are list prices from models.dev. They can lag a provider's page by a day or more.

## Data updates

A scheduled workflow pulls models.dev daily, validates it (types, ranges, required providers and models, limits on how much can change at once), runs the tests, and when the data changed, publishes a patch release. Large or odd changes stop the run for a manual look. If the v2 API can't be read, or its prices stop matching v1 for models both list, the run keeps the v2 models and price multipliers from the last release and carries on.

## License

Apache-2.0. Model data is from models.dev under the MIT License; see [NOTICE](NOTICE).
