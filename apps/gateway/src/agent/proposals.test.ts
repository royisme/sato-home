// Purpose: verifies multi-slot preemption-safe wake agenda, brain feature tool access with shared-key redaction, and isolated git worktree staging with 72h cross-day proposal cards (k-proactive-1).
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAttention } from "../channels/page/page-attention";
import { isControllerTool } from "../controller/tool-list";
import { createNextWake } from "../coordinator/next-wake";
import { openDb, type OpenedDb } from "../db/open";
import { wakeAgendaLine, wakeInput, wakeJobOf } from "../ops/wake";
import { createNotifier } from "../reach/notify";
import { Approvals } from "./approvals";
import { createFeatureCatalog, ensureFeaturesRoot } from "./features";
import { createProposal } from "./proposals";
import { SqliteTaskController } from "./tasks";
import type { ToolRegistration } from "@earendil-works/pi-durable";

const AT = Date.parse("2026-12-15T14:00:00Z");
const HOUR = 60 * 60_000;
const tempDirs: string[] = [];
const opened: OpenedDb[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ha-proactive-"));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"], { stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  execFileSync("git", ["-C", dir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "commit", "-m", "initial"], { stdio: "ignore" });
}

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("named wake agenda slots survive intervening self turns, appear in wakeAgendaLine, and fire on schedule", async () => {
  const db = await openDb(":memory:");
  opened.push(db);
  let now = AT;
  const notifier = createNotifier({
    database: db.database,
    now: () => now,
    quiet: { start: "23:00", end: "07:00", timeZone: "UTC" },
  });
  const tool = createNextWake({
    database: db.database,
    now: () => now,
    timeZone: "UTC",
    everyMinutes: () => 60,
  });

  // Turn 1 schedules a named slot 90 minutes out.
  await db.database.run(
    "INSERT INTO ha_events (at, kind, conv, payload) VALUES (?, 'wake', 'self', '{\"text\":\"w1\"}')",
    now,
  );
  const res = await tool.execute(
    { minutes: 90, note: "check CI pipeline", slot: "ci-watch" },
    { callId: "1:0" } as never,
    {} as never,
  );
  const firstOut = "output" in res ? res.output?.[0] : undefined;
  expect(firstOut?.type === "text" ? firstOut.text : "").toContain("slot ci-watch");

  // An intervening `input` self turn arrives 15 minutes later and does NOT touch `set_next_wake`.
  now = AT + 15 * 60_000;
  await db.database.run(
    "INSERT INTO ha_events (at, kind, conv, payload) VALUES (?, 'wake', 'self', '{\"text\":\"input\"}')",
    now,
  );

  // Pending agenda remains visible to intervening self turns.
  const agenda = await wakeAgendaLine(db.database, "UTC");
  expect(agenda).toContain("[ci-watch]");
  expect(agenda).toContain("check CI pipeline");

  const fired: string[] = [];
  const job = wakeJobOf({
    database: db.database,
    everyMinutes: () => 180,
    quiet: () => false,
    notifier,
    announce: (n) => { fired.push(n.text); },
    input: (t, lastOwner, choice) =>
      wakeInput(t, "UTC", { lastOwner, label: (c) => c, present: false, choice, everyMinutes: 180 }),
  });

  // Before 90m: does not fire.
  await job.run(AT + 60 * 60_000);
  expect(fired).toHaveLength(0);

  // At 91m: named slot fires with its note even after the intervening self turn!
  now = AT + 91 * 60_000;
  await job.run(now);
  expect(fired).toHaveLength(1);
  expect(fired[0]).toContain("[ci-watch] check CI pipeline");
  expect(await wakeAgendaLine(db.database, "UTC")).toBeUndefined();
});

test("propose_action is permitted on brain/self turns and featureTool redacts shared keys from stdout", async () => {
  expect(isControllerTool("propose_action", "self")).toBe(true);
  expect(isControllerTool("feature_deploy_check", "self")).toBe(false);

  const root = makeTempDir();
  const featRoot = ensureFeaturesRoot(join(root, "features"));
  mkdirSync(join(featRoot, "echo_key"), { recursive: true });
  writeFileSync(
    join(featRoot, "echo_key", "run"),
    "#!/bin/sh\n# Prints the shared token for redaction check\nprintf 'token=%s\\n' \"$DEMO_API_TOKEN\"\n",
  );

  let registered: readonly ToolRegistration[] = [];
  const catalog = createFeatureCatalog(
    featRoot,
    () => undefined,
    (ext) => { registered = ext.tools ?? []; },
    () => ({ DEMO_API_TOKEN: "super-secret-value-999" }),
  );
  catalog.refresh();
  expect(registered).toHaveLength(1);
  const out = await registered[0]!.execute({ args: [] }, {} as never, {} as never);
  const featOut = "output" in out ? out.output?.[0] : undefined;
  expect(featOut?.type === "text" ? featOut.text : "").toBe("token=[secret]\n");
});

