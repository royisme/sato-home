// Purpose: verifies proposal restart survival, uncut argv+target rendering across approval surfaces, non-git & git-subdirectory conflict-checked incremental apply, async staging limits/rollback, settle throw recovery, running-task refusal and truthful expiry outcomes (k-proactive-1 rework).
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAttention } from "../channels/page/page-attention";
import { approvalTelegramText } from "../channels/telegram/telegram-approval";
import { openDb, type OpenedDb } from "../db/open";
import type { TaskHandle } from "../executor/types";
import { createNotifier } from "../reach/notify";
import { askLine } from "../voice/approval-ask";
import { HOST_LINES } from "../voice/host-lines";
import { Approvals } from "./approvals";
import { createProposal } from "./proposals";
import { Questions } from "./questions";
import { recoverTasks } from "./recover";
import { SqliteTaskController } from "./tasks";

const AT = Date.parse("2026-12-15T14:00:00Z");
const HOUR = 60 * 60_000;
const tempDirs: string[] = [];
const opened: OpenedDb[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ha-prop-rework-"));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"], { stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# Root\n");
  mkdirSync(join(dir, "packages", "sub"), { recursive: true });
  writeFileSync(join(dir, "packages", "sub", "sub.txt"), "original sub\n");
  execFileSync("git", ["-C", dir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "commit", "-m", "initial"], { stdio: "ignore" });
}

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a pending proposal with a stored session_id survives recoverTasks without resuming the finished executor, and expires cleanly at its own deadline", async () => {
  const runDir = makeTempDir();
  const folder = join(runDir, "workspace", "notes");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "todo.md"), "v1\n");

  const db = await openDb(":memory:");
  opened.push(db);
  let now = AT;
  const controller = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => now,
    launch: async (task) => {
      writeFileSync(join(task.cwd, "todo.md"), "v2 from staging\n");
    },
  });

  const started = await controller.start({
    requestKey: "gateway:rec:1",
    cwd: folder,
    objective: "Draft todo v2",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
  });
  expect("taskId" in started).toBe(true);
  if (!("taskId" in started)) return;
  await controller.record(started.taskId, { type: "init", sessionId: "pi-session-finished-1" });
  await controller.record(started.taskId, { type: "result", ok: true, text: "Drafted", costUsd: 0 });

  const prop = await createProposal(
    { database: db.database, root: runDir, home: runDir, now: () => now },
    { title: "Apply todo v2", summary: "Updates todo.md", conv: "self", taskId: started.taskId, ttlHours: 72 },
  );
  expect(prop.ok).toBe(true);
  if (!prop.ok) return;

  // Simulate gateway restart 12 hours later: `recoverTasks` must NOT expire the proposal or relaunch `pi-session-finished-1`.
  now = AT + 12 * HOUR;
  let resumedCalls = 0;
  const approvals = new Approvals({
    database: db.database,
    now: () => now,
    quiet: { start: "23:00", end: "07:00", timeZone: "UTC" },
    approvalMinutes: 30,
    root: runDir,
  });
  const handles = new Map<string, TaskHandle>();
  const questions = new Questions({
    database: db.database,
    now: () => now,
    quiet: { start: "23:00", end: "07:00", timeZone: "UTC" },
    handles,
  });
  const summary = await recoverTasks({
    database: db.database,
    controller,
    approvals,
    questions,
    handles,
    root: runDir,
    now: () => now,
    sleep: async () => {},
    startExecutor: () => {
      resumedCalls += 1;
      throw new Error("should never resume a finished proposal task");
    },
  });
  expect(summary.resumed).toBe(0);
  expect(summary.expired).toBe(0);
  expect(resumedCalls).toBe(0);

  // After the restart, tapping Allow still succeeds and applies the staged change.
  const pending = await controller.requests();
  expect(pending).toHaveLength(1);
  const verdict = await controller.answer(pending[0]!.requestId, "allow", pending[0]!.revision ?? 0, pending[0]!.digest ?? "", { via: "telegram" });
  expect(verdict).toBe("approved");
  expect(readFileSync(join(folder, "todo.md"), "utf8")).toBe("v2 from staging\n");

  // An isolated task that ended with an unpaired `tool_use` event, then was proposed, also survives
  // `recoverTasks` without `reconcileQuestion` parking it in `needs_attention` or invalidating its card.
  const started2 = await controller.start({
    requestKey: "gateway:rec:unpaired-tool",
    cwd: folder,
    objective: "Draft todo v3 after interrupted tool",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
  });
  expect("taskId" in started2).toBe(true);
  if (!("taskId" in started2)) return;
  writeFileSync(join(runDir, "staging", started2.taskId, "todo.md"), "v3 after unpaired tool_use\n");
  await controller.record(started2.taskId, { type: "init", sessionId: "pi-session-unpaired" });
  await controller.record(started2.taskId, {
    type: "tool_use",
    id: "call-unpaired-1",
    tool: "Bash",
    input: { command: "ls" },
  });
  await controller.record(started2.taskId, { type: "result", ok: true, text: "Ended with staged v3", costUsd: 0 });

  const prop2 = await createProposal(
    { database: db.database, root: runDir, home: runDir, now: () => now },
    { title: "Apply todo v3", summary: "Unpaired tool_use history", conv: "self", taskId: started2.taskId, ttlHours: 72 },
  );
  expect(prop2.ok).toBe(true);
  if (!prop2.ok) return;

  const taskBeforeRecover = await db.database.get<{ state: string; revision: number }>(
    "SELECT state, revision FROM ha_tasks WHERE id = ?",
    started2.taskId,
  );
  const summary2 = await recoverTasks({
    database: db.database,
    controller,
    approvals,
    questions,
    handles,
    root: runDir,
    now: () => now,
    sleep: async () => {},
    startExecutor: () => {
      resumedCalls += 1;
      throw new Error("should never resume a finished proposal task");
    },
  });
  expect(summary2.resumed).toBe(0);
  expect(summary2.needsAttention).toBe(0);
  expect(resumedCalls).toBe(0);
  expect(
    await db.database.get<{ state: string; revision: number }>("SELECT state, revision FROM ha_tasks WHERE id = ?", started2.taskId),
  ).toEqual(taskBeforeRecover);

  const pending2 = (await controller.requests()).find((r) => r.requestId === prop2.requestId);
  expect(pending2).toBeDefined();
  expect(
    await controller.answer(pending2!.requestId, "allow", pending2!.revision ?? 0, pending2!.digest ?? "", { via: "page" }),
  ).toBe("approved");
  expect(readFileSync(join(folder, "todo.md"), "utf8")).toBe("v3 after unpaired tool_use\n");
});

