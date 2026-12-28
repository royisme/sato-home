// Purpose: skill_read opens a skill by slug or front-matter name, lists and reads its other files, refuses traversal, dotfiles, key files and links that leave the skill, scrubs secrets, cuts long files, and lists the skills on a miss (k-almatools-1).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "./conversation-fixture";
import { createSkillRead, SKILL_READ_CHARS } from "./skill-read";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const api = {} as ToolExecutionApi; // The read uses no call state.
const SECRET = "fake-secret-value-" + "0987654321";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "ha-skill-read-"));
  roots.push(root);
  const dir = join(root, "skills", "web-dl");
  mkdirSync(join(dir, "references"), { recursive: true });
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: Web Download\ndescription: fetch files\n---\nUse curl. token ${SECRET}\n`);
  writeFileSync(join(dir, "references", "api.md"), "# API\nGET /x\n");
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
  writeFileSync(join(dir, ".env"), "KEY=1\n");
  writeFileSync(join(dir, "keys.json"), "{}\n");
  writeFileSync(join(dir, "node_modules", "x.js"), "\n");
  writeFileSync(join(root, "outside.md"), "outside text\n");
  symlinkSync(join(root, "outside.md"), join(dir, "escape.md"));
  const tool = createSkillRead({ skillRoot: root, envValues: () => [SECRET] });
  const read = async (args: { name: string; file?: string }) => outputText(await tool.execute(args, api, BACKGROUND_CONTEXT));
  return { root, dir, read };
}

test("a skill reads by slug and by front-matter name, scrubbed, with its other files listed", async () => {
  const s = setup();
  const bySlug = await s.read({ name: "web-dl" });
  expect(bySlug).toBe("skill-lib/skills/web-dl/SKILL.md:\n---\nname: Web Download\ndescription: fetch files\n---\nUse curl. token [secret]\n\n"
    + "Other files in this skill:\n- references/api.md\n- run.sh");
  expect(await s.read({ name: "web download" })).toBe(bySlug);
});

test("an accompanying file reads inside the skill", async () => {
  const s = setup();
  expect(await s.read({ name: "web-dl", file: "references/api.md" })).toBe("skill-lib/skills/web-dl/references/api.md:\n# API\nGET /x\n");
  expect(await s.read({ name: "web-dl", file: "missing.md" })).toBe("No file missing.md in skill web-dl.");
});

test("traversal, dotfiles, key files, absolute paths and links that leave the skill are refused", async () => {
  const s = setup();
  for (const file of ["../../outside.md", ".env", "keys.json", "references/../../x", join(s.root, "outside.md")]) {
    expect(await s.read({ name: "web-dl", file })).toStartWith("refused:");
  }
  expect(await s.read({ name: "web-dl", file: "escape.md" })).toBe("refused: escape.md leaves the skill's directory.");
  expect(await s.read({ name: "web-dl", file: "references" })).toBe("refused: references is not a file.");
});

test("a long file is cut with a note", async () => {
  const s = setup();
  writeFileSync(join(s.dir, "big.md"), "x".repeat(SKILL_READ_CHARS + 500));
  const out = await s.read({ name: "web-dl", file: "big.md" });
  expect(out).toContain(`[cut: the file is longer; this shows its first ${SKILL_READ_CHARS} characters]`);
  expect(out.length).toBeLessThan(SKILL_READ_CHARS + 200);
});

test("an unknown skill lists the skills there, and an empty library says none", async () => {
  const s = setup();
  expect(await s.read({ name: "nope" })).toBe("No skill named nope. Your skills: Web Download.");
  const empty = mkdtempSync(join(tmpdir(), "ha-skill-read-"));
  roots.push(empty);
  const tool = createSkillRead({ skillRoot: empty });
  expect(outputText(await tool.execute({ name: "x" }, api, BACKGROUND_CONTEXT))).toBe("No skill named x. Your skills: none.");
});
