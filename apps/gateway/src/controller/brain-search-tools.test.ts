// Purpose: the brain's glob and grep tools (k-brainsearch-1) find files newest first and search contents with regex, literal, case, glob filter and context, while skipped directories, key files, binary files, path traversal and escaping symlinks stay out and snippets are scrubbed, all without a model.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { brainScope, brainTools } from "./brain-tools";
import { createBrainSearchTools, isSensitiveName } from "./brain-search-tools";
import { BRAIN_TOOLS } from "./tool-list";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A temp run directory with the given files, and one outside it for escape attempts. */
function fixture(files: Record<string, string | Uint8Array>) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "brain-search-")));
  directories.push(directory);
  const root = join(directory, "run");
  const outside = join(directory, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return { root, outside };
}

function toolsOf(root: string, envValues?: () => readonly string[]) {
  const scope = brainScope({ root, home: dirname(root), executor: { sandbox: "off", hardStops: [] } });
  const [glob, grep] = createBrainSearchTools({ root, scope, ...(envValues === undefined ? {} : { envValues }) });
  return { glob: glob!, grep: grep! };
}

async function run(tool: ToolRegistration, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const result = await tool.execute(args as never, {} as never, {} as never);
  if (result.kind !== undefined) throw new Error("parked");
  const first = result.output?.[0];
  return { text: first !== undefined && first.type === "text" ? first.text : "", isError: result.isError === true };
}

test("brainTools keeps read, write, edit and bash first and appends glob and grep in BRAIN_TOOLS order", () => {
  const { root } = fixture({});
  const tools = brainTools({ root, home: dirname(root), executor: { sandbox: "off", hardStops: [] } });
  expect(tools.map((tool) => tool.name)).toEqual([...BRAIN_TOOLS]);
});

test("glob lists newest first, skips .git, node_modules and key files, and caps at limit", async () => {
  const { root } = fixture({
    "old.ts": "a", "new.ts": "b", "sub/mid.ts": "c", "notes.md": "d",
    ".git/hidden.ts": "x", "node_modules/pkg/index.ts": "y", ".env": "K=1", "keys.json": "{}", "secret.pem": "p",
  });
  utimesSync(join(root, "old.ts"), 1000, 1000);
  utimesSync(join(root, "sub/mid.ts"), 2000, 2000);
  utimesSync(join(root, "new.ts"), 3000, 3000);
  const { glob } = toolsOf(root);
  expect((await run(glob, { pattern: "**/*.ts" })).text).toBe("new.ts\nsub/mid.ts\nold.ts");
  expect((await run(glob, { pattern: "*.ts" })).text).toBe("new.ts\nold.ts");
  const all = (await run(glob, { pattern: "**/*" })).text;
  for (const hidden of [".git", "node_modules", ".env", "keys.json", "secret.pem"]) expect(all).not.toContain(hidden);
  expect((await run(glob, { pattern: "**/*.ts", limit: 1 })).text).toBe("new.ts\n[... 2 more matches truncated]");
  expect((await run(glob, { pattern: "**/*.rs" })).text).toBe("No files matched.");
  expect((await run(glob, { pattern: "*.ts", path: "sub" })).text).toBe("sub/mid.ts");
});

test("grep finds regex and literal matches, honours ignoreCase, the glob filter and a single file", async () => {
  const { root } = fixture({ "a.ts": "const Alpha = 1;\nconst beta = a.b(c);\n", "sub/b.md": "alpha here\n", "c.txt": "a.b(c) too\n" });
  const { grep } = toolsOf(root);
  expect((await run(grep, { pattern: "alpha" })).text).toBe("sub/b.md:1: alpha here");
  const loose = (await run(grep, { pattern: "alpha", ignoreCase: true })).text.split("\n").sort();
  expect(loose).toEqual(["a.ts:1: const Alpha = 1;", "sub/b.md:1: alpha here"]);
  const literal = (await run(grep, { pattern: "a.b(c)", literal: true })).text.split("\n").sort();
  expect(literal).toEqual(["a.ts:2: const beta = a.b(c);", "c.txt:1: a.b(c) too"]);
  expect((await run(grep, { pattern: "a.b(c)", literal: true, glob: "*.txt" })).text).toBe("c.txt:1: a.b(c) too");
  expect((await run(grep, { pattern: "beta", path: "a.ts" })).text).toBe("a.ts:2: const beta = a.b(c);");
  expect((await run(grep, { pattern: "nothing-like-this" })).text).toBe("No matches found.");
});

test("grep shows context lines, caps matches, skips binary files and rejects an invalid regex", async () => {
  const { root } = fixture({ "f.txt": "one\ntwo\nhit 1\nthree\nfour\nfive\nhit 2\nsix\n", "bin.dat": new Uint8Array([104, 105, 116, 0, 1, 2]) });
  const { grep } = toolsOf(root);
  expect((await run(grep, { pattern: "hit", contextLines: 1 })).text)
    .toBe("f.txt-2- two\nf.txt:3: hit 1\nf.txt-4- three\n--\nf.txt-6- five\nf.txt:7: hit 2\nf.txt-8- six");
  expect((await run(grep, { pattern: "hit", maxMatches: 1 })).text).toBe("f.txt:3: hit 1\n[match limit 1 reached; more matches may exist]");
  const invalid = await run(grep, { pattern: "(" });
  expect(invalid.isError).toBe(true);
  expect(invalid.text).toStartWith("invalid regular expression");
});

test("grep scrubs secret values and key shapes from snippets", async () => {
  const { root } = fixture({ "log.txt": "value supersecretvalue123 here\nkey sk-abcdefghijklmnop\n" });
  const { grep } = toolsOf(root, () => ["supersecretvalue123"]);
  const out = (await run(grep, { pattern: "value|key" })).text;
  expect(out).not.toContain("supersecretvalue123");
  expect(out).not.toContain("sk-abcdefghijklmnop");
  expect(out).toContain("[secret]");
});

test("path traversal, an escaping symlink and key files are refused or left out", async () => {
  const { root, outside } = fixture({ "ok.txt": "needle\n", ".env": "needle=1\n", "keys.json": "needle\n", "secret.pem": "needle\n" });
  writeFileSync(join(outside, "leak.txt"), "needle\n");
  symlinkSync(join(outside, "leak.txt"), join(root, "link.txt"));
  symlinkSync(outside, join(root, "linkdir"));
  const { glob, grep } = toolsOf(root);
  for (const path of ["..", "../outside", "link.txt", "linkdir", ".env", "keys.json", "secret.pem"]) {
    const refused = await run(grep, { pattern: "needle", path });
    expect(refused.isError).toBe(true);
    expect(refused.text).toStartWith("refused:");
  }
  expect((await run(glob, { pattern: "**/*", path: "../outside" })).isError).toBe(true);
  expect((await run(grep, { pattern: "needle" })).text).toBe("ok.txt:1: needle");
  expect((await run(glob, { pattern: "**/*" })).text).toBe("ok.txt");
  expect(["id_rsa", "credentials.json", ".npmrc", ".netrc", "a.p12", "b.pfx", "c.key", ".env.local"].every(isSensitiveName)).toBe(true);
  expect(isSensitiveName("notes.md")).toBe(false);
});