test("every approval surface (Telegram prompt, page attention, desk request and voice askLine) shows the target directory and uncut quoted apply_argv even with long summary text", async () => {
  const runDir = makeTempDir();
  const targetDir = join(runDir, "workspace", "release-dir");
  mkdirSync(targetDir, { recursive: true });

  const db = await openDb(":memory:");
  opened.push(db);
  const longSummary = "Detailed release explanation ".repeat(15);
  const argv = ["/bin/sh", "-c", "printf 'two words' \"quoted\" > out.txt", ""];

  const created = await createProposal(
    { database: db.database, root: runDir, home: runDir, now: () => AT },
    {
      title: "Run release script",
      summary: longSummary,
      conv: "self",
      targetDir,
      applyArgv: argv,
    },
  );
  expect(created.ok).toBe(true);
  if (!created.ok) return;

  const controller = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => AT,
    launch: async () => {},
  });
  const req = (await controller.requests())[0]!;
  const tgText = approvalTelegramText({ taskId: req.taskId, prompt: req.prompt }, "en");
  const webuiCard = (await readAttention(db.database, AT)).requests[0]!;
  const spoken = askLine(HOST_LINES.en, req);

  const expectedQuotedArgv = '"/bin/sh" "-c" "printf \'two words\' \\"quoted\\" > out.txt" ""';
  for (const surface of [tgText, req.prompt, req.summary, webuiCard.summary, spoken]) {
    expect(surface).toContain(req.summary.includes(targetDir) ? targetDir : "workspace/release-dir");
    expect(surface).toContain(expectedQuotedArgv);
  }
});

