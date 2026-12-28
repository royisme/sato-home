// Recent notes (k-mem-3): the daily note files of a temporary memory directory, read with an
// injected local clock. No model call, no network, and nothing under the owner's own memory.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { PromptInput } from "@earendil-works/pi-durable";
import { createRecentNotesSection, RECENT_NOTES_CAP, recentNotes } from "./recent-notes";

/** A temp root with a `memory/` directory; the caller removes the root. */
const roots = () => {
  const root = mkdtempSync(join(tmpdir(), "homeagent-recent-"));
  const memory = join(root, "memory");
  mkdirSync(memory, { recursive: true });
  return { root, memory };
};

/** The render input a section gets; this one reads no field of it. */
const input = {} as PromptInput;
const context = BACKGROUND_CONTEXT;

/** A stage collector in the shape run.ts logs with. */
const stages = () => {
  const seen: { stage: string; fields?: Record<string, unknown> }[] = [];
  const onStage = (stage: string, fields?: Record<string, unknown>) =>
    seen.push(fields === undefined ? { stage } : { stage, fields });
  return { seen, onStage };
};

test("the section holds the daily notes of today and the two days before, oldest first, and no older file", async () => {
  const { root, memory } = roots();
  try {
    const bodies: Record<string, string> = {
      "2026-11-03.md": "# 2026-11-03\n\n- 08:00 three days ago, outside the window\n",
      "2026-11-04.md": "# 2026-11-04\n\n- 08:00 the oldest day kept\n",
      "2026-11-06.md": "# 2026-11-06\n\n- 10:30 today's line\n",
    };
    for (const [name, body] of Object.entries(bodies)) writeFileSync(join(memory, name), body, "utf8");
    // A topic file is not a daily note, and a day file that is a symlink is skipped, never followed.
    writeFileSync(join(memory, "worktrees.md"), "- 08:00 a topic note\n", "utf8");
    const elsewhere = join(root, "outside.md");
    writeFileSync(elsewhere, "# 2026-11-05\n\n- 07:00 from outside\n", "utf8");
    symlinkSync(elsewhere, join(memory, "2026-11-05.md"));

    const section = createRecentNotesSection({ memoryDir: memory, now: () => new Date(2026, 10, 6, 21, 0) });
    expect(section.key).toBe("recent-notes");
    expect(await section.render(input, context)).toBe(
      [
        "# 2026-11-04",
        "",
        "- 08:00 the oldest day kept",
        "",
        "# 2026-11-06",
        "",
        "- 10:30 today's line",
      ].join("\n"),
    );
    expect(await section.render(input, context)).not.toContain("11-03");
    expect(await section.render(input, context)).not.toContain("from outside");

    // A symlinked memory directory is skipped as a whole: no text at all.
    const linked = join(root, "linked");
    symlinkSync(memory, linked);
    expect(recentNotes(linked, new Date(2026, 10, 6, 21, 0))).toEqual({ text: "", files: 0 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("past 3000 characters the oldest lines are dropped at a line boundary", () => {
  const { root, memory } = roots();
  try {
    const written: string[] = [];
    for (const date of ["2026-11-04", "2026-11-05", "2026-11-06"]) {
      const lines = Array.from({ length: 40 }, (_, index) => `- ${date} note ${index} ${"x".repeat(30)}`);
      written.push(...lines);
      writeFileSync(join(memory, `${date}.md`), `${lines.join("\n")}\n`, "utf8");
    }
    const notes = recentNotes(memory, new Date(2026, 10, 6, 21, 0));
    expect(notes.text.length).toBeLessThanOrEqual(RECENT_NOTES_CAP);
    // Every surviving line is a whole line as stored, and the newest one is still there.
    const kept = notes.text.split("\n").filter((line) => line !== "");
    for (const line of kept) expect(written).toContain(line);
    expect(kept.at(-1)).toBe(written.at(-1)!);
    // The oldest lines are the ones that went: a whole line is the unit, and it is never cut.
    expect(kept[0]).not.toBe(written[0]!);
    expect(notes.text).not.toContain("2026-11-04");
    expect(notes.files).toBeLessThan(3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("with no daily note in the window the section is absent", async () => {
  const { root, memory } = roots();
  try {
    const section = createRecentNotesSection({
      memoryDir: memory,
      now: () => new Date(2026, 10, 6, 21, 0),
    });
    expect(await section.render(input, context)).toBeUndefined();

    // A file outside the window does not count, and neither does an empty one inside it.
    writeFileSync(join(memory, "2026-11-01.md"), "# 2026-11-01\n\n- 08:00 five days ago\n", "utf8");
    writeFileSync(join(memory, "2026-11-06.md"), "", "utf8");
    expect(await section.render(input, context)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the section's text is the same on two renders with unchanged files", async () => {
  const { root, memory } = roots();
  try {
    writeFileSync(join(memory, "2026-11-05.md"), "# 2026-11-05\n\n- 09:12 a note\n", "utf8");
    writeFileSync(join(memory, "2026-11-06.md"), "# 2026-11-06\n\n- 10:30 another\n", "utf8");
    // The clock moves within the day: the text must not, or the prefix cache would be lost.
    let clock = new Date(2026, 10, 6, 9, 0);
    const { seen, onStage } = stages();
    const section = createRecentNotesSection({ memoryDir: memory, now: () => clock, onStage });
    const first = await section.render(input, context);
    clock = new Date(2026, 10, 6, 23, 30);
    const second = await section.render(input, context);
    expect(second).toBe(first);
    expect(first).toBe("# 2026-11-05\n\n- 09:12 a note\n\n# 2026-11-06\n\n- 10:30 another");
    // One stage line, names and numbers only, and never the text.
    expect(seen).toEqual([{ stage: "recent_notes", fields: { files: 2, chars: first!.length } }]);
    expect(JSON.stringify(seen)).not.toContain("another");

    // A new note changes the text, so the section is sent again and reports once more.
    writeFileSync(join(memory, "2026-11-06.md"), "# 2026-11-06\n\n- 10:30 another\n- 10:35 newer\n", "utf8");
    expect(await section.render(input, context)).toContain("10:35 newer");
    expect(seen).toHaveLength(2);
    expect(seen[1]?.fields).toEqual({ files: 2, chars: first!.length + 14 });
    // The window follows the local clock: two days later, the oldest day has left it.
    clock = new Date(2026, 10, 8, 9, 0);
    expect(await section.render(input, context)).not.toContain("2026-11-05");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
