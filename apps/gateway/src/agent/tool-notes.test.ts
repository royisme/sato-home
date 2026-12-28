// Purpose: real temporary libraries prove note lists, shape/cap refusals, aliases and a lossless one-time split.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTES_DIR, NOTES_LIST_CAP, NOTE_TITLE_CAP, RETIRED_FILE, SPLIT_FILE, TOOLS_HEADER, noteList, toolNotes, toolNotesRefusal, splitToolsFile } from "./tool-notes";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const fixture = (notes = true) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tool-notes-")));
  dirs.push(root);
  const skillRoot = join(root, "skill-lib");
  mkdirSync(skillRoot);
  const dir = join(skillRoot, NOTES_DIR);
  if (notes) mkdirSync(dir);
  return { root, skillRoot, dir, scope: { root, cwd: root, home: root, skillRoot } };
};
const head = (dir: string) => `Tool notes: your notes on this machine's tools, one note per file in \`${dir}/\`. Each line below is one note's name and its first line; the whole note is \`${dir}/<name>.md\`. A note's name is a-z, 0-9 and - (at most 60), its first line is a Markdown heading of at most 150 characters, and an empty note is not listed. This list holds at most 4000 characters: a write that would make it longer is refused.`;
const shape = "A tool note's first line is a Markdown heading of at most 150 characters: it is the note's line in every task's brief. Nothing was written.";
const cap = (n: number) => `The tool-notes list in every task's brief would be ${n} characters; its cap is 4000. Nothing was written.`;
const fill = (dir: string) => {
  for (let i = 0; i < 40; i++) writeFileSync(join(dir, `n${i}.md`), `## ${"x".repeat(140)}\nbody`);
};

// Purpose: list entries follow filename order and preview additions/replacements without reading bodies into briefs.
test("noteList orders, skips empty and bad names, cuts titles and previews writes", () => {
  const { dir } = fixture();
  writeFileSync(join(dir, "b.md"), `## ${"x".repeat(151)}\nbody`);
  writeFileSync(join(dir, "a.md"), "### \t 中文 42 `code` https://example.com/a file.ts\r\nbody");
  writeFileSync(join(dir, "empty.md"), " \n\t");
  writeFileSync(join(dir, "Foo.md"), "# ignored");
  mkdirSync(join(dir, "folder.md"));
  const lines = ["- a: 中文 42 `code` https://example.com/a file.ts", `- b: ${"x".repeat(150)}`];
  expect(noteList(dir)).toEqual(lines);
  expect(noteList(dir, { name: "c.md", text: "# C" })).toEqual([...lines, "- c: C"]);
  expect(noteList(dir, { name: "a.md", text: "# A" })).toEqual(["- a: A", lines[1]!]);
  expect(NOTE_TITLE_CAP).toBe(150);
});

// Purpose: briefs carry the exact header and only the prefix fitting the cap, with an accurate omitted count.
test("toolNotes handles missing, empty, ordinary, overflowing and unreadable directories", () => {
  const { skillRoot, dir } = fixture(false);
  expect(toolNotes(skillRoot)).toBe("");
  mkdirSync(dir);
  expect(toolNotes(skillRoot)).toBe(`${head(dir)}\n(no notes yet)`);
  writeFileSync(join(dir, "a.md"), "# A\nbody");
  writeFileSync(join(dir, "b.md"), "## B");
  expect(toolNotes(skillRoot)).toBe(`${head(dir)}\n- a: A\n- b: B`);
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  fill(dir);
  const lines = noteList(dir);
  let count = 0;
  while (lines.slice(0, count + 1).join("\n").length <= NOTES_LIST_CAP && count < lines.length) count++;
  expect(lines.slice(0, count).join("\n").length).toBeLessThanOrEqual(4000);
  expect(toolNotes(skillRoot)).toBe(`${head(dir)}\n${lines.slice(0, count).join("\n")}\n(${40 - count} more notes are not listed; their files are in \`${dir}/\`)`);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, "not a directory");
  expect(toolNotes(skillRoot)).toBe("");
});

// Purpose: retired files and malformed notes are refused before a file tool writes, with exact contract messages.
test("refusal enforces retired name, flat names and heading/title shape", () => {
  const { skillRoot, dir, scope } = fixture();
  const retired = `\`TOOLS.md\` is no longer read: every task's brief lists the tool notes in \`${dir}/\`, one note per file. Nothing was written.`;
  expect(toolNotesRefusal(scope, { path: join(skillRoot, RETIRED_FILE), content: "# X" })).toBe(retired);
  expect(toolNotesRefusal(scope, { path: join(skillRoot, RETIRED_FILE), edits: [] })).toBe(retired);
  for (const name of ["Foo.md", "a/b.md", "x.txt"]) expect(toolNotesRefusal(scope, { path: join(dir, name), content: "# X" }))
    .toBe(`A tool note is one file \`${dir}/<name>.md\`, its name of a-z, 0-9 and - and at most 60 characters. Nothing was written.`);
  const path = join(dir, "a.md");
  for (const content of ["no heading", `# ${"x".repeat(151)}`, "####### X", "#X"])
    expect(toolNotesRefusal(scope, { path, content })).toBe(shape);
  expect(toolNotesRefusal(scope, { path, content: `# ${"x".repeat(150)}` })).toBeUndefined();
  expect(toolNotesRefusal(scope, { path: join(skillRoot, "skills/x/SKILL.md"), content: "ordinary" })).toBeUndefined();
  expect(toolNotesRefusal({ ...scope, skillRoot: undefined }, { path, content: "ordinary" })).toBeUndefined();
  expect(toolNotesRefusal(scope, { path: dir, content: "ordinary" })).toBeUndefined();
});

