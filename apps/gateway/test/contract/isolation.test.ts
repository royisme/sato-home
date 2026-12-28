// Purpose: proves the contract suite stays a black box (k-guardrails-1): no test file and not the harness under
// apps/gateway/test/contract/ imports from the gateway's src/ statically or dynamically; only sandbox-server.ts may.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The one file allowed to reach into src/: it boots the gateway for the others. */
const SANDBOX = "sandbox-server.ts";

/**
 * A static `from "<../>src/..."`, a dynamic `import("<../>src/...")` or a `require` of one, any number of `../`.
 * It must not match a path that only contains "src" further in, such as `./fixtures/src-like.ts`.
 */
const SRC_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'`](?:\.\.\/)+src(?:\/|["'`])/m;

/** The offending lines of one text, empty when it has none. */
const srcImports = (text: string): string[] => text.split("\n").filter((line) => SRC_IMPORT.test(line));

const dir = import.meta.dir;

test("no test file and not the harness imports from src/", () => {
  const files = readdirSync(dir).filter((name) => name.endsWith(".ts") && name !== SANDBOX);
  expect(files).toContain("harness.ts");
  expect(files.filter((name) => name.endsWith(".test.ts")).length).toBeGreaterThan(1);
  const found = files.flatMap((name) => srcImports(readFileSync(join(dir, name), "utf8")).map((line) => `${name}: ${line.trim()}`));
  expect(found).toEqual([]);
});

test("the checker catches every import form and passes an ordinary path", () => {
  const up = "../";
  const offenders = [
    `import { a } from "${up}src/a";`,
    `import { a } from '${up}${up}src/a';`,
    `const m = await import("${up}${up}src/channels/page/gateway");`,
    `import "${up}src/side-effect";`,
    `const r = require("${up}src/x");`,
  ];
  for (const line of offenders) expect([line, srcImports(line).length]).toEqual([line, 1]);
  const clean = ['import { startSandbox } from "./harness";', 'import { x } from "./fixtures/src-like";', 'const s = "the src/ tree";'];
  for (const line of clean) expect([line, srcImports(line).length]).toEqual([line, 0]);
});

test("the sandbox is the file that does reach src/, so the check above is not vacuous", () => {
  expect(srcImports(readFileSync(join(dir, SANDBOX), "utf8")).length).toBeGreaterThan(0);
});
