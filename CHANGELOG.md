# Changelog

Data-only releases (patch versions published by the daily refresh) are not listed here.

## Unreleased

- Gemini 4 cache writes cost 1.25x the input price. From 2027-01-12 Google bills cache writes on all Gemini 4 models on the Gemini API at 1.25x the service tier's base input rate (pricing and context caching pages, read 2026-12-31). Until then they cost the input price. This applies to Gemini 4 models on `google`, in every service tier, and to Neon, Hydrogen, Helium and Titanium on `google-vertex`, where Vertex lists the same write price from the same date. Carbon and Argon on Vertex list no write price and keep the input price. Batch calls are left out, since Google's batch jobs keep free implicit caching with no write charge for now. A write price listed in the data still wins.

## 0.14.2

- Azure: batch calls on GPT-5.1 with `region: "apac"` now get a total, which was `{ batch: true }` with no total before. The Azure retail price list (read 2027-01-02) has APAC Data Zone batch meters for GPT-5.1 in every APAC region (Japan East, Australia East, Southeast Asia, Korea Central and others) at $0.75 input, $0.075 cached and $6 output per 1M tokens, 1.2x the global batch meters and half the APAC Data Zone standard ones. GPT-5.2, GPT-5.4 nano and GPT-5.5 have APAC Data Zone standard meters but no batch ones, so an APAC batch call on them still gives no total. Global Batch meters in APAC regions match the US ones, so `region: "global"` is unchanged.

## 0.14.1

- Moonshot: batch pricing for the Kimi K2 models `kimi-k2.7-code` and `kimi-k2.6`, which gave `{ batch: true }` with no total before. Moonshot's BatchJob pricing page (platform.kimi.ai/docs/pricing/batch, read 2027-01-02) lists both at 60% of the standard price: $0.57 input and $2.40 output, with cache hits at $0.114 (K2.7 Code) and $0.10 (K2.6, not the $0.096 that 60% of $0.16 would give). token-tariff follows the listed cache prices on `moonshotai`. The page lists no batch cache write price for them, so a batch call with cache writes gives no total. The main pricing page still names only Kimi K3 and K3.1 Pro for batch, and the model list marks the K2 models deprecated, with retirement expected in late December 2026 (they stay available to accounts made before November 1). The batch page is the more specific source, so it's the one used here.

## 0.14.0

- Batch pricing for Azure OpenAI, Alibaba Cloud Model Studio, Moonshot and Scaleway, which gave `{ batch: true }` with no total before.
- Azure: Microsoft's deployment types page puts Global Batch and Data Zone Batch at 50% less than Global Standard. The Azure retail price list (read 2027-01-02) has batch meters at half price for GPT-3.5 Turbo 0125, GPT-4 Turbo, GPT-4o, GPT-4o mini, GPT-4.1 (and mini, nano), GPT-5 (and mini, nano), GPT-5.1, GPT-5.2, GPT-5.4 (and mini, nano, pro) and GPT-5.5, long context included (GPT-5: $0.625 input, $0.0625 cached, $5 output; GPT-5.5 above 272K: $5 / $0.50 / $22.50). Those are halved in a batch. GPT-4.1, GPT-4o and older list no batch cache meter, and GPT-5.4 lists $0.13 cached (not half of $0.25) and no long-context batch meter, so those calls give no total. Data Zone batch meters are 1.1x the global ones, which `region` already applies; an Azure batch call with the APAC rate gives no total, since no APAC batch meter was checked. Other Azure models have no batch meter and still give no total. The list is exported as `AZURE_OPENAI_BATCH_MODELS`.
- Alibaba: the batch inference page (read 2027-01-02) prices batch input and output at 50% of real time and says batch doesn't support context cache. The supported models differ by region: five in Singapore (`alibaba`: qwen3.8-max, qwen-max, qwen3.7-plus, qwen-plus, qwen-flash) and 24 in Beijing (`alibaba-cn`). A batch call with cache tokens gives no total. The lists are exported as `ALIBABA_BATCH_MODELS`.
- Moonshot: the batch pricing page (updated 2026-11-12) bills batch inference at 60% of the standard price, and the platform changelog lists kimi-k3 and kimi-k3.1-pro. Every token type is priced at 60% for those (Kimi K3: $1.80 input, $0.18 cache hit, $9 output), on `moonshotai` and `moonshotai-cn`. Exported as `MOONSHOT_BATCH_MODELS`.
- Scaleway: its organization quotas page says Batches API requests are billed 50% off standard model prices. `BATCH_FACTORS` gains `scaleway`.
- Gateways (OpenRouter, Vercel AI Gateway, opencode) still give no total for batch calls, since token-tariff has no per-model batch price list for them yet.

