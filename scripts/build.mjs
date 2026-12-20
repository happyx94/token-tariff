#!/usr/bin/env node
// Build: generate data, emit types with tsc, bundle ESM and CJS with esbuild.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const run = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit" });

rmSync(DIST, { recursive: true, force: true });
run(process.execPath, [join(ROOT, "scripts", "gen-data.mjs")]);
run(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"]);

for (const format of ["esm", "cjs"]) {
  await build({
    entryPoints: [join(ROOT, "src", "index.ts"), join(ROOT, "src", "core.ts")],
    outdir: DIST,
    bundle: true,
    format,
    platform: "neutral",
    target: "es2020",
    outExtension: { ".js": format === "esm" ? ".js" : ".cjs" },
    legalComments: "none",
    logLevel: "warning",
  });
}

// CJS type entry points: copy each .d.ts to .d.cts with .cjs specifiers.
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith(".d.ts")) {
      const src = readFileSync(p, "utf8").replace(/((?:from\s+|import\()["']\.{1,2}\/[^"']+)\.js(["'])/g, "$1.cjs$2");
      writeFileSync(p.replace(/\.d\.ts$/, ".d.cts"), src);
    }
  }
}
walk(DIST);

for (const f of ["index.js", "index.cjs", "core.js", "core.cjs"]) {
  console.log(`${f}: ${statSync(join(DIST, f)).size} bytes`);
}
