// Proves the reviewer decides a write grant per task, leaves asks and protected paths to the owner and survives a cancel or a throw.
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPi } from "../src/executor/pi";
import { refusalOf } from "../src/executor/protected-paths";
import type { Review, ReviewAction, ReviewContext, Reviewer } from "../src/executor/reviewer";
import { claimOwnerWords, clearOwnerWords, recordOwnerWords } from "../src/executor/owner-words";
import type { StartTaskParams, TaskEvent, TaskHandle } from "../src/executor/types";

// The reviewer in front of the write-grant card (s-rev-1): the real gate and grant code in
// executor/pi.ts, the stand-in pi child of write-grant-pi.ts, and a reviewer the test controls.

const fixture = join(import.meta.dir, "fixtures/write-grant-pi.ts");
type Call = { toolName: string; input: Record<string, unknown>; result?: string };

function setup(reviewer: Reviewer, own: Partial<StartTaskParams> = {}) {
  const base = join(process.cwd(), ".local");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "write-grant-reviewer-"));
  // The files a grant names live outside the gateway checkout, which `.local` is part of (s-rev-1).
  const out = mkdtempSync(join(realpathSync(tmpdir()), "write-grant-reviewer-out-"));
  const cwd = join(dir, "worktree");
  mkdirSync(cwd);
  const task: StartTaskParams = {
    cwd, root: cwd, objective: "Perform the requested local edits", constraints: ["stay small"], acceptance: [],
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
    ...own,
  };
  const children: ChildProcess[] = [];
  const handles: TaskHandle[] = [];
  const start = (calls: Call[], sandbox: "srt" | "off" = "srt") => {
    writeFileSync(join(cwd, "calls.json"), JSON.stringify(calls));
    rmSync(join(cwd, "cursor.json"), { force: true });
    const handle = startPi(task, {
      sandbox, settingsDir: dir, model: "fake/model", cancelWaitMs: 100, shutdownWaitMs: 50, reviewer,
      spawn: (_command, _args, options) => {
        const child = spawn(process.execPath, [fixture], options);
        children.push(child);
        return child;
      },
    });
    handles.push(handle);
    return handle;
  };
  const cleanup = async () => {
    for (const handle of handles) await handle.cancel();
    await Promise.all(children.map((child) => child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve() : new Promise<void>((resolve) => child.once("exit", () => resolve()))));
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
    clearOwnerWords();
  };
  return { dir, out, cwd, children, start, cleanup };
}

/** The reviewer's audit rows; the gate inside the child reports its own rule verdicts too. */
const reviewed = (events: TaskEvent[]) => events.filter((event) => event.type === "verdict" && event.layer === "reviewer");

/** The events up to and including the first of `type`, or the whole run when it ends first. */
async function until(handle: TaskHandle, type: TaskEvent["type"]) {
  const events: TaskEvent[] = [];
  for await (const event of handle.events) {
    events.push(event);
    if (event.type === type) break;
  }
  return events;
}

const answer = (verdict: Review["verdict"]): Reviewer => async () => ({ verdict, reason: `the reviewer says ${verdict}`, model: "magpie/test", ms: 3 });
const writeCall = (path: string): Call => ({ toolName: "write", input: { path, content: "reviewed edit" } });

test("a reviewer allow writes the one file with no card, and the grant is the owner's allow path", async () => {
  // The ring is per task: only this task's claimed words are in it (s-aud-2).
  clearOwnerWords();
  recordOwnerWords("telegram", "Write the results to the scratch directory.");
  claimOwnerWords("task-review", "telegram");
  const seen: { action: ReviewAction; context: ReviewContext }[] = [];
  const s = setup(async (action, context) => { seen.push({ action, context }); return answer("allow")(action, context); }, { taskId: "task-review" });
  const path = join(s.out, "outside.txt");
  try {
    const events = await until(s.start([writeCall(path)]), "result");
    expect(events.filter((event) => event.type === "approval_request")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "result", ok: true });
    expect(readFileSync(path, "utf8")).toBe("reviewed edit");
    expect(s.children).toHaveLength(2);
    expect(reviewed(events)).toEqual([{
      type: "verdict", layer: "reviewer", class: "write", tool: "Write", input: { file_path: path },
      verdict: "allow", reason: "the reviewer says allow", ms: 3, model: "magpie/test",
    }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.action).toEqual({ class: "write", tool: "Write", path });
    expect(seen[0]!.context).toMatchObject({
      objective: "Perform the requested local edits", constraints: ["stay small"],
      ownerWords: ["Write the results to the scratch directory."], taskDirectory: s.cwd,
    });
  } finally { await s.cleanup(); }
});