## 0.13.1

- Batch pricing for Claude on Bedrock and Vertex, which gave `{ batch: true }` with no total before. The AWS price list for Bedrock (published 2026-12-22) has batch prices for Claude Haiku 4.5, Sonnet 4.5, 4.6 and 5.6, and Opus 4.5, 4.6, 5 and 5.6 at half the on-demand price, global and regional alike (Sonnet 4.6: $1.50 / $7.50 global, $1.65 / $8.25 regional), and no batch cache prices. Those models are halved in a batch; a call with cache tokens, or any other Claude model on Bedrock, still gives no total. Google's partner model pricing page (read 2027-01-02) lists Claude batch prices on Vertex at half the standard price, cache writes and hits included (Sonnet 4.6: $1.50 / $7.50, cache hit $0.15), so those are halved too. Opus 5.5 is left out: Google lists $2.50 / $12.50 for its batch input and output, Anthropic's rate card $2 / $10. Sonnet 5 with cache tokens and Haiku 5.5 above 100K input tokens give no total, since Google lists no batch price for them. Region multipliers stack on top as before. The lists are exported as `BEDROCK_CLAUDE_BATCH_MODELS` and `VERTEX_CLAUDE_BATCH_MODELS`.

## 0.13.0

- Peak-hour and regional prices. DeepSeek's Models & Pricing page (read 2027-01-02) lists off-peak rates at half the peak rates, with peak from 01:00 to 04:00 and 06:00 to 10:00 UTC, Monday through Friday, excluding Chinese public holidays. The bundled prices are the off-peak ones, so weekday peak calls came out at half their cost. Pass `at` with the call time and DeepSeek calls in those hours are priced at the peak rate (for `deepseek-flash`: $0.30 input, $0.006 cache hit, $1.20 output per 1M tokens). Pass `isHoliday` to mark Chinese public holidays off-peak; without it they count as normal days.
- The rules come from models.dev's v2 API, which lists price multipliers that its v1 API drops. The daily refresh now keeps the ones that depend only on the time or region of a call and stores them as `pricing.multipliers`. Pass `region` (`"us"`, `"eu"`, `"global"`, ...) for regional prices, such as Anthropic's 1.1x for US-only inference and the surcharge some providers charge outside their global endpoint. The batch and service tier multipliers aren't used, since `batch` and the model's modes price those already.
- `at` takes a `Date`, epoch milliseconds or an ISO 8601 string; a string with no offset is read as UTC. Without `at` or `region`, costs are the same as before. A cost that a multiplier changed has `multiplier` set (2 for a DeepSeek peak call).
- DeepSeek models get the peak rule even in a catalog without multipliers, such as one from `fetchModels()`. It's exported as `DEEPSEEK_PEAK`.

## 0.12.2

