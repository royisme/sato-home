// `skill_read` (k-almatools-1): the agent reads one skill of its own library, `<skillRoot>/skills/<slug>/SKILL.md`,
// or one file beside it, so a skill named in the `[skills]` index (`agent/skill-index.ts`) can be opened in full.
// The host only delivers the file asked for; it ranks, filters and recommends no skill (K2/K3). Reads stay
// inside the skill's own directory: no `..`, no dotfile, no key-shaped file, no link that leaves it.
// Every answer is scrubbed of secrets (K12).
//
// Caller: `wiring/tasks.ts`, which registers it in `homeagent-tools`. A test passes a temporary skill root
// and its own secret values.

import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { isSensitiveName } from "../controller/brain-search-tools";
import { scrubSecrets } from "./memory";
import { skillEntry } from "./skill-index";

/** The most characters one read returns; a longer file is cut with a note. */
export const SKILL_READ_CHARS = 24_000;
/** The most skill names a miss lists. */
export const SKILL_NAMES_MAX = 40;
/** The most accompanying files listed under a SKILL.md. */
export const SKILL_FILES_MAX = 30;
/** Bytes read from a file: four per character covers any UTF-8 text of `SKILL_READ_CHARS` characters. */
const READ_BYTES = SKILL_READ_CHARS * 4;
/** Directory entries walked when listing a skill's files, so a huge tree costs a bounded walk. */
const WALK_MAX = 2000;
/** Directories never listed: version control and dependencies. */
const SKIP_DIRS = new Set([".git", "node_modules"]);

export const SKILL_READ_DESCRIPTION =
  "Read one skill of your library (skill-lib/skills/<slug>/SKILL.md), found by its directory slug or, case-insensitively, by the name in its front matter. With file, read that file inside the skill's directory instead (a relative path such as references/api.md or scripts/run.sh). Returns the file's text, up to 24000 characters with a note when it is longer; for SKILL.md it also lists up to 30 other files in the skill's directory. An unknown name returns the names of your skills. Paths with .., dotfiles, key or env files and links that leave the skill's directory are refused.";

export type SkillReadDeps = {
  /** The skill library root, `skill-lib/` under the run directory (`agent/skill-loop.ts` `skillLibraryRoot`). */
  skillRoot: string;
  /** The secret values to scrub, read at call time; absent: nothing is scrubbed. */
  envValues?: () => readonly string[];
};

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

const insideOf = (path: string, base: string): boolean => {
  const rel = relative(base, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** The start of a regular file as text and whether more follows; undefined for a binary file. */
const readStart = (path: string, size: number): { body: string; more: boolean } | undefined => {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(Math.min(size, READ_BYTES));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, read);
    if (bytes.includes(0)) return undefined;
    return { body: bytes.toString("utf8"), more: size > read };
  } finally {
    closeSync(fd);
  }
};

/** The relative paths of a skill's other files, sorted: no dotfile, link, key-shaped file or skipped directory. */
const filesOf = (dir: string): { files: string[]; more: boolean } => {
  const found: string[] = [];
  let walked = 0;
  const walk = (rel: string): void => {
    let entries;
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (walked++ >= WALK_MAX) return;
      if (entry.name.startsWith(".") || entry.isSymbolicLink() || isSensitiveName(entry.name)) continue;
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) walk(path);
      else if (entry.isFile() && path !== "SKILL.md") found.push(path);
    }
  };
  walk("");
  const files = found.sort();
  return { files: files.slice(0, SKILL_FILES_MAX), more: files.length > SKILL_FILES_MAX || walked > WALK_MAX };
};

export function createSkillRead(deps: SkillReadDeps) {
  const scrub = (value: string): string => (deps.envValues === undefined ? value : scrubSecrets(value, deps.envValues()));
  return defineTool({
    name: "skill_read",
    description: SKILL_READ_DESCRIPTION,
    parameters: obj({ name: str({ minLength: 1 }), file: opt(str()) }),
    replay: "safe",
    execute: async (args) => {
      const skillsDir = join(deps.skillRoot, "skills");
      let slugs: string[];
      try {
        slugs = readdirSync(skillsDir, { withFileTypes: true })
          .filter((entry) => !entry.name.startsWith(".") && entry.isDirectory())
          .map((entry) => entry.name)
          .sort();
      } catch {
        slugs = [];
      }
      const wanted = args.name.trim();
      const entries = slugs.flatMap((slug) => {
        const entry = skillEntry(skillsDir, slug);
        return entry === undefined ? [] : [{ slug, name: entry.name }];
      });
      const hit = entries.find((entry) => entry.slug === wanted)
        ?? entries.find((entry) => entry.name.toLowerCase() === wanted.toLowerCase());
      if (hit === undefined) {
        const names = entries.map((entry) => entry.name).sort();
        const listed = names.slice(0, SKILL_NAMES_MAX).join(", ");
        const rest = names.length > SKILL_NAMES_MAX ? ` and ${names.length - SKILL_NAMES_MAX} more` : "";
        return text(scrub(`No skill named ${wanted}. Your skills: ${names.length === 0 ? "none" : listed + rest}.`));
      }
      const file = (args.file ?? "").trim() || "SKILL.md";
      const parts = file.split(/[\\/]/);
      if (isAbsolute(file) || parts.some((part) => part === "" || part === "." || part === ".." || part.startsWith(".") || isSensitiveName(part))) {
        return text(`refused: ${scrub(file)} is not a plain relative path inside the skill (no .., dotfile, key or env file).`);
      }
      const skillDir = realpathSync(join(skillsDir, hit.slug));
      if (!insideOf(skillDir, realpathSync(skillsDir))) return text(`refused: skill ${hit.slug} leaves skill-lib/skills/.`);
      let real: string;
      try {
        real = realpathSync(join(skillDir, ...parts));
      } catch {
        return text(`No file ${scrub(file)} in skill ${hit.slug}.`);
      }
      if (!insideOf(real, skillDir) || isSensitiveName(basename(real))) return text(`refused: ${scrub(file)} leaves the skill's directory.`);
      const stats = statSync(real);
      if (!stats.isFile()) return text(`refused: ${scrub(file)} is not a file.`);
      const start = readStart(real, stats.size);
      if (start === undefined) return text(`refused: ${scrub(file)} is a binary file.`);
      // Scrubbed whole before it is cut, so a cut never splits a secret into a part the scrub misses.
      const clean = scrub(start.body);
      const cut = clean.length > SKILL_READ_CHARS || start.more;
      const out = [`skill-lib/skills/${hit.slug}/${file}:`, clean.slice(0, SKILL_READ_CHARS)];
      if (cut) out.push(`[cut: the file is longer; this shows its first ${Math.min(clean.length, SKILL_READ_CHARS)} characters]`);
      if (file === "SKILL.md") {
        const { files, more } = filesOf(skillDir);
        out.push(files.length === 0 ? "Other files in this skill: none." : ["Other files in this skill:", ...files.map((path) => `- ${scrub(path)}`), ...(more ? ["- ... and more"] : [])].join("\n"));
      }
      return text(out.join("\n"));
    },
  });
}