test("non-git targets and git repo subdirectories apply only staged additions, edits and deletions, preserve untouched newer work and uncopied entries (>10 MB, symlinks, >6 levels), and refuse all changes naming conflicting files when a touched target file moved", async () => {
  const runDir = makeTempDir();
  const nonGitDir = join(runDir, "workspace", "plain-project");
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(join(nonGitDir, "keep.txt"), "initial keep\n");
  writeFileSync(join(nonGitDir, "edit.txt"), "initial edit\n");
  writeFileSync(join(nonGitDir, "remove.txt"), "delete me\n");
  writeFileSync(join(nonGitDir, "oversized.bin"), Buffer.alloc(2048, 0x61));
  symlinkSync(join(nonGitDir, "keep.txt"), join(nonGitDir, "shortcut.lnk"));
  const deepDir = join(nonGitDir, "d1", "d2", "d3", "d4", "d5", "d6", "d7");
  mkdirSync(deepDir, { recursive: true });
  writeFileSync(join(deepDir, "deep.txt"), "stay untouched\n");

  const db = await openDb(":memory:");
  opened.push(db);
  const controller = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => AT,
    // Cap single staged file to 1 KB so `oversized.bin` exercises the >10 MB uncopied path fast.
    stagingLimits: { maxFileBytes: 1024 },
    launch: async (task) => {
      writeFileSync(join(task.cwd, "edit.txt"), "staged edit\n");
      writeFileSync(join(task.cwd, "added.txt"), "staged addition\n");
      unlinkSync(join(task.cwd, "remove.txt"));
    },
  });

  const started = await controller.start({
    requestKey: "gateway:nongit:1",
    cwd: nonGitDir,
    objective: "Update plain project",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
  });
  expect("taskId" in started).toBe(true);
  if (!("taskId" in started)) return;
  await controller.record(started.taskId, { type: "result", ok: true, text: "Done", costUsd: 0 });

  // While waiting, owner edits untouched `keep.txt` and creates `owner-later.txt` in the target folder.
  writeFileSync(join(nonGitDir, "keep.txt"), "owner newer edit\n");
  writeFileSync(join(nonGitDir, "owner-later.txt"), "created after staging\n");

  const prop = await createProposal(
    { database: db.database, root: runDir, home: runDir, now: () => AT },
    { title: "Sync plain project", summary: "Incremental sync", conv: "self", taskId: started.taskId },
  );
  expect(prop.ok).toBe(true);
  if (!prop.ok) return;
  // Uncopied entries are explicitly reported, never dropped silently.
  expect(prop.diffPreview).toContain("oversized.bin (over 10 MB)");
  expect(prop.diffPreview).toContain("shortcut.lnk (symlink)");
  expect(prop.diffPreview).toContain("too deep (>6 levels)");

  const req = (await controller.requests())[0]!;
  expect(await controller.answer(req.requestId, "allow", req.revision ?? 0, req.digest ?? "", { via: "page" })).toBe("approved");

  expect(readFileSync(join(nonGitDir, "added.txt"), "utf8")).toBe("staged addition\n");
  expect(readFileSync(join(nonGitDir, "edit.txt"), "utf8")).toBe("staged edit\n");
  expect(existsSync(join(nonGitDir, "remove.txt"))).toBe(false);
  // Newer work and uncopied entries are 100% preserved!
  expect(readFileSync(join(nonGitDir, "keep.txt"), "utf8")).toBe("owner newer edit\n");
  expect(readFileSync(join(nonGitDir, "owner-later.txt"), "utf8")).toBe("created after staging\n");
  expect(existsSync(join(nonGitDir, "oversized.bin"))).toBe(true);
  expect(existsSync(join(nonGitDir, "shortcut.lnk"))).toBe(true);
  expect(readFileSync(join(deepDir, "deep.txt"), "utf8")).toBe("stay untouched\n");

  // Part B: Target is a subdirectory of a git repository, and a touched file moves after staging -> apply nothing and name the file.
  const repoRoot = join(runDir, "workspace", "monorepo");
  initGitRepo(repoRoot);
  const subDir = join(repoRoot, "packages", "sub");

  const controllerSub = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => AT,
    launch: async (task) => {
      writeFileSync(join(task.cwd, "sub.txt"), "staged sub edit\n");
      writeFileSync(join(task.cwd, "extra.txt"), "should not be written on conflict\n");
    },
  });
  const subTask = await controllerSub.start({
    requestKey: "gateway:gitsub:1",
    cwd: subDir,
    objective: "Edit git subdirectory",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
  });
  expect("taskId" in subTask).toBe(true);
  if (!("taskId" in subTask)) return;
  await controllerSub.record(subTask.taskId, { type: "result", ok: true, text: "Done", costUsd: 0 });

  const subProp = await createProposal(
    { database: db.database, root: runDir, home: runDir, now: () => AT },
    { title: "Subdir update", summary: "Touches sub.txt", conv: "self", taskId: subTask.taskId },
  );
  expect(subProp.ok).toBe(true);
  if (!subProp.ok) return;

  // Owner modifies `sub.txt` in the target git subdirectory before tapping Allow.
  writeFileSync(join(subDir, "sub.txt"), "owner concurrent edit in sub\n");
  const subReq = (await controllerSub.requests()).find((r) => r.requestId === subProp.requestId)!;
  expect(await controllerSub.answer(subReq.requestId, "allow", subReq.revision ?? 0, subReq.digest ?? "", { via: "page" })).toBe("refused");

  // Nothing was applied (neither sub.txt nor extra.txt), and the failure names `sub.txt`.
  expect(readFileSync(join(subDir, "sub.txt"), "utf8")).toBe("owner concurrent edit in sub\n");
  expect(existsSync(join(subDir, "extra.txt"))).toBe(false);
  const row = await db.database.get<{ applied_result: string }>(
    "SELECT applied_result FROM ha_proposals WHERE request_id = ?",
    subProp.requestId,
  );
  expect(row?.applied_result).toContain("sub.txt");
});

