// What the run directory's one layout move proves (k-rundir-1): `persona/` becomes `home/` and its old
// name stays a link to it, a stale `home/` is set aside as `home-old/`, nothing moves on a fresh
// directory, after the move, when `home-old/` exists or when `persona` is already a link, and
// `personaDirOf` names the directory the host reads in each of those states. Also (k-rundir-2) the work
// directory of a conversation: `workspace/` for the four, `workspace/<name>/` for a thread, each made
// when absent, and (d-taskpaths-1) the task rows that still name a thread folder the move left behind
// follow it, so their files are found again. Real directories in a temp directory only; no test reaches a real run directory.

import { afterEach, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { homeDirOf, liveTaskDirs, migrateLayout, moveThreadFolders, personaDirOf, repointMovedTasks, workDirOf } from "./layout";
import { openDb } from "../db/open";
import type { Stage } from "../ops/log";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A run directory of its own per test, so every entry under it is one this file made. */
const runDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "homeagent-layout-"));
  dirs.push(dir);
  return dir;
};

/** Makes a real directory — never a link, which a rename would silently lose — and returns its path. */
const realDir = (root: string, path: string) => {
  const dir = join(root, path);
  mkdirSync(dir, { recursive: true });
  const stat = lstatSync(dir);
  if (stat.isDirectory() !== true || stat.isSymbolicLink()) throw new Error(`${path} is not a real directory`);
  return dir;
};

const put = (root: string, path: string, text: string) => {
  realDir(root, dirname(path));
  writeFileSync(join(root, path), text);
};

/** The stage lines the move logged, in order. */
const recorder = () => {
  const lines: { stage: string; fields: Record<string, unknown> }[] = [];
  const stage: Stage = (name, fields = {}) => {
    lines.push({ stage: name, fields });
  };
  return { lines, stage };
};

test("a fresh run directory is left as it is, and the persona is read from home/", () => {
  const run = runDir();
  const { lines, stage } = recorder();
  migrateLayout(run, stage);
  expect(readdirSync(run)).toEqual([]);
  expect(lines).toEqual([]);
  expect(homeDirOf(run)).toBe(join(run, "home"));
  expect(personaDirOf(run)).toBe(join(run, "home"));
});

test("the owner's layout: persona/ becomes home/, the stale home/ becomes home-old/, persona stays a link", () => {
  const run = runDir();
  put(run, "persona/SOUL.md", "# live soul\n");
  put(run, "persona/threads/t.md", "a thread's own text\n");
  put(run, "home/SOUL.md", "# February soul\n");
  const { lines, stage } = recorder();
  migrateLayout(run, stage);

  expect(readFileSync(join(run, "home", "SOUL.md"), "utf8")).toBe("# live soul\n");
  expect(readFileSync(join(run, "home", "threads", "t.md"), "utf8")).toBe("a thread's own text\n");
  expect(readFileSync(join(run, "home-old", "SOUL.md"), "utf8")).toBe("# February soul\n");
  expect(lstatSync(join(run, "persona")).isSymbolicLink()).toBe(true);
  expect(readlinkSync(join(run, "persona"))).toBe("home");
  expect(readFileSync(join(run, "persona", "SOUL.md"), "utf8")).toBe("# live soul\n");
  expect(lines).toEqual([{ stage: "layout_moved", fields: { home: "home", oldHome: "home-old" } }]);
  expect(personaDirOf(run)).toBe(join(run, "home"));
  // Nothing else appeared: the move renames and leaves a link, it copies nothing.
  expect(readdirSync(run).sort()).toEqual(["home", "home-old", "persona"]);
});

test("persona/ with no home/ moves, and layout_moved names no oldHome", () => {
  const run = runDir();
  put(run, "persona/SOUL.md", "# live soul\n");
  const { lines, stage } = recorder();
  migrateLayout(run, stage);

  expect(readFileSync(join(run, "home", "SOUL.md"), "utf8")).toBe("# live soul\n");
  expect(lstatSync(join(run, "home-old"), { throwIfNoEntry: false })).toBeUndefined();
  expect(readlinkSync(join(run, "persona"))).toBe("home");
  expect(lines).toEqual([{ stage: "layout_moved", fields: { home: "home" } }]);
  expect(personaDirOf(run)).toBe(join(run, "home"));
});

