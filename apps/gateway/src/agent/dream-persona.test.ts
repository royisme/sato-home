// Purpose: snapshots preserve core, memory and thread files for restore, skip symlinks and expire after 30 days.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSnapshots, pruneSnapshots, restoreSnapshot, snapshotPersona } from "./dream-persona";

const NIGHT = new Date(2026, 10, 5, 3, 12).getTime();
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const rig = () => {
  const root = mkdtempSync(join(tmpdir(), "dream-persona-"));
  roots.push(root);
  const persona = join(root, "persona");
  mkdirSync(join(persona, "memory"), { recursive: true });
  writeFileSync(join(persona, "MEMORY.md"), "original memory");
  writeFileSync(join(persona, "OPEN.md"), "original open");
  writeFileSync(join(persona, "memory", "topic.md"), "original topic");
  mkdirSync(join(persona, "threads"), { recursive: true });
  writeFileSync(join(persona, "threads", "french.md"), "original thread");
  return { root, persona };
};

// Purpose: restore puts snapshot contents back and rejects traversal and symlink targets.
test("restoreSnapshot restores core and topic files from a listed snapshot", () => {
  const s = rig();
  const snapshot = snapshotPersona(s.persona, NIGHT, () => {});
  expect(snapshot.files["OPEN.md"]).toBe("original open");
  expect(snapshot.files["threads/french.md"]).toBe("original thread");
  writeFileSync(join(s.persona, "MEMORY.md"), "changed");
  expect(listSnapshots(s.persona)).toEqual([snapshot.snapshot]);
  expect(restoreSnapshot(s.persona, snapshot.snapshot).restored).toEqual([
    "MEMORY.md",
    "OPEN.md",
    "memory/topic.md",
    "threads/french.md",
  ]);
  expect(readFileSync(join(s.persona, "MEMORY.md"), "utf8")).toBe("original memory");
  expect(() => restoreSnapshot(s.persona, "../persona")).toThrow("not a snapshot name");
  rmSync(join(s.persona, "MEMORY.md"));
  symlinkSync(join(s.persona, "OPEN.md"), join(s.persona, "MEMORY.md"));
  expect(() => restoreSnapshot(s.persona, snapshot.snapshot)).toThrow("symlink");
});

// Purpose: snapshots skip linked files and retention prunes only old snapshots.
test("snapshots skip symlinks and prune files older than 30 days", () => {
  const s = rig();
  symlinkSync(join(s.persona, "MEMORY.md"), join(s.persona, "USER.md"));
  const snapshot = snapshotPersona(s.persona, NIGHT, () => {});
  expect(snapshot.files).not.toHaveProperty("USER.md");
  const old = join(s.root, "persona-snapshots", "20260101-031200");
  mkdirSync(old);
  const stale = new Date(NIGHT - 31 * 24 * 60 * 60_000);
  utimesSync(old, stale, stale);
  expect(pruneSnapshots(s.persona, NIGHT)).toEqual(["20260101-031200"]);
  expect(existsSync(old)).toBe(false);
  expect(listSnapshots(s.persona)).toEqual([snapshot.snapshot]);
});

// Purpose: a linked threads/ is refused like a linked file, and nothing is copied through it.
test("a symlinked threads directory is skipped and nothing is copied through it", () => {
  const s = rig();
  const outside = join(s.root, "outside-threads");
  mkdirSync(outside);
  writeFileSync(join(outside, "private.md"), "not the persona's");
  rmSync(join(s.persona, "threads"), { recursive: true, force: true });
  symlinkSync(outside, join(s.persona, "threads"));
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const snapshot = snapshotPersona(s.persona, NIGHT, (stage, fields) => { stages.push({ stage, fields }); });
  expect(snapshot.files).not.toHaveProperty("threads/private.md");
  expect(existsSync(join(snapshot.dir, "threads"))).toBe(false);
  expect(stages).toContainEqual({ stage: "dream_symlink_skipped", fields: { name: "threads" } });
});

const AVATAR = '{"kind":"preset","style":"fox","palette":"amber"}';