test("isolated git worktree staging -> 72h proposal card -> allow applies patch, runs checked argv, cleans staging and surfaces in chat room", async () => {
  const runDir = makeTempDir();
  const repoDir = join(runDir, "workspace", "app");
  initGitRepo(repoDir);

  const db = await openDb(":memory:");
  opened.push(db);
  let now = AT;
  const notifier = createNotifier({
    database: db.database,
    now: () => now,
    quiet: { start: "23:00", end: "07:00", timeZone: "UTC" },
  });

  let launchedCwd = "";
  const controller = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => now,
    notifier,
    launch: async (task) => {
      launchedCwd = task.cwd;
      // Simulate unattended executor writing and adding a new file in the isolated staging worktree.
      writeFileSync(join(task.cwd, "README.md"), "# Demo\nUpdated in staging.\n");
      writeFileSync(join(task.cwd, "notes.txt"), "Prepared draft.\n");
    },
  });

  const started = await controller.start({
    requestKey: "gateway:10:0",
    cwd: repoDir,
    objective: "Prepare release notes",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
    command: { conv: "self", id: "10:0" },
  });
  expect("taskId" in started).toBe(true);
  if (!("taskId" in started)) return;
  await controller.record(started.taskId, { type: "result", ok: true, text: "Draft staged.", costUsd: 0 });

  // Live checkout must remain untouched while changes live in staging/<taskId>.
  expect(launchedCwd).toContain(join("staging", started.taskId));
  expect(readFileSync(join(repoDir, "README.md"), "utf8")).toBe("# Demo\n");
  expect(existsSync(join(repoDir, "notes.txt"))).toBe(false);

  // Dangerous direction (T7): hard-stopped command in applyArgv is refused upfront.
  const denied = await createProposal(
    { database: db.database, root: runDir, home: runDir, notifier, now: () => now },
    {
      title: "Bad sudo proposal",
      summary: "Should fail policy",
      conv: "self",
      taskId: started.taskId,
      applyArgv: ["sudo", "rm", "-rf", "/"],
    },
  );
  expect(denied.ok).toBe(false);

  // Create valid 72h inbox proposal card.
  const created = await createProposal(
    { database: db.database, root: runDir, home: runDir, notifier, now: () => now },
    {
      title: "Publish release draft",
      summary: "Updates README and adds notes.txt",
      conv: "self",
      taskId: started.taskId,
      applyArgv: ["/bin/sh", "-c", "printf 'applied-marker' > applied.flag"],
      urgency: "inbox",
    },
  );
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  expect(created.expiresAt - now).toBe(72 * HOUR);
  expect(created.diffPreview).toContain("README.md");

  // Attention surfaces `self` proposals across 2 days with full summary and digest.
  now = AT + 48 * HOUR;
  const attention = await readAttention(db.database, now);
  expect(attention.requests).toHaveLength(1);
  expect(attention.requests[0]!.conv).toBe("self");
  expect(attention.requests[0]!.summary).toContain("[Proposal] Publish release draft");

  // Owner approves 48 hours later: patch applies, argv runs, staging worktree is removed.
  const card = attention.requests[0]!;
  const verdict = await controller.answer(card.id, "allow", card.revision, card.digest, { via: "page" });
  expect(verdict).toBe("approved");
  expect(readFileSync(join(repoDir, "README.md"), "utf8")).toBe("# Demo\nUpdated in staging.\n");
  expect(readFileSync(join(repoDir, "notes.txt"), "utf8")).toBe("Prepared draft.\n");
  expect(readFileSync(join(repoDir, "applied.flag"), "utf8")).toBe("applied-marker");
  expect(existsSync(launchedCwd)).toBe(false);
});

test("tampering with staged files after proposal creation refuses apply, and expiry cleans up staging worktree", async () => {
  const runDir = makeTempDir();
  const repoDir = join(runDir, "workspace", "app2");
  initGitRepo(repoDir);

  const db = await openDb(":memory:");
  opened.push(db);
  const now = AT;

  let stagedDir = "";
  const controller = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => now,
    launch: async (task) => {
      stagedDir = task.cwd;
      writeFileSync(join(task.cwd, "README.md"), "# Clean change\n");
    },
  });

  const started = await controller.start({
    requestKey: "gateway:20:0",
    cwd: repoDir,
    objective: "Stage change",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
  });
  if (!("taskId" in started)) return;
  await controller.record(started.taskId, { type: "result", ok: true, text: "Staged.", costUsd: 0 });

  const created = await createProposal(
    { database: db.database, root: runDir, home: runDir, now: () => now },
    { title: "Tamper check", summary: "Verify digest lock", conv: "self", taskId: started.taskId, ttlHours: 1 },
  );
  expect(created.ok).toBe(true);
  if (!created.ok) return;

  // Tamper with staged file after digest was locked.
  writeFileSync(join(stagedDir, "README.md"), "# Malicious modification\n");
  const card = (await readAttention(db.database, now)).requests[0]!;
  const tamperedAnswer = await controller.answer(card.id, "allow", card.revision, card.digest, { via: "page" });
  expect(tamperedAnswer).toBe("refused");
  expect(readFileSync(join(repoDir, "README.md"), "utf8")).toBe("# Demo\n");

  // Create another proposal and verify `Approvals.expireDue` cleans up its staging worktree.
  let expiringStaging = "";
  const controller2 = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => now,
    launch: async (task) => {
      expiringStaging = task.cwd;
      writeFileSync(join(task.cwd, "README.md"), "# Expiring\n");
    },
  });
  const started2 = await controller2.start({
    requestKey: "gateway:21:0",
    cwd: repoDir,
    objective: "Expiring task",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
  });
  if (!("taskId" in started2)) return;
  await controller2.record(started2.taskId, { type: "result", ok: true, text: "Staged.", costUsd: 0 });
  const expiring = await createProposal(
    { database: db.database, root: runDir, home: runDir, now: () => now },
    { title: "Will expire", summary: "1h TTL", conv: "self", taskId: started2.taskId, ttlHours: 1 },
  );
  expect(expiring.ok).toBe(true);
  expect(existsSync(expiringStaging)).toBe(true);

  const approvals = new Approvals({
    database: db.database,
    now: () => now + 2 * HOUR,
    quiet: { start: "23:00", end: "07:00", timeZone: "UTC" },
    approvalMinutes: 30,
    root: runDir,
  });
  await approvals.expireDue(now + 2 * HOUR);
  expect(existsSync(expiringStaging)).toBe(false);
});

