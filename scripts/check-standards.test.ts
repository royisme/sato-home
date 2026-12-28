// Proves the code-standard checks flag each breach with its rule id and reason, and let the allowed forms pass.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkChanges } from "./check-changes";
import { checkText, inScope, OPEN_BREACHES } from "./check-standards";

const ids = (file: string, text: string) => checkText(file, text).map((message) => message.split(" ")[1]);
const SRC = "apps/gateway/src/ops/new-file.ts";

test("S1 and S2 flag an explicit any and a star import on code lines only", () => {
  expect(ids(SRC, "const x: any = 1;\nimport * as fs from 'node:fs';")).toEqual(["S1", "S2"]);
  expect(ids(SRC, "// const x: any = 1;\n * import * as fs")).toEqual([]);
});

test("S3 flags a type-position import() and accepts an import type", () => {
  expect(ids(SRC, 'const a: import("./x").Name = b;')).toEqual(["S3"]);
  expect(ids(SRC, 'import type { Name } from "./x";\nconst m = await import("./x");')).toEqual([]);
});

test("S9 flags a suppression comment, comment lines included", () => {
  expect(ids(SRC, "// @ts-ignore\nconst a = 1;")).toEqual(["S9"]);
  expect(ids(SRC, "/* @ts-nocheck */")).toEqual(["S9"]);
  expect(ids(SRC, "const a = b; // @ts-expect-error nope")).toEqual(["S9"]);
});

test("S4 flags a double cast unless a boundary comment is on the line or the line above", () => {
  expect(ids(SRC, "const a = b as unknown as C;")).toEqual(["S4"]);
  expect(ids(SRC, "// boundary: the library types it loosely\nconst a = b as unknown as C;")).toEqual([]);
  expect(ids(SRC, "} as unknown as C; // boundary: a fake")).toEqual([]);
  expect(ids(SRC, "// boundary: far above\n\nconst a = b as unknown as C;")).toEqual(["S4"]);
});

test("S4 leaves test files, fixtures and test directories alone", () => {
  const cast = "const a = b as unknown as C;";
  expect(ids("apps/gateway/src/x.test.ts", `// Purpose: x\n${cast}`)).toEqual([]);
  expect(ids("apps/gateway/test/fixtures/x.ts", cast)).toEqual([]);
  expect(ids("apps/gateway/test/helper.ts", cast)).toEqual([]);
});

test("E4 flags bare console in a new gateway file but not in cli/, tests, scripts or listed files", () => {
  const log = "console.log(1);";
  expect(ids(SRC, log)).toEqual(["E4"]);
  expect(ids("apps/gateway/src/cli/main.ts", log)).toEqual([]);
  expect(ids("apps/gateway/src/ops/x.test.ts", `// Purpose: x\n${log}`)).toEqual([]);
  expect(ids("scripts/tool.ts", log)).toEqual([]);
  expect(ids(OPEN_BREACHES[0], log)).toEqual([]);
  expect(ids(SRC, "// console.log(1);")).toEqual([]);
});

test("T2 flags a test file whose first line is not a comment", () => {
  expect(ids("a.test.ts", 'import { test } from "bun:test";')).toEqual(["T2"]);
  expect(ids("a.test.tsx", "// Purpose: x\nconst a = 1;")).toEqual([]);
  expect(ids("a.test.ts", "/* Purpose: x */\nconst a = 1;")).toEqual([]);
  expect(ids("a.ts", "const a = 1;")).toEqual([]);
});

test("each message names the rule and its reason", () => {
  expect(checkText(SRC, "const x: any = 1;")).toEqual([`${SRC}:1: S1 any switches off checking for everything it touches; use unknown and narrow it`]);
});

test("the scope leaves out only the check files themselves", () => {
  expect(inScope("scripts/check-standards.ts")).toBe(false);
  expect(inScope("scripts/check-standards.test.ts")).toBe(false);
  expect(inScope("apps/gateway/src/x.ts")).toBe(true);
  expect(inScope("apps/webui/src/ui/Button.tsx")).toBe(true);
});

test("W3 passes the four prefixes and internal, and flags anything else by file", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-changes-"));
  try {
    for (const [name, text] of [
      ["a.md", "Added: a thing.\n"], ["b.md", "Changed: a thing.\n"], ["c.md", "Fixed: a thing.\n"],
      ["d.md", "Removed: a thing.\n"], ["e.md", "internal\n"],
      ["f.md", "Fix: a thing.\n"], ["g.md", "A thing now works.\n"], ["h.md", "Added a thing.\n"],
    ] as const) writeFileSync(join(dir, name), text);
    expect(checkChanges(dir).map((message) => message.split(":")[0].split("/").pop())).toEqual(["f.md", "g.md", "h.md"]);
    expect(checkChanges(dir)[0]).toContain("W3: a change entry's first line starts with `Added:`");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
