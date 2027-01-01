# Contributing

Bug reports and PRs are welcome. Small PRs on one topic are easiest to review.

- Bugs: use the bug report form. It asks for the versions we need and a small example.
- New API or a behavior change: open an issue first so we can agree on the shape.
- Add a test for what you change, and a line under `Unreleased` in `CHANGELOG.md`.

## Fixing a provider's usage fields

Most fixes here are about one provider reporting tokens in a field or shape we don't read yet. The parsing lives in `bucketsOf` in `src/cost.ts`, grouped by usage shape (OpenAI chat, responses, Anthropic, Gemini and so on).

- Link the provider's own docs in the PR: the API reference or pricing page that shows the field and says how it's billed. A sample response from a real call helps too.
- Say whether the new field is part of an existing total (like `cached_tokens` inside `prompt_tokens`) or counted on top of it. Most double counting bugs come from getting that wrong.
- Add a test in `test/cost.test.mjs` that uses the numbers from the provider's docs example, so a reviewer can check it against the page. Check that other providers using the same shape still come out the same.
- Keep the change to the shape that needs it. If a field only shows up for one provider, key on that field rather than on the model name.

There is also a Swift port, [token-tariff-swift](https://github.com/happyx94/token-tariff-swift). You don't need to change it. We mirror usage fixes there after they land here.

## Running the checks

Node 20 is the oldest supported version. These are the checks CI runs:

```sh
npm ci
npm test
npm pack --dry-run
```

## Security

Please report security problems privately, as described in [SECURITY.md](SECURITY.md).
