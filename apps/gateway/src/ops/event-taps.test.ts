// Purpose: verifies local proactive event taps (inbox, git, calendar) and mode-0600 door token persistence emit plain facts once on real state changes and ignore symlinks or unchanged baselines (k-taps-1).
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInputDoor } from "../coordinator/input-door";
import { openDb, type OpenedDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import { doorTokenPath, readDoorTokenFile, removeDoorTokenFile, writeDoorTokenFile } from "./door-token";
import { createEventTapsJob } from "./event-taps";

const AT = Date.parse("2026-12-15T15:00:00Z");
const tempDirs: string[] = [];
const opened: OpenedDb[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ha-taps-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("door token file is written with 0600 inside a 0700 run directory and only removed when matching", () => {
  const home = makeTempDir();
  const path = writeDoorTokenFile("tok-123", home);
  expect(path).toBe(doorTokenPath(home));
  expect(readDoorTokenFile(home)).toBe("tok-123");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(home, "run")).mode & 0o777).toBe(0o700);

  removeDoorTokenFile("other-tok", home);
  expect(readDoorTokenFile(home)).toBe("tok-123");
  removeDoorTokenFile("tok-123", home);
  expect(readDoorTokenFile(home)).toBeUndefined();
});

test("event taps prime baselines without noise, report inbox/git/calendar transitions once, and skip symlinks", async () => {
  const workspace = makeTempDir();
  mkdirSync(join(workspace, "inbox"), { recursive: true });
  writeFileSync(join(workspace, "inbox", "existing.txt"), "baseline");
  mkdirSync(join(workspace, "workspace", "demo", ".git"), { recursive: true });

  const db = await openDb(":memory:");
  opened.push(db);
  const notifier = createNotifier({
    database: db.database,
    now: () => AT,
    quiet: { start: "23:00", end: "07:00", timeZone: "UTC" },
  });
  const door = createInputDoor({
    database: db.database,
    notifier,
    announce: () => {},
    now: () => AT,
    timeZone: "UTC",
    onStage: () => {},
  });

  let gitHead = "111111111111";
  const job = createEventTapsJob({
    workspaceRoot: workspace,
    door,
    settings: () => ({ inboxEnabled: true, gitEnabled: true, calendarMinutesAhead: 30 }),
    timeZone: "UTC",
    onStage: () => {},
    gitStatus: () => `# branch.head main\n# branch.oid ${gitHead}\n`,
    readCalendar: (nowMs) => [{ uid: "standup-1", title: "Architecture Sync", startMs: nowMs + 15 * 60_000 }],
  });

  // First tick primes inbox and git baselines, while calendar emits its upcoming event once.
  const firstCount = await job.scanNow(AT);
  expect(firstCount).toBe(1);

  // Adding a symlink and a temp file in inbox must be ignored; a real new file and a git HEAD move emit once.
  writeFileSync(join(workspace, "inbox", "secret-target.txt"), "outside");
  symlinkSync(join(workspace, "inbox", "secret-target.txt"), join(workspace, "inbox", "linked.txt"));
  writeFileSync(join(workspace, "inbox", "draft.tmp"), "partial");
  gitHead = "222222222222";

  const secondCount = await job.scanNow(AT);
  await door.flush();
  expect(secondCount).toBe(2);

  // Third tick with identical state emits 0 new notifications.
  expect(await job.scanNow(AT)).toBe(0);
  await door.flush();

  const rows = await db.database.all<{ payload: string }>("SELECT payload FROM ha_notifications ORDER BY created_at, rowid");
  expect(rows).toHaveLength(3);
  const texts = rows.map((r) => (JSON.parse(r.payload) as { text: string }).text).join("\n");
  expect(texts).toContain("Architecture Sync");
  expect(texts).toContain("secret-target.txt");
  expect(texts).not.toContain("linked.txt");
  expect(texts).not.toContain("draft.tmp");
  expect(texts).toContain("HEAD 222222222222");
  expect(texts).toContain("Observed on this Mac by host tap");
  expect(texts).not.toContain("homeagent input");
});

test("default git tap reads real repositories with --no-optional-locks and reports HEAD moves", async () => {
  const workspace = makeTempDir();
  const repoDir = join(workspace, "workspace", "real-repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
  writeFileSync(join(repoDir, "a.txt"), "v1\n");
  execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "c1"], { stdio: "ignore" });

  const db = await openDb(":memory:");
  opened.push(db);
  const notifier = createNotifier({
    database: db.database,
    now: () => AT,
    quiet: { start: "23:00", end: "07:00", timeZone: "UTC" },
  });
  const door = createInputDoor({
    database: db.database,
    notifier,
    announce: () => {},
    now: () => AT,
    timeZone: "UTC",
    onStage: () => {},
  });
  const job = createEventTapsJob({
    workspaceRoot: workspace,
    door,
    settings: () => ({ inboxEnabled: false, gitEnabled: true, calendarMinutesAhead: 0 }),
    timeZone: "UTC",
    onStage: () => {},
  });

  // First tick primes baseline; second tick after a commit posts one git-tap fact.
  expect(await job.scanNow(AT)).toBe(0);
  writeFileSync(join(repoDir, "a.txt"), "v2\n");
  execFileSync("git", ["-C", repoDir, "commit", "-am", "c2"], { stdio: "ignore" });
  expect(await job.scanNow(AT)).toBe(1);
});
