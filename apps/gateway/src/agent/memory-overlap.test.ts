// Purpose: the [overlap] block (k-memoverlap-1) states identical lines across memory note files and high-overlap topic pairs as plain facts, bounded and in a fixed order.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplicateLines, memoryOverlapBlock, OVERLAP_BLOCK_CAP, overlapPairs, readNotes } from "./memory-overlap";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const persona = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "memoverlap-"));
  dirs.push(dir);
  mkdirSync(join(dir, "memory"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "memory", name), text);
  return dir;
};

test("no memory directory, a symlinked one or notes with no shared line or pair give an empty block", () => {
  const bare = mkdtempSync(join(tmpdir(), "memoverlap-"));
  dirs.push(bare);
  expect(memoryOverlapBlock(bare)).toBe("");
  const real = persona({ "a.md": "the owner likes green tea\n", "b.md": "the owner likes green tea\n" });
  const linked = mkdtempSync(join(tmpdir(), "memoverlap-"));
  dirs.push(linked);
  symlinkSync(join(real, "memory"), join(linked, "memory"));
  expect(memoryOverlapBlock(linked)).toBe("");
  expect(memoryOverlapBlock(persona({ "a.md": "apples are red\n", "b.md": "the sky is blue today\n" }))).toBe("");
});

test("a line in two files counts after bullets, times, dates, spaces and case are dropped; short lines and one-file repeats do not", () => {
  const dir = persona({
    "2026-11-03.md": "- 09:15 The owner   likes green tea\n- ok fine\n",
    "2026-11-04.md": "intro\n* 2026-11-04 the owner likes GREEN tea\n- ok fine\n",
    "tea.md": "only here twice, a long line\nonly here twice, a long line\n",
  });
  expect(duplicateLines(readNotes(dir))).toEqual([{
    text: "the owner likes green tea",
    excerpt: "The owner likes green tea",
    places: [{ file: "2026-11-03.md", line: 1 }, { file: "2026-11-04.md", line: 2 }],
  }]);
  expect(memoryOverlapBlock(dir).split("\n").slice(1)).toEqual([
    "same line: memory/2026-11-03.md:1, memory/2026-11-04.md:2: The owner likes green tea",
  ]);
});

test("INDEX.md, archive/, dotfiles, symlinks and files over 256 KB are not read", () => {
  const line = "the owner likes green tea\n";
  const dir = persona({ "a.md": line, "INDEX.md": line, ".hidden.md": line, "big.md": line + "x".repeat(256 * 1024) });
  mkdirSync(join(dir, "memory", "archive"));
  writeFileSync(join(dir, "memory", "archive", "old.md"), line);
  symlinkSync(join(dir, "memory", "a.md"), join(dir, "memory", "link.md"));
  expect(readNotes(dir).map((note) => note.name)).toEqual(["a.md"]);
  expect(memoryOverlapBlock(dir)).toBe("");
});

test("topic pairs past both thresholds count, daily notes never pair, and the order is ratio, shared, then names", () => {
  const words = "alpha bravo charlie delta echo foxtrot golf hotel india juliet";
  const dir = persona({
    "z.md": words,
    "y.md": `${words} kilo lima mike november oscar papa quebec romeo sierra tango`,
    "x.md": "alpha bravo charlie delta echo foxtrot uniform victor whiskey xray yankee zulu",
    "w.md": "alpha bravo charlie delta echo foxtrot uniform victor whiskey xray yankee zulu",
    "few.md": "alpha bravo charlie delta echo",
    "2026-11-04.md": words,
  });
  expect(overlapPairs(readNotes(dir))).toEqual([
    { a: "w.md", b: "x.md", shared: 12, ratio: 1 },
    { a: "y.md", b: "z.md", shared: 10, ratio: 1 },
    { a: "w.md", b: "z.md", shared: 6, ratio: 0.6 },
    { a: "x.md", b: "z.md", shared: 6, ratio: 0.6 },
    { a: "w.md", b: "y.md", shared: 6, ratio: 0.5 },
    { a: "x.md", b: "y.md", shared: 6, ratio: 0.5 },
  ]);
  expect(memoryOverlapBlock(dir).split("\n").filter((line) => line.startsWith("term overlap:")).slice(0, 3)).toEqual([
    "term overlap: memory/w.md <-> memory/x.md: 12 shared terms (100%)",
    "term overlap: memory/y.md <-> memory/z.md: 10 shared terms (100%)",
    "term overlap: memory/w.md <-> memory/z.md: 6 shared terms (60%)",
  ]);
});

test("duplicate groups order by file count then text, and the block stops at 1500 characters with a +N more tail", () => {
  const files: Record<string, string> = {};
  for (let n = 0; n < 3; n++) files[`2026-11-0${n + 1}.md`] = Array.from({ length: 60 }, (_, k) => `shared fact number ${String(k).padStart(2, "0")}`).join("\n");
  files["2026-11-09.md"] = "shared fact number 59\nzzz only in two files\n";
  files["2026-11-08.md"] = "zzz only in two files\n";
  const dir = persona(files);
  const groups = duplicateLines(readNotes(dir));
  expect(groups[0]!.text).toBe("shared fact number 59");
  expect(groups[0]!.places).toHaveLength(4);
  expect(groups[1]!.text).toBe("shared fact number 00");
  expect(groups.at(-1)!.text).toBe("zzz only in two files");
  const block = memoryOverlapBlock(dir);
  expect(block.length).toBeLessThanOrEqual(OVERLAP_BLOCK_CAP);
  expect(block).toStartWith("[overlap] ");
  expect(block.split("\n").at(-1)).toMatch(/^\.\.\. \(\+\d+ more\)$/);
  expect(memoryOverlapBlock(dir)).toBe(block);
  expect(block.toLowerCase()).not.toMatch(/\b(should|merge|delete|remove|consider|consolidate|recommend|clean)\b/);
});
