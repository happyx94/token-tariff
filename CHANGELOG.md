# Changelog

Data-only releases (patch versions published by the daily refresh) are not listed here.

## 0.2.0

- Anthropic 1h cache writes are priced at 2x input, and OpenAI 12h writes at 2.5x. Before, Anthropic 1h writes used the 5m price.
- OpenAI `cache_write_tokens` (GPT-5.6 and later, responses and chat) are billed as cache writes. Before, they were billed as plain input.
- Raw Bedrock Converse usage is supported (`cacheReadInputTokens`, `cacheWriteInputTokens`, `cacheDetails`). Before, its cache tokens were dropped.
- Gemini `toolUsePromptTokenCount` is billed as input.
- `toBuckets()` results include `cacheWrite1h` / `cacheWrite12h` when they are above zero.
- `TokenBuckets` gets optional `cacheWrite1h` and `cacheWrite12h` (part of `cacheWrite`), and `Pricing` / `PriceTier` get optional `cacheWrite1h` and `cacheWrite12h` prices.

## 0.1.0

First release.
