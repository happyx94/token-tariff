import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { breakdownTokens } from "../dist/index.js";

// The usage objects are examples from the providers' docs; `source` links the page.
// The expected counts are not printed there. They are derived from what the docs say about each field.
// If you edit an entry, recheck them: input + cacheReads + cacheWrites + output has to equal the total
// in the usage, when it has one. `output` includes reasoning.
const examples = JSON.parse(readFileSync(new URL("./documented-usage.json", import.meta.url), "utf8"));

for (const { provider, format, source, usage, expected } of examples) {
  test(`${provider} ${format}: ${source}`, () => {
    const b = breakdownTokens(usage);
    const got = { input: b.input, cacheReads: b.cacheReads, cacheWrites: b.cacheWrites, output: b.output + b.reasoningTokens };
    if (expected.reasoning !== undefined) got.reasoning = b.reasoningTokens;
    assert.deepEqual(got, expected);
  });
}
