// Purpose: the brain's hashline_read and hashline_edit tools (k-hashline-1) round-trip a tagged read into an anchored edit, refuse a stale tag with the current tags and leave the file untouched, refuse traversal, escaping symlinks, key files, directories and binary files, keep the persona caps and scrub secrets, all without a model.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { capOf } from "../agent/dream-policy";
import { createBrainHashlineTools } from "./brain-hashline-tools";
import { brainScope } from "./brain-tools";
import { formatLineTag } from "./hashline";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A temp run directory with the given files, one outside it for escape attempts, and the two tools. */
function fixture(files: Record<string, string | Uint8Array>, envValues?: () => readonly string[]) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "brain-hashline-")));
  directories.push(directory);
  const root = join(directory, "run");
  const outside = join(directory, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const home = directory;
  const scope = brainScope({ root, home, executor: { sandbox: "off", hardStops: [] } });
  const [read, edit] = createBrainHashlineTools({ root, home, scope, ...(envValues === undefined ? {} : { envValues }) });
  return { root, outside, read: read!, edit: edit! };
}

async function run(tool: ToolRegistration, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const result = await tool.execute(args as never, {} as never, {} as never);
  if (result.kind !== undefined) throw new Error("parked");
  const first = result.output?.[0];
  return { text: first !== undefined && first.type === "text" ? first.text : "", isError: result.isError === true };
}

/** The tag of a line number in a hashline_read output. */
const tagOf = (output: string, line: number): string => new RegExp(`^(${line}#[A-Z]{2}):`, "m").exec(output)![1]!;

test("hashline_read tags each line, and hashline_edit replaces a range by those tags and returns the new tags", async () => {
  const { root, read, edit } = fixture({ "src/a.ts": "one\ntwo\nthree\nfour\n" });
  const shown = await run(read, { path: "src/a.ts" });
  expect(shown.isError).toBe(false);
  expect(shown.text).toBe(`[Showing lines 1-4 of 4 in src/a.ts]\n${["one", "two", "three", "four"].map((line, index) => `${formatLineTag(index + 1, line)}:${line}`).join("\n")}`);
  const edited = await run(edit, { path: "src/a.ts", edits: [
    { op: "replace", pos: tagOf(shown.text, 2), end: tagOf(shown.text, 3), lines: ["TWO", "THREE", "extra"] },
    { op: "append", lines: ["five"] },
  ] });
  expect(edited.isError).toBe(false);
  expect(readFileSync(join(root, "src/a.ts"), "utf8")).toBe("one\nTWO\nTHREE\nextra\nfour\nfive\n");
  expect(edited.text).toStartWith("Edited src/a.ts: 4 line(s) changed, 6 lines now.");
  expect(edited.text).toContain(`${formatLineTag(2, "TWO")}:TWO`);
});

test("hashline_read honours offset and limit, names what follows, expands ~ and reports an empty file", async () => {
  const { read } = fixture({ "long.txt": Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), "empty.txt": "" });
  const slice = await run(read, { path: "long.txt", offset: 3, limit: 2 });
  expect(slice.text).toBe(`[Showing lines 3-4 of 10 in long.txt]\n${formatLineTag(3, "line 3")}:line 3\n${formatLineTag(4, "line 4")}:line 4\n[6 more lines: offset 5 continues]`);
  expect((await run(read, { path: "~/run/long.txt", offset: 10 })).text).toStartWith("[Showing lines 10-10 of 10 in long.txt]");
  expect((await run(read, { path: "long.txt", offset: 11 })).isError).toBe(true);
  expect((await run(read, { path: "empty.txt" })).text).toBe("[empty.txt is empty: 0 lines]");
});

test("a stale tag is refused with the current tags and the file stays as it is on disk", async () => {
  const { root, read, edit } = fixture({ "f.txt": "alpha\nbeta\ngamma\n" });
  const shown = await run(read, { path: "f.txt" });
  const changed = "alpha\nBETA changed\ngamma\n";
  writeFileSync(join(root, "f.txt"), changed);
  const stale = await run(edit, { path: "f.txt", edits: [{ op: "replace", pos: tagOf(shown.text, 2), lines: ["mine"] }] });
  expect(stale.isError).toBe(true);
  expect(stale.text).toContain(`>>> ${formatLineTag(2, "BETA changed")}:BETA changed`);
  expect(readFileSync(join(root, "f.txt"), "utf8")).toBe(changed);
  const retried = await run(edit, { path: "f.txt", edits: [{ op: "replace", pos: formatLineTag(2, "BETA changed"), lines: ["mine"] }] });
  expect(retried.isError).toBe(false);
  expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("alpha\nmine\ngamma\n");
});