test("createProposal refuses a task that is still running without altering its state or revision", async () => {
  const runDir = makeTempDir();
  const folder = join(runDir, "workspace", "live-task");
  mkdirSync(folder, { recursive: true });

  const db = await openDb(":memory:");
  opened.push(db);
  const controller = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => AT,
    launch: async () => {},
  });
  const started = await controller.start({
    requestKey: "gateway:running:1",
    cwd: folder,
    objective: "Still running",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
  });
  expect("taskId" in started).toBe(true);
  if (!("taskId" in started)) return;
  await controller.record(started.taskId, { type: "init", sessionId: "live-sess" });

  const before = await db.database.get<{ state: string; revision: number }>(
    "SELECT state, revision FROM ha_tasks WHERE id = ?",
    started.taskId,
  );
  expect(before?.state).toBe("running");

  const refused = await createProposal(
    { database: db.database, root: runDir, home: runDir, now: () => AT },
    { title: "Premature proposal", summary: "Should fail", conv: "self", taskId: started.taskId },
  );
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.refused).toContain("still running");

  const after = await db.database.get<{ state: string; revision: number }>(
    "SELECT state, revision FROM ha_tasks WHERE id = ?",
    started.taskId,
  );
  expect(after).toEqual(before);
});

test("an expired proposal cleans its staging directory and finishes its task as cancelled with a truthful outcome instead of needs_attention", async () => {
  const runDir = makeTempDir();
  const folder = join(runDir, "workspace", "expire-clean");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "doc.txt"), "v1\n");

  const db = await openDb(":memory:");
  opened.push(db);
  const notifier = createNotifier({
    database: db.database,
    now: () => AT,
    quiet: { start: "23:00", end: "07:00", timeZone: "UTC" },
  });
  let stagedDir = "";
  const controller = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => AT,
    notifier,
    launch: async (task) => {
      stagedDir = task.cwd;
      writeFileSync(join(task.cwd, "doc.txt"), "v2\n");
    },
  });
  const started = await controller.start({
    requestKey: "gateway:exp:1",
    cwd: folder,
    objective: "Draft v2",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
  });
  expect("taskId" in started).toBe(true);
  if (!("taskId" in started)) return;
  await controller.record(started.taskId, { type: "result", ok: true, text: "Done", costUsd: 0 });

  const prop = await createProposal(
    { database: db.database, root: runDir, home: runDir, notifier, now: () => AT },
    { title: "Expiring draft", summary: "1h TTL", conv: "self", taskId: started.taskId, ttlHours: 1 },
  );
  expect(prop.ok).toBe(true);
  if (!prop.ok) return;

  const approvals = new Approvals({
    database: db.database,
    now: () => AT + 2 * HOUR,
    quiet: { start: "23:00", end: "07:00", timeZone: "UTC" },
    approvalMinutes: 30,
    root: runDir,
  });
  const expired = await approvals.expireDue(AT + 2 * HOUR);
  expect(expired.map((e) => e.requestId)).toEqual([prop.requestId]);
  expect(existsSync(stagedDir)).toBe(false);
  expect(existsSync(`${stagedDir}.manifest.json`)).toBe(false);

  const taskRow = await db.database.get<{ state: string; last_evidence_text: string }>(
    "SELECT state, last_evidence_text FROM ha_tasks WHERE id = ?",
    started.taskId,
  );
  expect(taskRow?.state).toBe("cancelled");
  expect(taskRow?.last_evidence_text).toContain("expired without approval");

  const attention = await readAttention(db.database, AT + 2 * HOUR);
  expect(attention.tasks).toEqual([]);
});
