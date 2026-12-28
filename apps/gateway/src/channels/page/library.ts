// Read-only library routes on the page channel (k-libread-1): the owner reads the agent's own
// routines, memory files (core files and daily/topic notes) and skills from the page, and writes
// nothing through them. No file text is logged or scrubbed: responses reach only the loopback page
// that holds the page token behind the origin check (`channels/page/gateway.ts`).
//
// Callers: `channels/page/gateway.ts` dispatches `/api/routines`, `/api/memory`, `/api/memory/...`,
// `/api/skills` and `/api/skills/...` here behind the token and origin checks; `wiring/channels.ts`
// builds the door beside the bots door. A test passes a temporary persona directory, a temporary
// skill root, a fake routines `list` and a fixed time zone.

import { lstatSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { noteFiles, readMemory } from "../../agent/memory";
import type { Threads } from "../../coordinator/threads";
import { localDateTime } from "../../reach/reminders";
import type { Routines } from "../../reach/routines";

/** Every response of these routes is uncacheable: the page re-reads live agent files on each open. */
const NO_STORE = { "cache-control": "no-store" };

/** Character cap for a page read of a memory file or skill file (k-libread-1): whole files without unbounded payloads. */
export const LIBRARY_READ_CAP = 200_000;

/** The core memory files in home/, in display order (k-libread-1); SOUL.md and IDENTITY.md are persona, not memory. */
const CORE_MEMORY_FILES = ["USER.md", "MEMORY.md", "OPEN.md"] as const;

/** Core memory names as a lookup set for O(1) validation on single-file reads. */
const CORE_MEMORY_SET = new Set<string>(CORE_MEMORY_FILES);

/** The old index file name excluded from note reads, matching `agent/memory.ts`. */
const INDEX_NAME = "INDEX.md";

/** The skill file name expected inside `<skillRoot>/skills/<slug>/`. */
const SKILL_FILE = "SKILL.md";

/** A skill directory slug: letters, digits, dots, underscores and hyphens; must not match `/`, `\`, spaces, NUL or empty strings. */
const SKILL_SLUG = /^[A-Za-z0-9._-]+$/;

/** YAML block-scalar indicators whose indented continuation lines form the description text. */
const BLOCK_SCALARS = new Set([">", "|", ">-", "|-"]);

/** A line with leading indentation (space or tab); must not match unindented keys or empty lines. */
const INDENTED_LINE = /^[ \t]/;

/**
 * A space key (`thread:id:<n>`): must not match a thread name, a fixed conversation or an id with
 * no digits. What `?conv=` accepts and what a bound routine's `conv` reads as (evo-c1).
 */
const SPACE_CONV = /^thread:id:(\d+)$/;

/** What the library door needs: optional routine listing, the persona directory, the skill library root and the owner's time zone. */
export type LibraryDeps = {
  routines?: Pick<Routines, "list">;
  /** Space names by key, read live so a rename shows at once (evo-c1); absent, no `space` is stated. */
  threads?: Pick<Threads, "nameOf">;
  personaDir: string;
  skillRoot: string;
  timeZone: string;
};

/** Display-only split of a skill file into optional front matter, body and extracted description. */
export type SkillFront = {
  front: string | null;
  body: string;
  description?: string;
};

export type LibraryDoor = ReturnType<typeof createLibraryDoor>;

/** `lstat` as a value: `undefined` when missing or unreadable. */
const lstatOrUndefined = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

const jsonResponse = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: NO_STORE });

const textResponse = (message: string, status: number): Response =>
  new Response(message, { status, headers: NO_STORE });

/**
 * Display-only split of a skill file (k-libread-1): refuses and validates nothing, keeping
 * `agent/skill-loop.ts`'s rule that the host owns no skill parser or validator. Normalizes CRLF to
 * LF before splitting so CRLF and LF files split identically.
 */
export function frontOf(text: string): SkillFront {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0] !== "---") return { front: null, body: normalized };
  const close = lines.indexOf("---", 1);
  if (close < 0) return { front: null, body: normalized };
  const frontLines = lines.slice(1, close);
  const front = frontLines.join("\n");
  const body = lines.slice(close + 1).join("\n");
  const description = descriptionOf(frontLines);
  return { front, body, ...(description === undefined ? {} : { description }) };
}