test("a second start after the move changes nothing and logs nothing", () => {
  const run = runDir();
  put(run, "persona/SOUL.md", "# live soul\n");
  put(run, "home/SOUL.md", "# February soul\n");
  migrateLayout(run, recorder().stage);

  const entries = readdirSync(run).sort();
  const { lines, stage } = recorder();
  migrateLayout(run, stage);

  expect(lines).toEqual([]);
  expect(readdirSync(run).sort()).toEqual(entries);
  expect(readlinkSync(join(run, "persona"))).toBe("home");
  expect(readFileSync(join(run, "home", "SOUL.md"), "utf8")).toBe("# live soul\n");
  expect(readFileSync(join(run, "home-old", "SOUL.md"), "utf8")).toBe("# February soul\n");
  expect(personaDirOf(run)).toBe(join(run, "home"));
});

test("an existing home-old/ moves nothing, logs layout_conflict, and the persona is read from persona/", () => {
  const run = runDir();
  put(run, "persona/SOUL.md", "# live soul\n");
  put(run, "home/SOUL.md", "# February soul\n");
  put(run, "home-old/SOUL.md", "# an older soul\n");
  const { lines, stage } = recorder();
  migrateLayout(run, stage);

  expect(lines).toEqual([{ stage: "layout_conflict", fields: { reason: "home-old exists" } }]);
  expect(readdirSync(run).sort()).toEqual(["home", "home-old", "persona"]);
  expect(lstatSync(join(run, "persona")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(run, "persona", "SOUL.md"), "utf8")).toBe("# live soul\n");
  expect(readFileSync(join(run, "home", "SOUL.md"), "utf8")).toBe("# February soul\n");
  expect(readFileSync(join(run, "home-old", "SOUL.md"), "utf8")).toBe("# an older soul\n");
  expect(personaDirOf(run)).toBe(join(run, "persona"));
});

test("a persona that is already a link moves nothing and logs nothing", () => {
  const run = runDir();
  put(run, "home/SOUL.md", "# live soul\n");
  symlinkSync("home", join(run, "persona"));
  const { lines, stage } = recorder();
  migrateLayout(run, stage);

  expect(lines).toEqual([]);
  expect(readlinkSync(join(run, "persona"))).toBe("home");
  expect(readdirSync(run).sort()).toEqual(["home", "persona"]);
  expect(personaDirOf(run)).toBe(join(run, "home"));
});

test("each conversation's work directory is workspace/ or its thread's own, made when absent (k-rundir-2)", () => {
  // Purpose: prove workDirOf names the default work directory of a conversation and makes it.
  const run = runDir();
  expect(readdirSync(run)).toEqual([]);
  // A fixed conversation has no thread name (`threads.nameOf` gives undefined).
  const dir = workDirOf(run, undefined);
  expect(dir).toBe(join(run, "workspace"));
  expect(lstatSync(dir).isDirectory()).toBe(true);
  // A thread's name, from the thread index (k-spaceid-1); the directory does not exist before the call.
  expect(lstatSync(join(run, "threads"), { throwIfNoEntry: false })).toBeUndefined();
  const thread = workDirOf(run, "法语");
  expect(thread).toBe(join(run, "workspace", "法语"));
  expect(lstatSync(thread).isDirectory()).toBe(true);
  // Nothing else appears: workspace, and no file.
  expect(readdirSync(run).sort()).toEqual(["workspace"]);
  expect(readdirSync(join(run, "workspace"))).toEqual(["法语"]);
});

test("a thread's folder header selects an existing pursuit folder", () => {
  // Purpose: prove workDirOf reads the persona's folder header, without making threads/.
  const run = runDir();
  put(run, "home/threads/法语.md", "folder: tcf-french\nbody");
  expect(workDirOf(run, "法语")).toBe(join(run, "workspace", "tcf-french"));
  expect(readdirSync(run).sort()).toEqual(["home", "workspace"]);
});