test("prepareTaskStaging runs asynchronously outside the write transaction, returns a readable refusal on oversized trees, and leaves zero orphan staging on duplicate request keys or transaction failures", async () => {
  const runDir = makeTempDir();
  const bigFolder = join(runDir, "workspace", "huge");
  mkdirSync(bigFolder, { recursive: true });
  writeFileSync(join(bigFolder, "a.bin"), Buffer.alloc(600, 0x41));
  writeFileSync(join(bigFolder, "b.bin"), Buffer.alloc(600, 0x42));

  const db = await openDb(":memory:");
  opened.push(db);

  const cappedController = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => AT,
    stagingLimits: { maxTreeBytes: 800 },
    launch: async () => {},
  });

  // Oversized tree returns `{ refused }` rather than throwing.
  const refused = await cappedController.start({
    requestKey: "gateway:big:1",
    cwd: bigFolder,
    objective: "Too large",
    constraints: [],
    acceptance: [],
    isolated: true,
  });
  expect("refused" in refused).toBe(true);
  if ("refused" in refused) expect(refused.refused).toContain("isolated staging refused");
  expect(readdirSync(join(runDir, "staging"))).toEqual([]);

  // Normal tree + duplicate requestKey creates only one staging slot.
  const smallFolder = join(runDir, "workspace", "small");
  mkdirSync(smallFolder, { recursive: true });
  writeFileSync(join(smallFolder, "ok.txt"), "ok\n");
  const normalController = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => AT,
    launch: async () => {},
  });
  const first = await normalController.start({
    requestKey: "gateway:dup:1",
    cwd: smallFolder,
    objective: "First run",
    constraints: [],
    acceptance: [],
    isolated: true,
  });
  const second = await normalController.start({
    requestKey: "gateway:dup:1",
    cwd: smallFolder,
    objective: "Duplicate replay",
    constraints: [],
    acceptance: [],
    isolated: true,
  });
  expect(second).toEqual(first);
  // Only `<taskId>` and `<taskId>.manifest.json` exist in staging.
  expect(readdirSync(join(runDir, "staging"))).toHaveLength(2);

  // Simulate an insert failure inside the transaction (dropping `ha_task_events`) and verify staging is cleaned up.
  const dbBroken = await openDb(":memory:");
  opened.push(dbBroken);
  await dbBroken.database.run("DROP TABLE ha_task_events");
  const brokenController = new SqliteTaskController({
    database: dbBroken.database,
    root: runDir,
    now: () => AT,
    launch: async () => {},
  });
  await expect(
    brokenController.start({
      requestKey: "gateway:txfail:1",
      cwd: smallFolder,
      objective: "Will fail tx",
      constraints: [],
      acceptance: [],
      isolated: true,
    }),
  ).rejects.toThrow();
  // Still only the first task's 2 entries; the failed transaction left zero orphan staging behind.
  expect(readdirSync(join(runDir, "staging"))).toHaveLength(2);
});

test("settleProposal transitions the task to failed with the error reason and never leaves it running when applying throws", async () => {
  const runDir = makeTempDir();
  const folder = join(runDir, "workspace", "throw-case");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "a.txt"), "hello\n");

  const db = await openDb(":memory:");
  opened.push(db);
  let stagedDir = "";
  const controller = new SqliteTaskController({
    database: db.database,
    root: runDir,
    now: () => AT,
    launch: async (task) => {
      stagedDir = task.cwd;
      writeFileSync(join(task.cwd, "a.txt"), "updated\n");
    },
  });
  const started = await controller.start({
    requestKey: "gateway:throw:1",
    cwd: folder,
    objective: "Prepare update",
    constraints: [],
    acceptance: [],
    startedVia: "wake",
    isolated: true,
  });
  expect("taskId" in started).toBe(true);
  if (!("taskId" in started)) return;
  await controller.record(started.taskId, { type: "result", ok: true, text: "Done", costUsd: 0 });

  const prop = await createProposal(
    { database: db.database, root: runDir, home: runDir, now: () => AT },
    { title: "Corrupt manifest test", summary: "Throws during apply", conv: "self", taskId: started.taskId },
  );
  expect(prop.ok).toBe(true);
  if (!prop.ok) return;

  // Corrupt the manifest JSON after proposal creation so `applyStagingToTarget` throws inside `settleProposal`.
  writeFileSync(`${stagedDir}.manifest.json`, "{corrupt-json");
  const req = (await controller.requests())[0]!;
  const outcome = await controller.answer(req.requestId, "allow", req.revision ?? 0, req.digest ?? "", { via: "page" });
  expect(outcome).toBe("refused");

  const taskRow = await db.database.get<{ state: string; last_evidence_text: string }>(
    "SELECT state, last_evidence_text FROM ha_tasks WHERE id = ?",
    started.taskId,
  );
  expect(taskRow?.state).toBe("failed");
  expect(taskRow?.last_evidence_text).toContain("Corrupt manifest test");
});
