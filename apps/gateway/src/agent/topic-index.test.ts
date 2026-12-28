// Purpose: the [topics] block lists each regular memory/<name>.md by its verbatim first non-empty line, clipped to 150 code points, in code-unit file-name order, skips non-topic files, keeps the 2000-character cap with an omission count, and is undefined for an empty, missing or linked directory (k-topicindex-1).

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOPIC_HEAD_CAP, TOPIC_INDEX_CAP, topicIndex } from "./topic-index";

const HEADER = "[topics] Topic notes in memory/ (read with memory_read):";

let root: string;
let memory: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ha-topic-index-"));
  memory = join(root, "memory");
  mkdirSync(memory);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("a row is the first non-empty line verbatim, with controls stripped and whitespace collapsed", () => {
  writeFileSync(join(memory, "french.md"), "\n   \n#  French\tstudy \x07plan  \nsecond line\n");
  writeFileSync(join(memory, "blank.md"), "\n  \n");
  writeFileSync(join(memory, "crlf.md"), "\r\nFirst line\r\nnext\r\n");
  expect(topicIndex(memory)).toBe(
    [HEADER, "- memory/blank.md", "- memory/crlf.md: First line", "- memory/french.md: # French study plan"].join("\n"),
  );
});

test("a first line longer than the cap is clipped to 150 code points ending in ...", () => {
  const long = "\u{1F600}".repeat(TOPIC_HEAD_CAP + 20);
  writeFileSync(join(memory, "long.md"), `${long}\n`);
  writeFileSync(join(memory, "exact.md"), `${"a".repeat(TOPIC_HEAD_CAP)}\n`);
  const lines = topicIndex(memory)!.split("\n");
  expect(lines[1]).toBe(`- memory/exact.md: ${"a".repeat(TOPIC_HEAD_CAP)}`);
  const head = lines[2]!.slice("- memory/long.md: ".length);
  expect([...head].length).toBe(TOPIC_HEAD_CAP);
  expect(head).toBe(`${"\u{1F600}".repeat(TOPIC_HEAD_CAP - 3)}...`);
});

test("rows are ordered by file name by code unit, never by recency", () => {
  writeFileSync(join(memory, "b.md"), "b\n");
  writeFileSync(join(memory, "Z.md"), "Z\n");
  writeFileSync(join(memory, "a.md"), "a\n");
  expect(topicIndex(memory)).toBe([HEADER, "- memory/Z.md: Z", "- memory/a.md: a", "- memory/b.md: b"].join("\n"));
});

test("INDEX.md, wakeup.md, daily notes, archive/, dotfiles, links, other extensions and big files are skipped", () => {
  writeFileSync(join(memory, "INDEX.md"), "index\n");
  writeFileSync(join(memory, "wakeup.md"), "wake\n");
  writeFileSync(join(memory, "2026-12-26.md"), "daily\n");
  writeFileSync(join(memory, ".hidden.md"), "hidden\n");
  writeFileSync(join(memory, "notes.txt"), "text\n");
  writeFileSync(join(memory, "big.md"), `big\n${"x".repeat(256 * 1024)}`);
  mkdirSync(join(memory, "archive"));
  writeFileSync(join(memory, "archive", "old.md"), "old\n");
  mkdirSync(join(memory, "dir.md"));
  writeFileSync(join(root, "outside.md"), "outside\n");
  symlinkSync(join(root, "outside.md"), join(memory, "link.md"));
  writeFileSync(join(memory, "2026-12.md"), "month\n");
  writeFileSync(join(memory, "keep.md"), "keep\n");
  expect(topicIndex(memory)).toBe([HEADER, "- memory/2026-12.md: month", "- memory/keep.md: keep"].join("\n"));
});

test("the block stays within 2000 characters and counts the notes left out", () => {
  for (let index = 0; index < 40; index++) {
    writeFileSync(join(memory, `topic-${String(index).padStart(2, "0")}.md`), `${"w".repeat(100)}\n`);
  }
  const text = topicIndex(memory)!;
  expect(text.length).toBeLessThanOrEqual(TOPIC_INDEX_CAP);
  const lines = text.split("\n");
  const rows = lines.filter((line) => line.startsWith("- memory/"));
  expect(lines.at(-1)).toBe(`... (+${40 - rows.length} more topic notes)`);
  expect(rows[0]).toBe(`- memory/topic-00.md: ${"w".repeat(100)}`);
});

test("an empty, missing or linked memory directory gives undefined, and no note is changed", () => {
  writeFileSync(join(memory, "INDEX.md"), "index\n");
  expect(topicIndex(memory)).toBeUndefined();
  expect(topicIndex(join(root, "missing"))).toBeUndefined();
  writeFileSync(join(memory, "keep.md"), "keep\n");
  symlinkSync(memory, join(root, "linked"));
  expect(topicIndex(join(root, "linked"))).toBeUndefined();
  topicIndex(memory);
  expect(readFileSync(join(memory, "INDEX.md"), "utf8")).toBe("index\n");
  expect(readFileSync(join(memory, "keep.md"), "utf8")).toBe("keep\n");
});