test("malformed edits are refused before the file is opened", async () => {
  const { root, edit } = fixture({ "f.txt": "a\n" });
  const tag = formatLineTag(1, "a");
  expect((await run(edit, { path: "f.txt", edits: [{ op: "replace", lines: ["x"] }] })).text).toBe("edit 1: replace needs pos.");
  expect((await run(edit, { path: "f.txt", edits: [{ op: "append", pos: tag, end: tag, lines: ["x"] }] })).text).toBe("edit 1: only replace takes end.");
  expect((await run(edit, { path: "f.txt", edits: [{ op: "replace", pos: "1", lines: ["x"] }] })).text).toContain("invalid line reference");
  expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("a\n");
});

test("traversal, an escaping symlink, key files, a directory, a binary file and a missing file are refused", async () => {
  const { root, outside, read, edit } = fixture({ "ok.txt": "x\n", ".env": "K=1\n", "keys.json": "{}\n", "bin.dat": new Uint8Array([104, 0, 105]), "sub/inner.txt": "y\n" });
  writeFileSync(join(outside, "leak.txt"), "secret\n");
  symlinkSync(join(outside, "leak.txt"), join(root, "link.txt"));
  const tag = formatLineTag(1, "secret");
  for (const path of ["../outside/leak.txt", "link.txt", ".env", "keys.json", "sub", "bin.dat", "missing.txt"]) {
    const refused = await run(read, { path });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^(refused|not found):/);
    expect((await run(edit, { path, edits: [{ op: "replace", pos: tag, lines: ["x"] }] })).isError).toBe(true);
  }
  expect(readFileSync(join(outside, "leak.txt"), "utf8")).toBe("secret\n");
  expect(readFileSync(join(root, ".env"), "utf8")).toBe("K=1\n");
});

test("an edit through a symlink inside the run directory keeps the link and the file's mode", async () => {
  const { root, edit } = fixture({ "real.txt": "a\n" });
  symlinkSync("real.txt", join(root, "alias.txt"));
  chmodSync(join(root, "real.txt"), 0o640);
  expect((await run(edit, { path: "alias.txt", edits: [{ op: "replace", pos: formatLineTag(1, "a"), lines: ["b"] }] })).isError).toBe(false);
  expect(lstatSync(join(root, "alias.txt")).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(root, "real.txt"), "utf8")).toBe("b\n");
  expect(statSync(join(root, "real.txt")).mode & 0o777).toBe(0o640);
});

test("the persona cap refuses growth past it and allows trimming", async () => {
  const cap = capOf("SOUL.md")!;
  const full = `${"x".repeat(cap - 2)}\n`;
  const { root, edit } = fixture({ "home/SOUL.md": full });
  const soul = join(root, "home", "SOUL.md");
  const tag = formatLineTag(1, "x".repeat(cap - 2));
  const grown = await run(edit, { path: soul, edits: [{ op: "append", pos: tag, lines: ["more"] }] });
  expect(grown.isError).toBe(true);
  expect(grown.text).toBe(`SOUL.md would be ${full.length + 5} characters (now ${full.length}); its cap is ${cap}. Nothing was written.`);
  expect(readFileSync(soul, "utf8")).toBe(full);
  expect((await run(edit, { path: soul, edits: [{ op: "replace", pos: tag, lines: ["short"] }] })).isError).toBe(false);
  expect(readFileSync(soul, "utf8")).toBe("short\n");
});

test("secret values and key shapes are scrubbed from read lines, while the tag still hashes the real line", async () => {
  const line = "token supersecretvalue123 and sk-abcdefghijklmnop";
  const { read } = fixture({ "log.txt": `${line}\nplain text stays\n` }, () => ["supersecretvalue123"]);
  const shown = (await run(read, { path: "log.txt" })).text;
  expect(shown).not.toContain("supersecretvalue123");
  expect(shown).not.toContain("sk-abcdefghijklmnop");
  expect(shown).toContain("[secret]");
  expect(shown).toContain(`${formatLineTag(1, line)}:`);
  expect(shown).toContain(`${formatLineTag(2, "plain text stays")}:plain text stays`);
});