test("thread folders move without changing bytes, but conflicts, live tasks and links stay", () => {
  // Purpose: prove the move preserves owner data and never follows a symlink outside the run directory.
  const run = runDir();
  const outside = runDir();
  put(run, "threads/a/note", "same bytes\n");
  put(run, "threads/b/note", "old b");
  put(run, "workspace/b/note", "new b");
  put(run, "threads/c/note", "live c");
  put(outside, "note", "outside");
  symlinkSync(outside, join(run, "threads/l"));
  put(run, "threads/file", "not a directory");
  const { lines, stage } = recorder();
  const inUse = (dir: string) => dir === join(run, "threads/c");
  moveThreadFolders(run, stage, inUse);
  expect(readFileSync(join(run, "workspace/a/note"), "utf8")).toBe("same bytes\n");
  expect(readdirSync(join(run, "threads")).sort()).toEqual(["b", "c", "file", "l"]);
  expect(readFileSync(join(run, "threads/b/note"), "utf8")).toBe("old b");
  expect(readFileSync(join(run, "workspace/b/note"), "utf8")).toBe("new b");
  expect(readFileSync(join(run, "threads/c/note"), "utf8")).toBe("live c");
  expect(lstatSync(join(run, "threads/l")).isSymbolicLink()).toBe(true);
  expect(readdirSync(outside)).toEqual(["note"]);
  expect(readFileSync(join(outside, "note"), "utf8")).toBe("outside");
  expect(lines.sort((a, b) => String(a.fields.name).localeCompare(String(b.fields.name)))).toEqual([
    { stage: "thread_folder_moved", fields: { name: "a" } },
    { stage: "thread_folder_kept", fields: { name: "b", reason: "exists" } },
    { stage: "thread_folder_kept", fields: { name: "c", reason: "in_use" } },
  ]);
  lines.length = 0;
  moveThreadFolders(run, stage, inUse);
  expect(lines.sort((a, b) => String(a.fields.name).localeCompare(String(b.fields.name)))).toEqual([
    { stage: "thread_folder_kept", fields: { name: "b", reason: "exists" } },
    { stage: "thread_folder_kept", fields: { name: "c", reason: "in_use" } },
  ]);
  expect(readdirSync(join(run, "workspace")).sort()).toEqual(["a", "b"]);
  expect(readFileSync(join(run, "workspace/a/note"), "utf8")).toBe("same bytes\n");
});

test("an emptied threads directory is removed, and absent or non-directory threads logs nothing", () => {
  // Purpose: prove a completed move is idempotent and a fresh startup needs no threads directory.
  const run = runDir();
  put(run, "threads/a/note", "a");
  const { lines, stage } = recorder();
  moveThreadFolders(run, stage, () => false);
  expect(lstatSync(join(run, "threads"), { throwIfNoEntry: false })).toBeUndefined();
  lines.length = 0;
  expect(() => moveThreadFolders(run, stage, () => false)).not.toThrow();
  expect(lines).toEqual([]);
  put(run, "threads", "file");
  moveThreadFolders(run, stage, () => false);
  expect(lines).toEqual([]);
  rmSync(join(run, "threads"));
  symlinkSync(join(run, "workspace"), join(run, "threads"));
  moveThreadFolders(run, stage, () => false);
  expect(lines).toEqual([]);
});

test("a blocked workspace logs failures and leaves every source intact without throwing", () => {
  // Purpose: prove filesystem failures do not stop startup or skip later entries.
  const run = runDir();
  put(run, "threads/a/note", "a");
  put(run, "threads/b/note", "b");
  put(run, "workspace", "blocked");
  const { lines, stage } = recorder();
  expect(() => moveThreadFolders(run, stage, () => false)).not.toThrow();
  expect(lines.map(({ stage, fields }) => [stage, fields.name]).sort()).toEqual([
    ["thread_folder_failed", "a"], ["thread_folder_failed", "b"],
  ]);
  expect(lines.every(({ fields }) => typeof fields.message === "string")).toBe(true);
  expect(readFileSync(join(run, "threads/a/note"), "utf8")).toBe("a");
  expect(readFileSync(join(run, "threads/b/note"), "utf8")).toBe("b");
});

