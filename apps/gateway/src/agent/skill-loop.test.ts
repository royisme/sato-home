// The skill library's host half against real directories in a temp directory and a real sqlite for
// the task rows (r-libgit-1): the scaffold is created without git, an existing `.git` is left as it
// was, the library's `.git` is the agent's like any path in its home, and `libraryPathsOf` names the
// task's own library writes for the review gate. Only the tests themselves run git (to build an old
// library and to check the host left it alone).

import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { openDb } from "../db/open";
import { decide } from "../claude/policy";
import { buildSandboxSettings } from "../executor/sandbox";
import {
  createSkillLoop, ensureSkillLibrary, libraryPathsOf, migrateSkillLibrary, SKILL_NOTE, skillLibraryRoot,
} from "./skill-loop";
import { NOTES_DIR, RETIRED_FILE } from "./tool-notes";

const dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
/** The tests' own git: with an identity and no background gc (its maintenance lock would race the snapshot). */
const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=homeagent", "-c", "user.email=homeagent@local", "-c", "gc.auto=0", "-C", root, ...args], {
    encoding: "utf8",
  }).trim();
const put = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const skill = (name: string, description: string | undefined, body: string[]) =>
  ["---", `name: ${name}`, ...(description === undefined ? [] : [`description: ${description}`]), "---", "", ...body, ""].join("\n");

const CANARY = "skills/canary/SKILL.md";
/** A library with the canary skill in place. */
const seeded = () => {
  const root = temp("skill-lib-");
  put(root, CANARY, skill("canary", "Leave a canary when asked", ["Write canary to skill.txt."]));
  ensureSkillLibrary(root);
  return root;
};
/** The review wiring of tests whose tasks are never long enough to be reviewed. */
const noReview: Parameters<typeof createSkillLoop>[0]["review"] = {
  startExecutor: () => { throw new Error("no review expected"); },
  now: () => 0,
  sleep: async () => {},
};
/** Every file under a directory, relative paths, sorted. */
const filesOf = (dir: string): string[] =>
  (readdirSync(dir, { recursive: true }) as string[]).map((name) => String(name)).sort();

