// OPEN.md's three sections for the Today sheet's notes tab (s-ui-a): the parser over the headings
// the dream pass writes (dream-model's rules), and the file read behind it. Caller: `bun test`;
// the real caller is run.ts's `refreshOpenNotes`.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOpenNotes, readOpenNotes } from "./open-notes";

test("the three headings collect their bullets, Chinese or not", () => {
  const notes = parseOpenNotes(
    [
      "# OPEN.md",
      "",
      "## Open threads",
      "- 等 Fish 价格确认",
      "- 小窗设计稿等你看",
      "",
      "## Boundaries",
      "- 不碰 main 分支",
      "",
      "## Start next time with",
      "- 确认小窗设计，再派 f-ui",
      "",
    ].join("\n"),
    123,
  );
  expect(notes).toEqual({
    open: ["等 Fish 价格确认", "小窗设计稿等你看"],
    boundaries: ["不碰 main 分支"],
    next: ["确认小窗设计，再派 f-ui"],
    updatedAt: 123,
  });
});

test("an unknown heading ends the section: its bullets are nobody's", () => {
  const notes = parseOpenNotes("## Open threads\n- 等 Fish 价格确认\n\n## Journal\n- 不收\n", 1);
  expect(notes.open).toEqual(["等 Fish 价格确认"]);
  expect(notes.boundaries).toEqual([]);
  expect(notes.next).toEqual([]);
});

test("a missing file gives null, never a failed page", async () => {
  expect(await readOpenNotes(join(tmpdir(), "ha-open-notes-not-there.md"))).toBeNull();
});

test("a real file parses with its mtime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ha-open-notes-"));
  const path = join(dir, "OPEN.md");
  writeFileSync(path, "## Boundaries\n- 不碰 main 分支\n");
  const at = Date.now();
  utimesSync(path, new Date(at), new Date(at));
  try {
    const notes = await readOpenNotes(path);
    expect(notes?.boundaries).toEqual(["不碰 main 分支"]);
    expect(notes?.updatedAt).toBeCloseTo(at, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
