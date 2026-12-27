# Changelog

Data-only releases (patch versions published by the daily refresh) are not listed here.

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