const openDatabase = async (): Promise<SqliteDatabase> => {
  const opened = await openDb(join(temp("skill-db-"), "tasks.sqlite"));
  closers.push(() => opened.close());
  return opened.database;
};
/** One task row whose events are `tool_use` calls. */
const addTask = async (
  database: SqliteDatabase, id: string, worktree: string, calls: { tool: string; input: unknown }[],
) => {
  await database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, worktree_path, created_at)
     VALUES (?, 'p', ?, 'o', '[]', '[]', 'completed', ?, 0)`,
    id, `key-${id}`, worktree,
  );
  for (const [index, call] of calls.entries()) {
    await database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, 'tool_use', ?, 0)",
      id, index + 1, JSON.stringify({ type: "tool_use", id: `call-${index}`, tool: call.tool, input: call.input }),
    );
  }
};

test("the library root and note describe native skill loading and host ownership", () => {
  expect(skillLibraryRoot("/work")).toBe("/work/skill-lib");
  const note = SKILL_NOTE("/work/skill-lib");
  expect(note).toContain("your skill library is `/work/skill-lib`");
  expect(note).toContain("`/work/skill-lib/skills/<slug>/SKILL.md`");
  expect(note).toContain("`name` and `description` in its front matter");
  expect(note).toContain("reads the whole file when it uses one");
  expect(note).toContain("The host keeps no copy or history of `/work/skill-lib`");
  expect(note).not.toContain("run git");
});

test("the host runs no git in the library: a new library has no .git and an existing one is left as it was", () => {
  const fresh = temp("skill-lib-");
  ensureSkillLibrary(fresh);
  expect(existsSync(join(fresh, ".git"))).toBe(false);

  // A library the owner or the agent already made a repo of: the host reads, changes and removes nothing in .git.
  const existing = temp("skill-lib-");
  git(existing, "init", "-q");
  put(existing, CANARY, skill("canary", "Leave a canary when asked", ["Write canary to skill.txt."]));
  git(existing, "add", "-A");
  git(existing, "commit", "-qm", "first");
  const dotGit = join(existing, ".git");
  const before = { files: filesOf(dotGit), head: readFileSync(join(dotGit, "HEAD"), "utf8") };
  ensureSkillLibrary(existing);
  expect(filesOf(dotGit)).toEqual(before.files);
  expect(readFileSync(join(dotGit, "HEAD"), "utf8")).toBe(before.head);
});

test("a fresh library holds no skill, and running ensureSkillLibrary again keeps the user's files and archive/ (r-skillseed-2)", () => {
  const root = temp("skill-lib-");
  ensureSkillLibrary(root);
  expect(readdirSync(join(root, "skills"))).toEqual([]);
  const mine = skill("canary", "Leave a canary when asked", ["Write canary to skill.txt."]);
  const old = skill("old", "An archived skill", ["Do the old thing."]);
  put(root, CANARY, mine);
  put(root, "archive/old/SKILL.md", old);
  ensureSkillLibrary(root);
  expect(readdirSync(join(root, "skills"))).toEqual(["canary"]);
  expect(readFileSync(join(root, CANARY), "utf8")).toBe(mine);
  expect(readFileSync(join(root, "archive/old/SKILL.md"), "utf8")).toBe(old);
});

test("the skill library's .git is the agent's like any path in its home", () => {
  const base = temp("skill-git-");
  const agentHome = join(base, "agent");
  const lib = join(agentHome, "skill-lib");
  mkdirSync(join(lib, ".git"), { recursive: true });
  const scope = { root: agentHome, cwd: agentHome, home: join(base, "owner"), skillRoot: lib, open: true };
  expect(decide("Write", { file_path: join(lib, ".git", "config") }, scope).decision).toBe("allow");
  expect(decide("Bash", { command: `rm -rf ${join(lib, ".git")}` }, scope).decision).not.toBe("deny");
  const settings = buildSandboxSettings(
    { cwd: agentHome, root: agentHome, env: { PATH: "/usr/bin", HOME: join(base, "owner") } },
    { allowedDomains: [] },
  );
  expect(settings.filesystem.denyWrite.find((entry) => String(entry).startsWith(lib))).toBeUndefined();
});

/** A fake owner workspace `<tmp>/Users/alice/joeyRobot`. */
const workspace = () => {
  const root = join(temp("skill-mig-"), "Users", "alice", "joeyRobot");
  mkdirSync(root, { recursive: true });
  return root;
};

test("migrateSkillLibrary renames the old library to skill-lib once, history and skills intact", () => {
  const home = workspace();
  const old = join(home, "skills");
  put(old, "skills/sample/SKILL.md", skill("sample", "Use when a sample is asked", ["Step one."]));
  git(old, "init", "-q");
  mkdirSync(join(old, "archive")); // the old layout, which only `migrateSkillLibrary` still recognises
  put(old, "skills/second/SKILL.md", skill("second", "Use when a second thing is asked", ["Do it."]));
  git(old, "add", "-A");
  git(old, "commit", "-q", "-m", "second");
  const commits = git(old, "log", "--format=%H");
  expect(migrateSkillLibrary(home)).toBe(true);
  const lib = skillLibraryRoot(home);
  expect(lib).toBe(join(home, "skill-lib"));
  expect(existsSync(old)).toBe(false);
  expect(git(lib, "log", "--format=%H")).toBe(commits);
  expect(readFileSync(join(lib, "skills", "sample", "SKILL.md"), "utf8")).toContain("Step one.");
  expect(migrateSkillLibrary(home)).toBe(false);
  ensureSkillLibrary(lib);
  expect(git(lib, "log", "--format=%H")).toBe(commits);
});

test("migrateSkillLibrary does nothing when skill-lib exists, when skills is not the library, or when neither exists", () => {
  const home = workspace();
  expect(migrateSkillLibrary(home)).toBe(false);
  expect(readdirSync(home)).toEqual([]);

  put(home, "skills/notes.txt", "not a library");
  expect(migrateSkillLibrary(home)).toBe(false);
  mkdirSync(join(home, "skills", ".git"));
  expect(migrateSkillLibrary(home)).toBe(false);
  mkdirSync(join(home, "skills", "skills"));
  expect(migrateSkillLibrary(home)).toBe(false);
  expect(existsSync(join(home, "skill-lib"))).toBe(false);
  expect(readFileSync(join(home, "skills", "notes.txt"), "utf8")).toBe("not a library");

  const both = workspace();
  mkdirSync(join(both, "skills", ".git"), { recursive: true });
  ensureSkillLibrary(join(both, "skill-lib"));
  put(both, "skill-lib/skills/kept/SKILL.md", skill("kept", "Use when kept", ["Kept."]));
  expect(migrateSkillLibrary(both)).toBe(false);
  expect(existsSync(join(both, "skills", ".git"))).toBe(true);
  expect(existsSync(join(both, "skill-lib", "skills", "kept", "SKILL.md"))).toBe(true);
});

test("ensureSkillLibrary lays out the plugin once and is idempotent", () => {
  const root = join(temp("skill-lib-"), "library");
  ensureSkillLibrary(root);
  ensureSkillLibrary(root);
  expect(JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"))).toEqual({ name: "homeagent" });
  expect(existsSync(join(root, "skills"))).toBe(true);
  expect(existsSync(join(root, "archive"))).toBe(false);
  expect(existsSync(join(root, ".git"))).toBe(false);
});

// Purpose: fresh libraries get notes, but an unsplit file remains eligible for a later split.
test("ensureSkillLibrary creates tool-notes only when no retired file exists", () => {
  const root = join(temp("skill-lib-"), "library");
  ensureSkillLibrary(root);
  expect(existsSync(join(root, NOTES_DIR))).toBe(true);
  expect(existsSync(join(root, RETIRED_FILE))).toBe(false);
  const old = temp("skill-lib-old-");
  put(old, RETIRED_FILE, "unchanged");
  ensureSkillLibrary(old);
  expect(existsSync(join(old, NOTES_DIR))).toBe(false);
  expect(readFileSync(join(old, RETIRED_FILE), "utf8")).toBe("unchanged");
});

test("libraryPathsOf returns the task's write and edit paths under the root and nothing else", async () => {
  const root = seeded();
  const worktree = temp("wt-");
  const real = realpathSync(root);
  const database = await openDatabase();
  await addTask(database, "t1", worktree, [
    { tool: "write", input: { path: join(root, CANARY) } },
    { tool: "edit", input: { path: join(root, CANARY) } },
    { tool: "write", input: { path: join(root, "skills/fresh/SKILL.md") } },
    { tool: "read", input: { path: join(root, "skills/other/SKILL.md") } },
    { tool: "write", input: { path: join(worktree, "src/a.ts") } },
    { tool: "write", input: { path: join(root, ".git/config") } },
    { tool: "write", input: { path: join(tmpdir(), "skill-elsewhere.md") } },
    { tool: "bash", input: { command: `echo x > ${join(root, "skills/bash.md")}` } },
    { tool: "write", input: {} },
  ]);
  expect((await libraryPathsOf(database, root, "t1")).sort()).toEqual([
    join(real, CANARY),
    join(real, "skills/fresh/SKILL.md"),
  ]);
});

test("libraryPathsOf also reads Claude's Write and Edit calls by file_path", async () => {
  const root = seeded();
  const worktree = temp("wt-");
  const real = realpathSync(root);
  const database = await openDatabase();
  await addTask(database, "tc", worktree, [
    { tool: "Write", input: { file_path: join(root, "skills/fresh/SKILL.md") } },
    { tool: "Edit", input: { file_path: join(root, CANARY) } },
    { tool: "Read", input: { file_path: join(root, "skills/other/SKILL.md") } },
    { tool: "Write", input: { file_path: join(root, ".git/config") } },
    { tool: "Write", input: { file_path: join(worktree, "src/a.ts") } },
  ]);
  expect((await libraryPathsOf(database, root, "tc")).sort()).toEqual([
    join(real, CANARY),
    join(real, "skills/fresh/SKILL.md"),
  ]);
});

test("afterTask with no review due runs nothing else", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "t9", temp("wt-"), [{ tool: "read", input: { path: join(root, CANARY) } }]);
  const loop = createSkillLoop({ database, root, review: noReview });

  // The task is short and wrote no skill: no review fork starts (noReview's launcher throws).
  await loop.afterTask("t9");
});