test("two tasks running at once: task A's words never reach task B's reviewer (s-aud-2)", async () => {
  clearOwnerWords();
  const seen: { taskDirectory: string; ownerWords: string[] }[] = [];
  const review: Reviewer = async (_action, context) => {
    seen.push({ taskDirectory: context.taskDirectory, ownerWords: context.ownerWords });
    return { verdict: "ask", reason: "the reviewer says ask", model: "magpie/test", ms: 3 };
  };
  const a = setup(review, { taskId: "task-a" });
  const b = setup(review, { taskId: "task-b" });
  try {
    recordOwnerWords("telegram", "A: make the login button blue");
    claimOwnerWords("task-a", "telegram");
    recordOwnerWords("telegram", "B: write the readme");
    claimOwnerWords("task-b", "telegram");
    // Both tasks run at once; only task B asks for a write outside its agent home.
    a.start([]);
    const handleB = b.start([writeCall(join(b.out, "outside.txt"))]);
    const events = await until(handleB, "approval_request");
    // The reviewer of task B judged it by task B's words alone: task A's never reached the prompt.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.taskDirectory).toBe(b.cwd);
    expect(seen[0]!.ownerWords).toEqual(["B: write the readme"]);
    const asked = events.at(-1);
    if (asked?.type === "approval_request") handleB.answer(asked.requestId, "deny");
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test("a write the sandbox closed behind a Bash command goes to the owner, never to the reviewer", async () => {
  // The reviewer would be asked about a Write, but on allow the host runs the model's own call
  // again, and that call is a Bash command.
  let asked = 0;
  const s = setup(async (action, context) => { asked += 1; return answer("allow")(action, context); });
  const path = join(s.out, "outside.txt");
  try {
    const handle = s.start([{
      toolName: "bash", input: { command: `touch ${path}` }, result: `bash: line 1: ${path}: Operation not permitted`,
    }]);
    const events = await until(handle, "approval_request");
    expect(events.at(-1)).toMatchObject({ type: "approval_request", input: { writeGrant: { path, scope: "task" } } });
    expect(reviewed(events)).toEqual([]);
    expect(asked).toBe(0);
    expect(s.children).toHaveLength(1);
    const card = events.at(-1);
    if (card?.type === "approval_request") handle.answer(card.requestId, "deny");
  } finally { await s.cleanup(); }
});

test("a reviewer ask leaves the card to the owner, after its audited verdict", async () => {
  const s = setup(answer("ask"));
  const path = join(s.out, "outside.txt");
  try {
    const handle = s.start([writeCall(path)]);
    const events = await until(handle, "approval_request");
    expect(events.at(-1)).toMatchObject({ type: "approval_request", input: { writeGrant: { path, scope: "task" } } });
    expect(reviewed(events)).toMatchObject([{ layer: "reviewer", class: "write", verdict: "ask" }]);
    // The audit row comes before the card it explains.
    expect(events.findIndex((event) => event.type === "verdict" && event.layer === "reviewer"))
      .toBeLessThan(events.findIndex((event) => event.type === "approval_request"));
    expect(s.children).toHaveLength(1);
    expect(existsSync(path)).toBe(false);
    const asked = events.at(-1);
    if (asked?.type === "approval_request") handle.answer(asked.requestId, "deny");
  } finally { await s.cleanup(); }
});

test("a cancel during the review means no card and no replacement process", async () => {
  let release: (review: Review) => void = () => {};
  let called: () => void = () => {};
  const reviewing = new Promise<void>((resolve) => { called = resolve; });
  const s = setup(() => { called(); return new Promise<Review>((resolve) => { release = resolve; }); });
  const path = join(s.out, "outside.txt");
  try {
    const handle = s.start([writeCall(path)]);
    await reviewing;
    await handle.cancel();
    release({ verdict: "allow", reason: "late", ms: 1 });
    const events: TaskEvent[] = [];
    for await (const event of handle.events) events.push(event);
    expect(events.filter((event) => event.type === "approval_request")).toEqual([]);
    expect(s.children).toHaveLength(1);
    expect(existsSync(path)).toBe(false);
  } finally { await s.cleanup(); }
});

test("a reviewer that throws leaves the card to the owner and the gateway running", async () => {
  const s = setup(async () => { throw new Error("route exploded"); });
  const path = join(s.out, "outside.txt");
  try {
    const handle = s.start([writeCall(path)]);
    const events = await until(handle, "approval_request");
    expect(events.at(-1)).toMatchObject({ type: "approval_request", input: { writeGrant: { path, scope: "task" } } });
    expect(reviewed(events)).toMatchObject([{ layer: "reviewer", verdict: "ask", reason: "reviewer failed" }]);
    expect(s.children).toHaveLength(1);
    expect(existsSync(path)).toBe(false);
    const card = events.at(-1);
    if (card?.type === "approval_request") handle.answer(card.requestId, "deny");
  } finally { await s.cleanup(); }
});

test("the gateway checkout and the login files are refused before any reviewer, the task's directory is not", async () => {
  const root = join(import.meta.dir, "../../..");
  let asked = 0;
  const s = setup(async (action, context) => { asked += 1; return answer("allow")(action, context); });
  const policy = join(root, "apps/gateway/src/claude/policy.ts");
  // Not in the checkout's source: a gitignored scratch name, so a regression cannot touch a tracked file.
  const scratch = join(root, ".local", "refused-by-s-rev-1.txt");
  try {
    for (const entry of [".zshrc", ".zprofile", ".bashrc", "Library/LaunchAgents/com.example.plist"])
      expect(refusalOf(join(s.out, entry), s.out, s.cwd, "write")).toBe("a protected path");
    expect(refusalOf(policy, s.out, s.cwd, "write")).toBe("part of the gateway's checkout");
    expect(refusalOf(join(s.cwd, "src/new.ts"), s.out, s.cwd, "write")).toBeUndefined();
    const events = await until(s.start([writeCall(scratch)]), "result");
    expect(events.filter((event) => event.type === "approval_request")).toEqual([]);
    expect(events.filter((event) => event.type === "grant")).toMatchObject([
      { outcome: "refused", path: scratch, reason: "part of the gateway's checkout" },
    ]);
    expect(asked).toBe(0);
    expect(s.children).toHaveLength(1);
    expect(existsSync(scratch)).toBe(false);
  } finally {
    rmSync(scratch, { force: true });
    await s.cleanup();
  }
});

test("on a resume the reviewer reads the task's own objective, not the recap", async () => {
  const seen: ReviewContext[] = [];
  const s = setup(async (action, context) => { seen.push(context); return answer("ask")(action, context); }, {
    objective: "Resumed after a restart. Context:\nObjective: edit the fixtures\nLast tool result: from a web page",
    originalObjective: "edit the fixtures",
  });
  try {
    const handle = s.start([writeCall(join(s.out, "outside.txt"))]);
    const events = await until(handle, "approval_request");
    expect(seen.map((context) => context.objective)).toEqual(["edit the fixtures"]);
    const card = events.at(-1);
    if (card?.type === "approval_request") handle.answer(card.requestId, "deny");
  } finally { await s.cleanup(); }
});

test("a read of the gateway checkout is not refused; a write still is", async () => {
  const manifest = join(import.meta.dir, "../../../package.json");
  const s = setup(answer("allow"));
  try {
    expect(refusalOf(manifest, s.out, s.cwd, "read")).toBeUndefined();
    expect(refusalOf(manifest, s.out, s.cwd, "write")).toBe("part of the gateway's checkout");
    // Through the real gate, on the host (the default, s-open-1): a read outside the worktree runs with
    // no card, in a main checkout and in a worktree alike; `result` keeps the stand-in from running
    // the read as a write. A refusal would be a `grant` event and a blocked call.
    const handle = s.start([{ toolName: "read", input: { path: manifest }, result: "contents" }], "off");
    const events: TaskEvent[] = [];
    for await (const event of handle.events) {
      events.push(event);
      if (event.type === "approval_request" || event.type === "result") break;
    }
    expect(events.filter((event) => event.type === "grant")).toEqual([]);
    expect(events.filter((event) => event.type === "approval_request")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "result" });
  } finally { await s.cleanup(); }
});