/** First `description:` line in front matter, supporting folded/literal block scalars (`>`, `|`, `>-`, `|-`). */
function descriptionOf(frontLines: readonly string[]): string | undefined {
  const index = frontLines.findIndex((line) => line.startsWith("description:"));
  if (index < 0) return undefined;
  const rest = frontLines[index]!.slice("description:".length).trim();
  if (!BLOCK_SCALARS.has(rest)) return rest === "" ? undefined : rest;
  const parts: string[] = [];
  for (let i = index + 1; i < frontLines.length; i++) {
    const line = frontLines[i]!;
    if (line.trim() === "") continue;
    if (!INDENTED_LINE.test(line)) break;
    parts.push(line.trim());
  }
  const joined = parts.join(" ");
  return joined === "" ? undefined : joined;
}

/** Build the read-only door over the agent's routines, memory files and skill library. */
export function createLibraryDoor(deps: LibraryDeps) {
  const memoryDir = join(deps.personaDir, "memory");
  const skillsDir = join(deps.skillRoot, "skills");

  /** The space a bound routine belongs to, resolved live from `ha_threads` (rename-safe, evo-c1). */
  const spaceOf = (conv: string | undefined): { id: number; conv: string; name: string } | undefined => {
    if (conv === undefined || deps.threads === undefined) return undefined;
    const match = SPACE_CONV.exec(conv);
    const name = match === null ? undefined : deps.threads.nameOf(conv);
    return match === null || name === undefined ? undefined : { id: Number(match[1]), conv, name };
  };

  /**
   * Pending routines in store order, each annotated with `due` in the owner's time zone, its
   * `revision`, and — for a space-bound routine — its live `space` and verbatim `reason` (evo-c1).
   * `conv` filters to one space's routines; omitted, every routine is listed as before. Read-only:
   * no write route exists here (D7 = a).
   */
  const listRoutines = async (conv?: string): Promise<Response> => {
    if (deps.routines === undefined) return textResponse("no routines", 404);
    if (conv !== undefined && !SPACE_CONV.test(conv)) return textResponse("invalid conv", 400);
    const rows = await deps.routines.list();
    const routines = rows
      .filter((row) => conv === undefined || row.conv === conv)
      .map((row) => {
        const space = spaceOf(row.conv);
        return {
          id: row.id,
          ...(row.title === undefined ? {} : { title: row.title }),
          text: row.text,
          dueAt: row.dueAt,
          due: localDateTime(row.dueAt, deps.timeZone),
          repeat: row.repeat,
          ...(row.repeatTime === undefined ? {} : { repeatTime: row.repeatTime }),
          ...(row.repeatWeekday === undefined ? {} : { repeatWeekday: row.repeatWeekday }),
          enabled: row.enabled,
          revision: row.planRevision ?? 0,
          ...(row.reason === undefined || row.reason === "" ? {} : { reason: row.reason }),
          ...(space === undefined ? {} : { space }),
        };
      });
    return jsonResponse({ timeZone: deps.timeZone, routines });
  };

  /** Core memory files in fixed order plus daily/topic notes in `noteFiles` order (newest first). */
  const listMemory = (): Response => {
    const core = CORE_MEMORY_FILES.flatMap((name) => {
      const stat = lstatOrUndefined(join(deps.personaDir, name));
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return [];
      return [{ path: name, bytes: stat.size, changedAt: stat.mtimeMs }];
    });
    const notes = lstatOrUndefined(memoryDir)?.isSymbolicLink() === true
      ? []
      : noteFiles(memoryDir).flatMap((entry) => {
          const stat = lstatOrUndefined(entry.path);
          if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return [];
          return [{ path: `memory/${entry.name}`, bytes: stat.size, changedAt: stat.mtimeMs }];
        });
    return jsonResponse({ core, notes });
  };

  /** One core memory file or note, read through `readMemory` with `LIBRARY_READ_CAP`. */
  const readMemoryFile = (path: string): Response => {
    let dir: string;
    let name: string;
    if (CORE_MEMORY_SET.has(path)) {
      dir = deps.personaDir;
      name = path;
    } else if (path.startsWith("memory/")) {
      const noteName = path.slice("memory/".length);
      if (
        lstatOrUndefined(memoryDir)?.isSymbolicLink() === true
        || noteName !== noteName.trim()
        || noteName === INDEX_NAME
      ) {
        return textResponse("not a memory file", 404);
      }
      dir = memoryDir;
      name = noteName;
    } else {
      return textResponse("not a memory file", 404);
    }
    const result = readMemory(dir, name, LIBRARY_READ_CAP);
    if (!result.read) return textResponse(result.message, 404);
    const stat = lstatOrUndefined(join(dir, result.file));
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
      return textResponse("not a memory file", 404);
    }
    return jsonResponse({ path, text: result.text, truncated: result.truncated, changedAt: stat.mtimeMs, bytes: stat.size });
  };

  /** Plain skill directories under `<skillRoot>/skills/` that hold a plain `SKILL.md`, sorted by slug code units. */
  const listSkills = (): Response => {
    const dirStat = lstatOrUndefined(skillsDir);
    if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return jsonResponse({ skills: [] });
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(skillsDir, { withFileTypes: true, encoding: "utf8" });
    } catch {
      return jsonResponse({ skills: [] });
    }
    const skills: { slug: string; description?: string; bytes: number; changedAt: number }[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const skillPath = join(skillsDir, entry.name, SKILL_FILE);
      const stat = lstatOrUndefined(skillPath);
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue;
      let raw: string;
      try {
        raw = readFileSync(skillPath, "utf8");
      } catch {
        continue;
      }
      const text = raw.length <= LIBRARY_READ_CAP ? raw : raw.slice(0, LIBRARY_READ_CAP);
      const { description } = frontOf(text);
      skills.push({
        slug: entry.name,
        ...(description === undefined ? {} : { description }),
        bytes: stat.size,
        changedAt: stat.mtimeMs,
      });
    }
    skills.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    return jsonResponse({ skills });
  };

  /** One skill's `SKILL.md`, capped at `LIBRARY_READ_CAP` and split with `frontOf`. */
  const readSkill = (slug: string): Response => {
    if (!SKILL_SLUG.test(slug) || slug === "." || slug === "..") {
      return textResponse("no such skill", 404);
    }
    const rootStat = lstatOrUndefined(skillsDir);
    if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return textResponse("no such skill", 404);
    }
    const dirPath = join(skillsDir, slug);
    const dirStat = lstatOrUndefined(dirPath);
    if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return textResponse("no such skill", 404);
    }
    const filePath = join(dirPath, SKILL_FILE);
    const fileStat = lstatOrUndefined(filePath);
    if (fileStat === undefined || fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return textResponse("no such skill", 404);
    }
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      return textResponse("no such skill", 404);
    }
    const truncated = raw.length > LIBRARY_READ_CAP;
    const text = truncated ? raw.slice(0, LIBRARY_READ_CAP) : raw;
    const { front, body, description } = frontOf(text);
    return jsonResponse({
      slug,
      ...(description === undefined ? {} : { description }),
      front,
      body,
      truncated,
      changedAt: fileStat.mtimeMs,
    });
  };

  return {
    routines: listRoutines,
    memory: listMemory,
    memoryFile: readMemoryFile,
    skills: listSkills,
    skill: readSkill,
  };
}