// Purpose: cap checks use sequential literal edits and never block an empty, shorter or body-only note.
test("refusal previews resulting list growth and permits shrinking an already oversized list", () => {
  const { scope, dir } = fixture();
  fill(dir);
  const path = join(dir, "new.md");
  const after = noteList(dir, { name: "new.md", text: "# New" }).join("\n").length;
  expect(toolNotesRefusal(scope, { path, content: "# New" })).toBe(cap(after));
  const old = join(dir, "n0.md");
  expect(toolNotesRefusal(scope, { path: old, content: "" })).toBeUndefined();
  expect(toolNotesRefusal(scope, { path: old, content: "# Short" })).toBeUndefined();
  expect(toolNotesRefusal(scope, { path: old, edits: [{ oldText: "body", newText: "longer body" }] })).toBeUndefined();
  expect(toolNotesRefusal(scope, { path: old, edits: [{ oldText: "x", newText: "xx" }], replaceAll: true })).toBe(shape);
  expect(toolNotesRefusal(scope, { path: old, edits: [{ oldText: "x", newText: "" }], replaceAll: true })).toBe(shape);
  expect(toolNotesRefusal(scope, { path: old, edits: [{ oldText: "absent", newText: "grow" }] })).toBeUndefined();
  writeFileSync(old, "# AB\nAB");
  const edits = [{ oldText: "AB", newText: "$&" }, { oldText: "$&", newText: "x".repeat(151) }];
  expect(toolNotesRefusal(scope, { path: old, edits })).toBe(shape);
  expect(toolNotesRefusal(scope, { path: old, edits: [{ oldText: "AB", newText: "A" }], replaceAll: true })).toBeUndefined();
});

// Purpose: realpath aliases and cwd-relative names cannot bypass the same note-shape refusal.
test("symlink and relative note names receive the real-path refusal", () => {
  const { scope, root, skillRoot, dir } = fixture();
  const alias = join(root, "alias");
  symlinkSync(dir, alias);
  expect(toolNotesRefusal(scope, { path: join(alias, "a.md"), content: "bad" })).toBe(shape);
  expect(toolNotesRefusal({ ...scope, cwd: skillRoot }, { path: "tool-notes/a.md", content: "bad" })).toBe(shape);
});

// Purpose: the old scaffold splits losslessly at only level-two headings, with stable unique slugs and an unchanged backup.
test("split preserves the preamble and all section bytes, then never splits again", () => {
  const { skillRoot, dir } = fixture(false);
  const preamble = `${TOOLS_HEADER}\n`;
  const sections = ["## First Note\ntext\n### nested\nstays\n", "## Same title\na\n", "## Same title\nb\n", "## 中文\n末尾"];
  const original = preamble + sections.join("");
  writeFileSync(join(skillRoot, RETIRED_FILE), original);
  expect(splitToolsFile(skillRoot)).toEqual({ split: 4 });
  expect(readdirSync(dir).sort()).toEqual(["first-note.md", "note.md", "same-title-2.md", "same-title.md"]);
  const names = ["first-note", "same-title", "same-title-2", "note"];
  expect(preamble + names.map((name) => readFileSync(join(dir, `${name}.md`), "utf8")).join("")).toBe(original);
  expect(existsSync(join(skillRoot, RETIRED_FILE))).toBe(false);
  expect(readFileSync(join(skillRoot, SPLIT_FILE), "utf8")).toBe(original);
  expect(splitToolsFile(skillRoot)).toBeUndefined();
});

// Purpose: unknown preambles and existing backups are untouched; a header-only file yields an empty directory.
test("split skips unrecognized/existing state and handles zero sections", () => {
  const { skillRoot, dir } = fixture(false);
  expect(splitToolsFile(skillRoot)).toBeUndefined();
  const source = join(skillRoot, RETIRED_FILE);
  writeFileSync(source, `${TOOLS_HEADER}extra\n## A\ntext`);
  expect(splitToolsFile(skillRoot)).toEqual({ skipped: "preamble" });
  expect(readdirSync(skillRoot)).toEqual([RETIRED_FILE]);
  writeFileSync(join(skillRoot, SPLIT_FILE), "existing");
  expect(splitToolsFile(skillRoot)).toEqual({ skipped: "exists" });
  expect(readFileSync(join(skillRoot, SPLIT_FILE), "utf8")).toBe("existing");
  rmSync(join(skillRoot, SPLIT_FILE));
  writeFileSync(source, TOOLS_HEADER);
  expect(splitToolsFile(skillRoot)).toEqual({ split: 0 });
  expect(readdirSync(dir)).toEqual([]);
});

// Purpose: symlinked retired files are never moved, and colliding long slugs stay within 60 characters.
test("split rejects source links and caps duplicate slugs", () => {
  const { skillRoot, root, dir } = fixture(false);
  writeFileSync(join(root, "original"), "## X\n");
  symlinkSync(join(root, "original"), join(skillRoot, RETIRED_FILE));
  expect(splitToolsFile(skillRoot)).toBeUndefined();
  rmSync(join(skillRoot, RETIRED_FILE));
  writeFileSync(join(skillRoot, RETIRED_FILE), `## ${"a".repeat(80)}\n## ${"a".repeat(80)}\n`);
  expect(splitToolsFile(skillRoot)).toEqual({ split: 2 });
  expect(readdirSync(dir).sort()).toEqual([`${"a".repeat(58)}-2.md`, `${"a".repeat(60)}.md`].sort());
});