test("liveTaskDirs selects only unfinished tasks and falls back to the created cwd before launch", async () => {
  // Purpose: prove the real query against the migrated schema, not a fake database's answer.
  const db = await openDb(":memory:");
  try {
    for (const [id, state, path] of [
      ["running", "running", "/run/threads/a"],
      ["ended", "completed", "/run/threads/b"],
      ["queued", "queued", null],
      ["empty", "queued", null],
    ]) {
      await db.database.run(`INSERT INTO ha_tasks
        (id, project, request_key, objective, constraints, acceptance, state, worktree_path, created_at)
        VALUES (?, 'p', ?, 'test', '[]', '[]', ?, ?, 0)`, id!, id!, state!, path ?? null);
    }
    for (const [task, cwd] of [["running", "/ignored"], ["ended", "/also-ignored"], ["queued", "/run/threads/c"]]) {
      await db.database.run(`INSERT INTO ha_task_events (task, seq, kind, payload, created_at)
        VALUES (?, 1, 'created', ?, 0)`, task!, JSON.stringify({ cwd }));
    }
    expect((await liveTaskDirs(db.database)).sort()).toEqual(["/run/threads/a", "/run/threads/c"]);
  } finally {
    await db.close();
  }
});

test("a task row that names a thread folder the move left behind follows it, and no other row changes (d-taskpaths-1)", async () => {
  // Purpose: prove repointMovedTasks changes only a row whose old path is gone and whose moved folder is there.
  const run = runDir();
  put(run, "workspace/闲聊/out/a.txt", "hello\n");
  realDir(run, "threads/kept");
  const db = await openDb(":memory:");
  try {
    for (const [id, path] of [
      ["moved", "threads/闲聊"],
      ["moved-inside", "threads/闲聊/out"],
      ["kept", "threads/kept"],
      ["gone", "threads/gone"],
      ["workspace", "workspace"],
      ["none", null],
    ] as const) {
      await db.database.run(`INSERT INTO ha_tasks
        (id, project, request_key, objective, constraints, acceptance, state, worktree_path, created_at)
        VALUES (?, 'p', ?, 'test', '[]', '[]', 'completed', ?, 0)`, id, id, path === null ? null : join(run, path));
    }
    const paths = async () => (await db.database.all<{ id: string; worktree_path: string | null }>(
      "SELECT id, worktree_path FROM ha_tasks ORDER BY id",
    )).map(({ id, worktree_path }) => [id, worktree_path]);
    const listing = () => readdirSync(run, { recursive: true }).sort();
    const before = listing();
    const { lines, stage } = recorder();
    await repointMovedTasks(db.database, run, stage);

    expect(lines).toEqual([{ stage: "task_paths_repointed", fields: { count: 2 } }]);
    expect(await paths()).toEqual([
      ["gone", join(run, "threads", "gone")],
      ["kept", join(run, "threads", "kept")],
      ["moved", join(run, "workspace", "闲聊")],
      ["moved-inside", join(run, "workspace", "闲聊", "out")],
      ["none", null],
      ["workspace", join(run, "workspace")],
    ]);
    // It writes no file and makes no directory.
    expect(listing()).toEqual(before);

    lines.length = 0;
    await repointMovedTasks(db.database, run, stage);
    expect(lines).toEqual([]);
    expect(listing()).toEqual(before);
    expect((await paths()).find(([id]) => id === "moved")).toEqual(["moved", join(run, "workspace", "闲聊")]);
  } finally {
    await db.close();
  }
});

test("a thread folder whose name holds _ or % follows the move too (d-taskpaths-1)", async () => {
  // Purpose: prove the old path is matched as text, not as a SQL LIKE pattern.
  const run = runDir();
  put(run, "workspace/a_%b/note", "an odd name\n");
  const db = await openDb(":memory:");
  try {
    await db.database.run(`INSERT INTO ha_tasks
      (id, project, request_key, objective, constraints, acceptance, state, worktree_path, created_at)
      VALUES ('odd', 'p', 'odd', 'test', '[]', '[]', 'completed', ?, 0)`, join(run, "threads", "a_%b"));
    const { lines, stage } = recorder();
    await repointMovedTasks(db.database, run, stage);
    expect(await db.database.get("SELECT worktree_path FROM ha_tasks WHERE id = 'odd'")).toEqual({
      worktree_path: join(run, "workspace", "a_%b"),
    });
    expect(lines).toEqual([{ stage: "task_paths_repointed", fields: { count: 1 } }]);
  } finally {
    await db.close();
  }
});