/**
 * One `/api/routines`, `/api/memory...` or `/api/skills...` request, after the page's token and
 * origin checks in `gateway.ts`: read-only GET routes over the door, `404` without a door or for
 * any other method/path.
 */
export async function handleLibraryRequest(
  request: Request,
  url: URL,
  door: LibraryDoor | undefined,
): Promise<Response> {
  if (door === undefined) return textResponse("no library door", 404);
  if (request.method !== "GET") return textResponse("not found", 404);
  if (url.pathname === "/api/routines") return door.routines(url.searchParams.get("conv") ?? undefined);
  if (url.pathname === "/api/memory") return door.memory();
  if (url.pathname.startsWith("/api/memory/")) {
    let path: string;
    try {
      path = decodeURIComponent(url.pathname.slice("/api/memory/".length));
    } catch {
      return textResponse("the memory path is not URL-encoded", 400);
    }
    return door.memoryFile(path);
  }
  if (url.pathname === "/api/skills") return door.skills();
  if (url.pathname.startsWith("/api/skills/")) {
    let slug: string;
    try {
      slug = decodeURIComponent(url.pathname.slice("/api/skills/".length));
    } catch {
      return textResponse("the skill slug is not URL-encoded", 400);
    }
    return door.skill(slug);
  }
  return textResponse("not found", 404);
}
