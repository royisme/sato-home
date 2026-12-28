// Purpose: the host-built [skills] index lists each skill-lib/skills/<slug>/SKILL.md by its front matter in name order, skips archive/, links, dotfiles and non-directories, and stays within SKILL_INDEX_CAP with an omission count (k-skillindex-1).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKILL_INDEX_CAP, skillIndex } from "./skill-index";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const newRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "ha-skill-index-"));
  roots.push(root);
  return root;
};

const skill = (root: string, slug: string, text: string, under = "skills"): string => {
  const dir = join(root, under, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), text);
  return dir;
};

const HEADER = "[skills] Skills in skill-lib/skills/ (read SKILL.md for details):";

test("a missing or empty skills directory gives no block", () => {
  const root = newRoot();
  expect(skillIndex(root)).toBeUndefined();
  mkdirSync(join(root, "skills"));
  expect(skillIndex(root)).toBeUndefined();
  // A directory with no SKILL.md is not a skill.
  mkdirSync(join(root, "skills", "empty"));
  expect(skillIndex(root)).toBeUndefined();
});

test("rows are sorted by name by code unit, and a missing name falls back to the slug", () => {
  const root = newRoot();
  skill(root, "z-slug", "---\nname: alpha\ndescription: Comes first by name.\n---\nbody\n");
  skill(root, "charlie", "---\ndescription: No name, so the slug names it.\n---\n");
  skill(root, "a-slug", "---\nname: bravo\ndescription: Second.\n---\n");
  skill(root, "plain", "No front matter at all.\n");
  expect(skillIndex(root)).toBe([
    HEADER,
    "- alpha: Comes first by name.",
    "- bravo: Second.",
    "- charlie: No name, so the slug names it.",
    "- plain: (no description)",
  ].join("\n"));
});

test("a folded, literal, quoted or multi-line description gives its first non-empty line", () => {
  const root = newRoot();
  skill(root, "folded", "---\nname: folded\ndescription: >\n\n  First folded line.\n  Second folded line.\n---\n");
  skill(root, "literal", "---\r\nname: literal\r\ndescription: |-\r\n  First literal line.\r\n  Second.\r\n---\r\n");
  skill(root, "quoted", "---\nname: \"quoted\"\ndescription: 'Quoted text: with a colon'\n---\n");
  skill(root, "multi", "---\nname: multi\ndescription: \"Starts here\n  and goes on\"\nversion: 1\n---\n");
  skill(root, "blank", "---\nname: blank\ndescription:\nversion: 2\n---\n");
  const block = skillIndex(root)!;
  expect(block.split("\n")).toEqual([
    HEADER,
    "- blank: (no description)",
    "- folded: First folded line.",
    "- literal: First literal line.",
    "- multi: Starts here",
    "- quoted: Quoted text: with a colon",
  ]);
});

test("archive/, links, dotfiles and non-directories are not listed", () => {
  const root = newRoot();
  const real = skill(root, "real", "---\nname: real\ndescription: Listed.\n---\n");
  skill(root, "old", "---\nname: old\ndescription: Archived.\n---\n", "archive");
  skill(root, ".hidden", "---\nname: hidden\ndescription: Dot.\n---\n");
  writeFileSync(join(root, "skills", "notes.md"), "not a skill\n");
  symlinkSync(real, join(root, "skills", "linked-dir"));
  const outside = newRoot();
  writeFileSync(join(outside, "SKILL.md"), "---\nname: linked-file\ndescription: Through a link.\n---\n");
  mkdirSync(join(root, "skills", "linked-file"));
  symlinkSync(join(outside, "SKILL.md"), join(root, "skills", "linked-file", "SKILL.md"));
  expect(skillIndex(root)).toBe(`${HEADER}\n- real: Listed.`);
});

test("a long description is cut at a word, and the block stays within the cap with the omitted count", () => {
  const root = newRoot();
  skill(root, "long", `---\nname: long\ndescription: ${"word ".repeat(80)}\n---\n`);
  const row = skillIndex(root)!.split("\n")[1]!;
  expect(row.startsWith("- long: word word")).toBe(true);
  expect(row.endsWith("word...")).toBe(true);
  expect([...row.slice("- long: ".length)].length).toBeLessThanOrEqual(160);

  const many = newRoot();
  for (let i = 0; i < 40; i++) {
    const n = String(i).padStart(2, "0");
    skill(many, `s${n}`, `---\nname: skill-${n}\ndescription: ${"x".repeat(100)}\n---\n`);
  }
  const block = skillIndex(many)!;
  expect(block.length).toBeLessThanOrEqual(SKILL_INDEX_CAP);
  const lines = block.split("\n");
  const rows = lines.filter((line) => line.startsWith("- "));
  expect(rows[0]!.startsWith("- skill-00:")).toBe(true);
  expect(lines.at(-1)).toBe(`... and ${40 - rows.length} more in skill-lib/skills/`);
  expect(rows.length).toBeLessThan(40);
});