- Fix: cache writes in Alibaba's OpenAI-compatible chat completions usage were billed at the input price. Qwen models before Qwen4 report them only as `prompt_tokens_details.cache_creation_input_tokens`, which token-tariff didn't read there. Alibaba bills explicit cache writes at 125% of the input price, so those calls came out low. Qwen4 also sends `cache_write_tokens` and is read as before. (#9, thanks @am2rican5)

## 0.12.0

- Batch pricing for Groq and xAI. Groq's batch docs (read 2027-01-01) give batch jobs a 50% discount and say it doesn't stack with prompt caching: every batch token is billed at half the standard rate regardless of cache status. So Groq batch calls are halved, and cache reads in a batch cost half the input price. xAI's pricing page (updated 2026-12-17) takes 20% off every token type on `grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-4.20-multi-agent-0309`, `grok-4.20-0309-reasoning` and `grok-4.20-0309-non-reasoning`, and says other models have no batch discount. Those models now get 80% of the list price in a batch, long-context rates included; other xAI models still give `{ batch: true }` and no total. `BATCH_FACTORS` gains `groq`, and the xAI list is exported as `XAI_BATCH_MODELS`.

## 0.11.8

- Fix: Mistral audio input was still undercounted when the usage came from the AI SDK. `@ai-sdk/mistral` sets `inputTokens` to Mistral's `prompt_tokens`, which does not count audio, and passes Mistral's own usage through as `usage.raw`. token-tariff took the audio split from `raw` but capped it at the SDK input, so the 0.11.7 example (50 prompt tokens, 20 cached, 800 audio) still came out as 30 audio tokens through the SDK. When `raw` holds more input than the SDK total and the difference is audio, that audio is now added to the input. Other AI SDK providers are read as before.

## 0.11.7

- Fix: audio input in raw Mistral chat completions usage was undercounted. Mistral's API reference says `prompt_tokens` does not count audio and `prompt_tokens_details.audio_tokens` does, but token-tariff read audio as part of `prompt_tokens` as it does for OpenAI, so the audio was capped at the text input. A Voxtral call with 50 prompt tokens (20 of them cached) and 800 audio tokens came out as 30 audio tokens instead of 800. Audio is now added on top when the usage has Mistral's `prompt_audio_seconds` field or `total_tokens` is the sum of prompt, completion and audio. OpenAI audio usage is read as before.

## 0.11.6

- Fix: raw xAI chat completions usage lost output tokens. xAI counts reasoning apart from `completion_tokens` and adds both into `total_tokens`, but token-tariff took the reasoning out of `completion_tokens` as it does for OpenAI. The example in xAI's API reference (9 completion, 94 reasoning) came out as 94 output tokens instead of 103. Reasoning is now added when `total_tokens` is the sum of prompt, completion and reasoning. Usage from the AI SDK and xAI's Responses API is read as before. (#4, thanks @am2rican5)
- Fix: cached tokens in Alibaba DashScope usage were billed at the full input price. DashScope puts its cache reads and writes in `prompt_tokens_details` (`cached_tokens`, `cache_creation_input_tokens`), next to an `input_tokens` that includes both, and token-tariff didn't read them there. The example in Alibaba's context cache docs (1,062 input, 1,024 of them cached) came out as 1,062 uncached input tokens instead of 38. Usage from Alibaba's OpenAI- and Anthropic-compatible APIs is read as before. (#5, thanks @am2rican5)

## 0.11.4

- Batch pricing for Mistral and for Gemini on Vertex. Mistral's batch docs and FAQ (read 2026-12-31) say batch requests get 50% off on every model, so Mistral batch calls are now halved, cache reads included. Google's Vertex batch docs and pricing page (read 2026-12-31) give Gemini batch inference a 50% discount, with cache and batch discounts stacking on Gemini 3 and later and not on Gemini 2.5. Gemini text models on `google-vertex` now get the same batch prices as Gemini's own API. Two cases Vertex's docs don't price still give `{ batch: true }` and no total: a batch call with cache writes (Vertex lists no batch cache write price), and cache reads on `gemini-3-flash-preview`, `gemini-3.1-pro-preview` (and `-customtools`) and `gemini-pro-latest`. Image, embedding and partner models on Vertex aren't batch priced here. Claude on Vertex and Bedrock still give no total too: Vertex's Claude batch prices aren't a flat half on every model, and Bedrock's batch support varies by model. `BATCH_FACTORS` gains `mistral`.

## 0.11.3

- Fix: batch cache reads on some Gemini models were halved, but Google bills them at the standard cache price there. Google's pricing page lists the batch cache price as the same as standard for `gemini-3.1-pro-preview` (and `-customtools`), `gemini-3-flash-preview` and `gemini-2.5-flash-lite`, and Google's batch docs say the two discounts don't stack on Gemini 2.x. `gemini-pro-latest` follows 3.1 Pro Preview. Those now keep the full cache price in a batch; input, output and audio are still halved. A model with no cache price listed still gets half the input price for cache reads. Calls without `batch` are priced as before.

## 0.11.1

- Fix: a batch call that ran on another provider but was found under the first-party entry got half price. `bedrock/claude-sonnet-4-6`, `vertex/gemini-2.5-pro`, an Azure deployment name with `provider: "azure"` or an `azure.chat` step, and the same ids as a step's model or the steps' `modelId` now give `{ batch: true }` and no total, since Bedrock, Vertex and Azure set their own batch prices. A `provider` name token-tariff doesn't know and a bare Vertex snapshot id (`claude-sonnet-4-6@20260101`) count as another provider too. With AI Gateway, the route in `providerMetadata` decides. Calls without `batch` are priced as before.

## 0.11.0

- Batch API pricing. New `batch: true` option on `estimateCost`, `getUsage` and `getTokenCosts` (object form), `estimateStepsCost` and `createStepCostTracker`. OpenAI Batch, Anthropic Message Batches and Gemini Batch Mode bill every token at half the standard price, cache reads and writes included. Batch jobs were priced at the full list price before, so they came out at 2x.
- Providers with no batch price, and a batch call that also asks for a mode or a non-standard service tier, give `{ batch: true }` and no total. The result has `batch: true` when it was priced as a batch call.
- `BATCH_FACTORS` in `token-tariff/core`, and `costFor(model, usage, { batch: true })`.

## 0.10.0

- Service tier and fast mode pricing. models.dev's per-model modes (`experimental.modes`) are now in the bundled data and in `fromModelsDev` catalogs as `ModelInfo.modes`, each with its `serviceTier` and prices. That covers OpenAI priority (`fast`) and `flex`, Anthropic and Vertex Claude `fast`, Azure, Fireworks and AI Gateway priority, 93 bundled models in all. Calls in these modes were priced at the list price before, so gpt-5.5 on priority came out at 40% of what it costs and flex at 2x.
- New `mode` and `serviceTier` options on `estimateCost`, `getUsage` and `getTokenCosts` (object form), `estimateStepsCost` and `createStepCostTracker`. `serviceTier` takes what the provider sent back ("priority", "flex", "default"). The result says which mode it used in `mode`.
- With no option, the AI SDK's `providerMetadata.openai.serviceTier` is used when it's there, also per step. An AI SDK call that OpenAI served on priority now gets the priority price with no code change.
- A mode listed with no price (OpenAI pro, Bedrock ultrafast) gives `{ mode }` and no total instead of a wrong list price. Past a long-context threshold a mode price goes up by the same factor as the model's own tier.
- `costFor(model, usage, { mode, serviceTier })` and `resolveMode` in `token-tariff/core`.
- The data refresh validates mode prices, skips a bad mode without dropping the model, and stops for a manual look if most modes vanish at once.

## 0.9.0

- Audio pricing. models.dev's `input_audio` and `output_audio` prices are now in the bundled data and in `fromModelsDev` catalogs as `pricing.inputAudio` / `pricing.outputAudio` (tiers too). Audio tokens were priced as text before, which came out low on models where audio costs more, such as Gemini 2.5 Flash-Lite (audio input 0.30 vs 0.10 per 1M) and gpt-realtime-2 on AI Gateway (audio input 32 vs 4).
- The audio count is read from Gemini usage (modality details, also on the Live API and from AI SDK 5 Google metadata), OpenAI chat and OpenRouter `audio_tokens`, and AI SDK 6+ `usage.raw`. New `inputAudioUSD` / `outputAudioUSD` in the cost result and in `estimateStepsCost` totals, and `inputAudio` / `outputAudio` in `breakdownTokens()` and explicit buckets. They are parts of the input and output figures, not extra.
- Fix: OpenAI Realtime usage (`input_token_details`) was read as Anthropic usage, so cached tokens were billed at the full input price instead of the cache price. Token-billed transcription usage (gpt-4o-transcribe) gets its audio split the same way.
- Fix: Gemini Live API usage names its output `responseTokenCount`, which was ignored, so the output came out as zero.

## 0.8.0

- Fix: a Bedrock `streamText` step on AI SDK 5 with no cache writes carries no `providerMetadata.bedrock`, so its cache reads were taken out of `inputTokens`, which Bedrock already leaves them out of. The input came out low. Usage is now read with Bedrock's rules whenever the priced model is a Bedrock model, metadata or not. This also applies to AI SDK 5 shaped usage you build yourself for a Bedrock model id, including ids like `openai.gpt-oss-120b-1:0` that only Bedrock serves. If your `inputTokens` already includes the cache reads (an OpenAI-compatible proxy in front of Bedrock, for example), pass the provider that counted them, e.g. `provider: "openai"`.
- New `provider` option on `estimateCost`, `getUsage`, `getTokenCosts`, `estimateStepsCost` and `createStepCostTracker`, for the provider that served the call when the model id doesn't say (AI SDK 4 and 5 steps never do). The model is looked up in that provider first, then anywhere, and the usage is read with its rules. A step's own provider (AI SDK 6 and later) wins over it.
- `usageWithMetadata(usage, providerMetadata, { provider })` takes the same hint.

## 0.7.0

- Amazon Bedrock on AI SDK 4 and 5: cache writes are read from `providerMetadata.bedrock`, and reads too on 4. On 5, Bedrock's `inputTokens` already leaves out cache reads, so they are no longer taken out of it a second time.
- Google and Vertex on AI SDK 5: `providerMetadata.google.usageMetadata` is read. Gemini's thinking tokens are not part of `outputTokens` there, and before they were subtracted from it, which could price the output at zero. Without the metadata, reasoning larger than `outputTokens` is now read as additive for the same reason.
- AI SDK 5 through AI Gateway: Anthropic cache reads and writes, including the 1h split, are read from Anthropic's raw usage in the metadata, and Google from `usageMetadata`. Bedrock through the gateway is still left as reported, since there is nothing to check its counts against.
- Missing or NaN counts with provider metadata stay unpriced instead of being read as zero.
- Google's metadata on AI SDK 4 has no token counts, so Gemini usage there is still read as is.
- CI type-checks `estimateStepsCost`, `estimateCost` and the step tracker against the real `ai` 4, 5, 6 and 7 types.

## 0.6.0

- New `estimateStepsCost(result)` for multi-step AI SDK calls (tool loops, agents). It prices each step with that step's own model, usage and provider metadata, then adds them up, and returns per-step costs, `unpriced` step numbers and summed gateway `reported` figures. Totals are only set when every step was priced. Works on AI SDK 4 through 7: `usage` / `totalUsage` are never read when `steps` is there, since their meaning changed between versions (sum on 4 and 7, last step on 5 and 6).
- New `createStepCostTracker()` with an `onStepFinish` you can pass straight to `generateText` / `streamText` (or `onStepEnd` on AI SDK 7), plus `add(step)` to get a step's cost back and `reset()`.
- On AI SDK 6 and later a step is looked up in its own provider, also for ids with a slash (`openai/gpt-oss-120b` on Groq). On 4 and 5 the `modelId` option's provider is used for the step's `response.modelId`. A step with no usage or NaN counts is listed in `unpriced` rather than priced at zero.
- AI SDK 4 and 5 counts kept in `providerMetadata` are now read when it is passed, including by `estimateCost`: Anthropic cache reads and writes (AI SDK 4, where they are not part of `promptTokens`), Anthropic cache writes and the 1h split (AI SDK 5), OpenAI `cachedPromptTokens` and `reasoningTokens` (AI SDK 4). Before, Anthropic cache traffic on those versions was left out of the cost, and AI SDK 5 Anthropic cache reads could be taken out of `inputTokens`. Not applied to AI SDK 5 usage that came through AI Gateway. Pass metadata from the same step as the usage; a result's `providerMetadata` is only the last step's. New `usageWithMetadata(usage, providerMetadata)` export.
- README: the quick example now points multi-step calls at `estimateStepsCost`, since `result.usage` is only the last step on AI SDK 5 and 6.

## 0.5.0

- OpenRouter and Vercel AI Gateway costs: pass `providerMetadata` to `estimateCost`, `getUsage` or `getTokenCosts` and the gateway's own figure comes back in `reported` (`totalUSD`, `marketUSD`, `upstreamUSD`, `byok`, serving provider, AI Gateway `generationId`). It is kept apart from `totalUSD`, which is still list prices. A raw usage object with `cost` (OpenRouter) is read the same way, also from AI SDK `usage.raw`. New `reportedCost(usage, providerMetadata)`.
- AI Gateway routing: when the metadata says another provider served the call and the catalog has that exact model, it is priced at that provider's rate and `pricedAs` names the model used. New `lookupInProvider(catalog, provider, model)`, with no cross-provider fallback. `vertexAnthropic` is a provider alias.
- OpenRouter chat usage: `cache_write_tokens_details.ttl_12h_tokens` is priced as 12h writes. `providerMetadata.openrouter.usage` and AI SDK 4 `{ promptTokens, completionTokens }` usage are read too.
- Fix: AI SDK usage from `@openrouter/ai-sdk-provider` billed cache writes twice. Its `noCacheTokens` is `inputTokens` minus cache reads, so it still holds the writes; those are now taken out.
- Model ids with OpenRouter suffixes that don't change the token price (`:nitro`, `:floor`, `:exacto`, `:online`) resolve to the plain model. `:free` and `:batch` are not stripped.
- `estimateCost` on an unknown model returns `{ reported }` instead of `{}` when a gateway cost is there. `CostBreakdown` gets optional `reported` and `pricedAs`.

## 0.4.0

- AI SDK usage: 1h (Anthropic, Bedrock) and 12h (OpenAI) cache writes are priced at their own rate, read from `usage.raw` (AI SDK 6 and later). Before, every AI SDK cache write used the short-lived price, so 1h writes on Claude came out at 1.25x input instead of 2x.
- `breakdownTokens()` adds `cacheWrites1h` and `cacheWrites12h` when they are above zero. Feeding its output back into `estimateCost` now gives the same price as the original usage.
- Fix: raw Anthropic usage with `output_tokens_details` (thinking tokens) was read as OpenAI responses usage, which dropped its cache reads and writes.
- `TokenBreakdown` has two new optional keys, so `keyof TokenBreakdown` grows.

## 0.3.0

- Bundled data adds text models that models.dev only lists in its experimental v2 API, e.g. `openai:chat-latest`, `openai:gpt-5-search-api`, `alibaba:glm-5.3`. v1 entries always win. Models that also bill audio, video or images, and moderation endpoints, are left out. Prices use models.dev's own v2 to v1 rules: per-token text prices, context tiers, the default cache write lifetime.
- Allowlist-only models (OpenAI's cyber models) stay out even when v2 lists them.
- The daily refresh reads v2 best effort. If v2 fails, or its prices stop matching v1 for models both list, the last v2 models are kept.
- In the repo, `data/catalog.json` gets a top-level `v2_only` list of the models that came from v2.

## 0.2.0

- Anthropic 1h cache writes are priced at 2x input, and OpenAI 12h writes at 2.5x. Before, Anthropic 1h writes used the 5m price.
- OpenAI `cache_write_tokens` (GPT-5.6 and later, responses and chat) are billed as cache writes. Before, they were billed as plain input.
- Raw Bedrock Converse usage is supported (`cacheReadInputTokens`, `cacheWriteInputTokens`, `cacheDetails`). Before, its cache tokens were dropped.
- Gemini `toolUsePromptTokenCount` is billed as input.
- `toBuckets()` results include `cacheWrite1h` / `cacheWrite12h` when they are above zero.
- `TokenBuckets` gets optional `cacheWrite1h` and `cacheWrite12h` (part of `cacheWrite`), and `Pricing` / `PriceTier` get optional `cacheWrite1h` and `cacheWrite12h` prices.

## 0.1.0

First release.