// Purpose: an avatar is in the snapshot directory, private, and never in the maps the dream's model reads; restore puts it back.
test("a snapshot copies avatars without showing them to the dream, and restore brings a deleted one back", () => {
  const s = rig();
  mkdirSync(join(s.persona, "avatars"));
  writeFileSync(join(s.persona, "avatars", "a.json"), AVATAR, { mode: 0o644 });
  writeFileSync(join(s.persona, "avatars", "a.json.tmp"), "half written");
  const snapshot = snapshotPersona(s.persona, NIGHT, () => {});
  const copy = join(snapshot.dir, "avatars", "a.json");
  expect(readFileSync(copy, "utf8")).toBe(AVATAR);
  expect(statSync(copy).mode & 0o777).toBe(0o600);
  expect(statSync(join(snapshot.dir, "avatars")).mode & 0o777).toBe(0o700);
  expect(readdirSync(join(snapshot.dir, "avatars"))).toEqual(["a.json"]);
  for (const names of [Object.keys(snapshot.files), Object.keys(snapshot.mtimes)]) {
    expect(names.sort()).toEqual(["MEMORY.md", "OPEN.md", "memory/topic.md", "threads/french.md"]);
  }
  rmSync(join(s.persona, "avatars"), { recursive: true });
  expect(restoreSnapshot(s.persona, snapshot.snapshot).restored).toContain("avatars/a.json");
  expect(readFileSync(join(s.persona, "avatars", "a.json"), "utf8")).toBe(AVATAR);
});

// Purpose: a linked avatars/ or a linked avatar file is skipped and logged, and nothing outside is copied.
test("a symlinked avatars directory or avatar file is skipped", () => {
  const s = rig();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const outside = join(s.root, "outside-avatars");
  mkdirSync(outside);
  writeFileSync(join(outside, "a.json"), "not the persona's");
  mkdirSync(join(s.persona, "avatars"));
  symlinkSync(join(outside, "a.json"), join(s.persona, "avatars", "a.json"));
  writeFileSync(join(s.persona, "avatars", "b.json"), AVATAR);
  const linkedFile = snapshotPersona(s.persona, NIGHT, (stage, fields) => { stages.push({ stage, fields }); });
  expect(readdirSync(join(linkedFile.dir, "avatars"))).toEqual(["b.json"]);
  expect(stages).toEqual([{ stage: "dream_symlink_skipped", fields: { name: "avatars/a.json" } }]);
  stages.length = 0;
  rmSync(join(s.persona, "avatars"), { recursive: true });
  symlinkSync(outside, join(s.persona, "avatars"));
  const linkedDir = snapshotPersona(s.persona, NIGHT + 1000, (stage, fields) => { stages.push({ stage, fields }); });
  expect(existsSync(join(linkedDir.dir, "avatars"))).toBe(false);
  expect(stages).toEqual([{ stage: "dream_symlink_skipped", fields: { name: "avatars" } }]);
});

// Purpose: restore never writes through a directory or a file that became a link after the snapshot.
test("restoreSnapshot refuses a symlinked avatars directory and a symlinked avatar file", () => {
  const s = rig();
  mkdirSync(join(s.persona, "avatars"));
  writeFileSync(join(s.persona, "avatars", "a.json"), AVATAR);
  const { snapshot } = snapshotPersona(s.persona, NIGHT, () => {});
  const outside = join(s.root, "outside-avatars");
  mkdirSync(outside);
  rmSync(join(s.persona, "avatars"), { recursive: true });
  symlinkSync(outside, join(s.persona, "avatars"));
  expect(() => restoreSnapshot(s.persona, snapshot)).toThrow("avatars is a symlink");
  expect(readdirSync(outside)).toEqual([]);
  rmSync(join(s.persona, "avatars"));
  mkdirSync(join(s.persona, "avatars"));
  writeFileSync(join(outside, "kept.json"), "untouched");
  symlinkSync(join(outside, "kept.json"), join(s.persona, "avatars", "a.json"));
  expect(() => restoreSnapshot(s.persona, snapshot)).toThrow("avatars/a.json is a symlink");
  expect(readFileSync(join(outside, "kept.json"), "utf8")).toBe("untouched");
});
