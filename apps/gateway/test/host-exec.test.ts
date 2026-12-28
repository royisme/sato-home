// The host_exec path (s-host-1, docs/host-exec-design.md): the check, the runner and its texts, and
// the whole wire through startPi with a fake pi (test/fixtures/host-exec-pi.ts). The real command is
// only ever a harmless one (touch, sleep, node) run in a temp directory.

import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import {
  checkHostCall, HOST_EXEC_TIMEOUT_MS, hostResultText, NOT_RUN_TEXT, quoteArgv, refusedText, runHostCommand,
  type HostCall, type HostRun,
} from "../src/executor/host-exec";
import { startPi } from "../src/executor/pi";
import approvalExtension from "../src/executor/pi-approval-ext";
import type { StartTaskParams, TaskEvent, TaskHandle } from "../src/executor/types";
import { setup as m2Setup } from "./m2-fixture";

const fixture = join(import.meta.dir, "fixtures/host-exec-pi.ts");
type Call = { toolName: string; input: Record<string, unknown>; parallel?: boolean };

function setup() {
  // The temp dir is the owner's home, the worktree and a work directory outside it, all real paths.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "host-exec-"));
  const cwd = join(dir, "worktree");
  const out = join(dir, "out");
  mkdirSync(cwd);
  mkdirSync(out);
  const task: StartTaskParams = {
    cwd, root: cwd, objective: "Check the disk", constraints: [], acceptance: [], home: dir,
    env: {
      PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LANG: "C", USER: "owner",
      ANTHROPIC_API_KEY: "provider-secret", GEMINI_API_KEY: "voice-secret",
    },
  };
  const launches: { args: string[]; child: ChildProcess }[] = [];
  const handles: TaskHandle[] = [];
  const start = (calls: Call[], sandbox: "srt" | "off" = "srt") => {
    writeFileSync(join(cwd, "calls.json"), JSON.stringify(calls));
    const handle = startPi(task, {
      sandbox, settingsDir: dir, model: "fake/model", cancelWaitMs: 100, shutdownWaitMs: 50,
      spawn: (_command, args, options) => {
        const child = spawn(process.execPath, [fixture], options);
        launches.push({ args, child });
        return child;
      },
    });
    handles.push(handle);
    return handle;
  };
  const cleanup = async () => {
    for (const handle of handles) await handle.cancel();
    await Promise.all(launches.map(({ child }) => child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve() : new Promise<void>((resolve) => child.once("exit", () => resolve()))));
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, cwd, out, task, launches, start, cleanup };
}

/** The call as the check normalises it; the test fails if it is refused. */
const callOf = (s: ReturnType<typeof setup>, argv: string[], cwd = s.cwd): HostCall => {
  const checked = checkHostCall({ argv, reason: "test run", cwd }, s.task);
  if ("refused" in checked) throw new Error(checked.refused);
  return checked.call;
};

/** Events up to and including the first one `stop` accepts, or a timeout with what did arrive. */
async function collect(handle: TaskHandle, stop: (events: TaskEvent[]) => boolean, ms = 15000): Promise<TaskEvent[]> {
  const events: TaskEvent[] = [];
  const iterator = handle.events[Symbol.asyncIterator]();
  const guard = new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error(`timed out with ${JSON.stringify(events)}`)), ms).unref();
  });
  while (!stop(events)) {
    const next = await Promise.race([iterator.next(), guard]);
    if (next.done === true) break;
    events.push(next.value);
  }
  return events;
}

const hasType = (type: TaskEvent["type"]) => (events: TaskEvent[]) => events.some((event) => event.type === type);
const approvals = (events: TaskEvent[]) =>
  events.filter((event): event is Extract<TaskEvent, { type: "approval_request" }> => event.type === "approval_request");
const verdicts = (events: TaskEvent[]) =>
  events.flatMap((event) => (event.type === "verdict" ? [`${event.layer}/${event.verdict}`] : []));
const resultTexts = (events: TaskEvent[]) =>
  events.flatMap((event) => (event.type === "tool_result" ? [event.text] : []));
const hostCall = (argv: string[], extra: Record<string, unknown> = {}): Call =>
  ({ toolName: "host_exec", input: { argv, reason: "test run", ...extra } });

test("checkHostCall refuses each case of design section 4 with its reason, and lets mo through", () => {
  const s = setup();
  const saved = config.executor.hardStops;
  try {
    const refused = (raw: unknown) => {
      const checked = checkHostCall(raw, s.task);
      return "refused" in checked ? checked.refused : "passed";
    };
    const ok = { reason: "check disk use" };
    for (const raw of [
      null, { argv: [], ...ok }, { argv: ["ls", ""], ...ok }, { argv: Array<string>(33).fill("ls"), ...ok },
      { argv: ["ls"], reason: " \n " }, { argv: ["ls"], ...ok, cwd: 5 },
    ]) expect(refused(raw)).toBe("malformed request");
    expect(refused({ argv: ["echo", "a\nb"], ...ok })).toBe("a control character in the command");
    expect(refused({ argv: ["ls"], ...ok, cwd: `${s.out}\n` })).toBe("a control character in the command");
    expect(refused({ argv: ["echo", "a".repeat(156)], ...ok })).toBe("too long to show the owner whole");
    expect(refused({ argv: ["echo", "a".repeat(155)], ...ok })).toBe("passed");
    // The length is tested before the directory: this path does not exist.
    const longDir = join(s.out, "d".repeat(121 - s.out.length - 1));
    expect(longDir).toHaveLength(121);
    expect(refused({ argv: ["ls"], ...ok, cwd: longDir })).toBe("the directory path is too long to show the owner whole");
    expect(refused({ argv: ["ls"], ...ok, cwd: join(s.out, "missing") })).toBe("the directory does not exist");
    mkdirSync(join(s.dir, ".ssh"));
    expect(refused({ argv: ["ls"], ...ok, cwd: "~/.ssh" })).toBe("the directory is protected");
    expect(refused({ argv: ["cat", "~/.ssh/id_rsa"], ...ok })).toBe("an argument names a protected path");
    expect(refused({ argv: ["cat", join(s.dir, ".ssh/config")], ...ok })).toBe("an argument names a protected path");
    for (const argv of [["sudo", "ls"], ["git", "push"], ["brew", "install", "x"], ["sh", "-c", "sudo ls"]])
      expect(refused({ argv, ...ok })).toMatch(/ \([a-z-]+\)$/);
    config.executor.hardStops = [{ pattern: "(", decision: "deny" }, { pattern: "^frobnicate", decision: "deny" }];
    expect(refused({ argv: ["frobnicate", "x"], ...ok })).toBe("the owner refused this command (owner)");
    config.executor.hardStops = saved;

    expect(checkHostCall({ argv: ["mo", "clean", "--dry-run"], reason: "Check what a cleanup removes." }, s.task)).toEqual({
      call: { command: "mo clean --dry-run", argv: ["mo", "clean", "--dry-run"], cwd: s.cwd, reason: "Check what a cleanup removes." },
    });
    // The reason is cleaned and cut, never refused.
    const cleaned = checkHostCall({ argv: ["ls"], reason: `a\n\tb   c${"x".repeat(300)}` }, s.task);
    expect("call" in cleaned && cleaned.call.reason).toBe(`a b c${"x".repeat(195)}`);
  } finally {
    config.executor.hardStops = saved;
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("quoteArgv leaves safe elements bare and single-quotes the rest", () => {
  expect(quoteArgv(["mo", "clean", "--dry-run", "/a/b_c-1.2", "~/x", "k=v", "a,b:c"])).toBe(
    "mo clean --dry-run /a/b_c-1.2 '~/x' k=v a,b:c",
  );
  expect(quoteArgv(["sh", "-c", "echo $HOME; ls"])).toBe("sh -c 'echo $HOME; ls'");
  expect(quoteArgv(["echo", "it's", ""])).toBe("echo 'it'\\''s' ''");
});

test("the runner spawns the argv with only the five variables, and reports the exit code", async () => {
  const s = setup();
  try {
    writeFileSync(join(s.out, "keys.js"), "console.log(JSON.stringify(Object.keys(process.env).sort()))");
    const envRun = await runHostCommand(callOf(s, [process.execPath, "keys.js"], s.out), s.task);
    expect(envRun.exitCode).toBe(0);
    expect(JSON.parse(envRun.output)).toEqual(["HOME", "LANG", "PATH", "TMPDIR", "USER"]);
    const exit = await runHostCommand(callOf(s, ["sh", "-c", "exit 3"]), s.task);
    expect(exit).toMatchObject({ exitCode: 3, timedOut: false, aborted: false });
    expect(hostResultText(callOf(s, ["sh", "-c", "exit 3"]), exit)).toContain("exit: 3 · ");
    // Stdin is closed: a program that reads it gets end of input and finishes.
    expect((await runHostCommand(callOf(s, ["cat"]), s.task)).exitCode).toBe(0);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("the runner keeps the last 16,000 characters and counts the total", async () => {
  const s = setup();
  try {
    writeFileSync(join(s.out, "big.js"), 'process.stdout.write("x".repeat(30000) + "y".repeat(10000))');
    const call = callOf(s, [process.execPath, "big.js"], s.out);
    const run = await runHostCommand(call, s.task);
    expect(run.totalChars).toBe(40000);
    expect(run.output).toHaveLength(16000);
    expect(run.output.endsWith("y".repeat(10000))).toBe(true);
    expect(hostResultText(call, run)).toContain("output (last 16000 of 40000 chars):\n");
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("a timeout kills the whole process group; an abort stops it; a missing program says so", async () => {
  const s = setup();
  const gone = async (pid: number) => {
    for (let round = 0; round < 40; round++) {
      try { process.kill(pid, 0); } catch { return true; }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    return false;
  };
  try {
    const group = callOf(s, ["sh", "-c", "sleep 5 & echo $! > pid.txt; wait"], s.out);
    const timed = await runHostCommand(group, s.task, { timeoutMs: 200 });
    expect(timed).toMatchObject({ timedOut: true, aborted: false, signal: "SIGTERM" });
    expect(timed.ms).toBeLessThan(4000);
    expect(await gone(Number(readFileSync(join(s.out, "pid.txt"), "utf8")))).toBe(true);
    expect(hostResultText(group, timed)).toContain(`exit: killed by SIGTERM after the ${HOST_EXEC_TIMEOUT_MS / 1000} s timeout`);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const sleeping = callOf(s, ["sleep", "5"]);
    const stopped = await runHostCommand(sleeping, s.task, { signal: controller.signal });
    expect(stopped).toMatchObject({ aborted: true, timedOut: false });
    expect(hostResultText(sleeping, stopped)).toContain("exit: stopped: the task was interrupted");

    const missing = callOf(s, ["homeagent-no-such-program"]);
    const failed = await runHostCommand(missing, s.task);
    expect(failed.exitCode).toBeNull();
    expect(failed.startError).toContain("homeagent-no-such-program");
    const text = hostResultText(missing, failed);
    expect(text).toContain("exit: could not start: ");
    expect(text).not.toContain("output (");

    // The runner is the boundary: a call the check refuses is not spawned even when it is handed in directly.
    mkdirSync(join(s.dir, ".ssh"));
    const forged: HostCall = { command: "touch m.txt", argv: ["touch", "m.txt"], cwd: join(s.dir, ".ssh"), reason: "x" };
    expect((await runHostCommand(forged, s.task)).startError).toBe("refused: the directory is protected");
    expect(existsSync(join(s.dir, ".ssh/m.txt"))).toBe(false);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("hostResultText is the exact text of design section 6", () => {
  const call: HostCall = { command: "mo clean --dry-run", argv: ["mo", "clean", "--dry-run"], cwd: "/work", reason: "r" };
  const run: HostRun = { exitCode: 0, signal: null, timedOut: false, aborted: false, ms: 12_400, output: "done\n", totalChars: 5 };
  expect(hostResultText(call, run)).toBe([
    "Ran on the owner's Mac, outside the sandbox, approved once by the owner.",
    "command: mo clean --dry-run",
    "cwd: /work",
    "exit: 0 · 12.4 s",
    "output (last 5 of 5 chars):",
    "done\n",
  ].join("\n"));
  expect(NOT_RUN_TEXT).toBe("The owner did not allow this command; it did not run. Do not retry it unless the owner asks.");
  expect(refusedText("because")).toBe(
    "homeagent refused this command before asking the owner: because. It never runs on the host, even with approval; do not ask again.",
  );
});

test("an owner allow makes the gateway run the card's argv once; a second allow runs nothing", async () => {
  const s = setup();
  try {
    const handle = s.start([hostCall(["touch", "marker.txt"], { cwd: s.out })]);
    const asked = await collect(handle, hasType("approval_request"));
    const [card] = approvals(asked);
    expect(card).toMatchObject({
      tool: "host_exec",
      input: { command: "touch marker.txt", argv: ["touch", "marker.txt"], cwd: s.out, reason: "test run" },
    });
    // The verdict comes before the card, and nothing has run yet.
    expect(asked.map((event) => event.type).filter((type) => type === "verdict" || type === "approval_request"))
      .toEqual(["verdict", "approval_request"]);
    expect(existsSync(join(s.out, "marker.txt"))).toBe(false);
    expect(handle.answer(card!.requestId, "allow")).toEqual({ outcome: "allowed" });
    expect(handle.answer(card!.requestId, "allow")).toEqual({ outcome: "unknown" });
    const rest = await collect(handle, hasType("result"));
    expect(existsSync(join(s.out, "marker.txt"))).toBe(true);
    expect(resultTexts(rest)[0]).toContain("command: touch marker.txt");
    expect(resultTexts(rest)[0]).toContain("exit: 0 · ");
    const all = [...asked, ...rest];
    expect(verdicts(all)).toEqual(["rule/ask", "owner/allow"]);
    for (const event of all) {
      if (event.type !== "verdict") continue;
      expect(event).toMatchObject({ class: "host_exec", tool: "host_exec", input: { command: "touch marker.txt", cwd: s.out } });
    }
  } finally { await s.cleanup(); }
});

test("an approved command whose output says Permission denied raises no write-grant card", async () => {
  const s = setup();
  try {
    const handle = s.start([hostCall(["echo", "Permission denied: /tmp/file"], { cwd: s.out })]);
    const asked = await collect(handle, hasType("approval_request"));
    const [card] = approvals(asked);
    handle.answer(card!.requestId, "allow");
    const rest = await collect(handle, hasType("result"));
    expect(resultTexts(rest)[0]).toContain("Permission denied: /tmp/file");
    expect(rest.filter((event) => event.type === "approval_request" || event.type === "grant")).toEqual([]);
  } finally { await s.cleanup(); }
});

test("a cwd beneath a regular file is refused, not thrown", async () => {
  const s = setup();
  try {
    const file = join(s.out, "plain-file");
    writeFileSync(file, "x");
    const handle = s.start([hostCall(["echo", "hi"], { cwd: join(file, "child") })]);
    const events = await collect(handle, hasType("result"));
    expect(resultTexts(events)[0]).toContain("does not exist");
  } finally { await s.cleanup(); }
});

test("an owner deny writes nothing and the model gets the fixed not-run text", async () => {
  const s = setup();
  try {
    const handle = s.start([hostCall(["touch", "marker.txt"], { cwd: s.out })]);
    const asked = await collect(handle, hasType("approval_request"));
    expect(handle.answer(approvals(asked)[0]!.requestId, "deny")).toEqual({ outcome: "denied" });
    const rest = await collect(handle, hasType("result"));
    expect(resultTexts(rest)).toEqual([NOT_RUN_TEXT]);
    expect(existsSync(join(s.out, "marker.txt"))).toBe(false);
    expect(verdicts([...asked, ...rest])).toEqual(["rule/ask", "owner/deny"]);
  } finally { await s.cleanup(); }
});

test("a hard-stop call raises no card: a rule/deny verdict and the refusal text", async () => {
  const s = setup();
  try {
    const handle = s.start([hostCall(["sudo", "ls"])]);
    const events = await collect(handle, hasType("result"));
    expect(approvals(events)).toEqual([]);
    expect(verdicts(events)).toEqual(["rule/deny"]);
    expect(events.find((event) => event.type === "verdict")).toMatchObject({ class: "host_exec", input: { command: "sudo ls" } });
    expect(resultTexts(events)[0]).toStartWith("homeagent refused this command before asking the owner: ");
  } finally { await s.cleanup(); }
});

test("an interrupt steer while a card is parked answers the dialog and still settles", async () => {
  const s = setup();
  try {
    const handle = s.start([hostCall(["touch", "marker.txt"], { cwd: s.out })]);
    const asked = await collect(handle, hasType("approval_request"));
    await handle.steer("do something else", "interrupt");
    const rest = await collect(handle, hasType("result"));
    expect(resultTexts(rest)).toEqual([NOT_RUN_TEXT]);
    expect(rest.at(-1)).toMatchObject({ type: "result", ok: true });
    expect(handle.answer(approvals(asked)[0]!.requestId, "allow")).toEqual({ outcome: "unknown" });
    expect(existsSync(join(s.out, "marker.txt"))).toBe(false);
  } finally { await s.cleanup(); }
});

test("a write grant allowed while a host card is parked leaves the host card unanswerable", async () => {
  const s = setup();
  try {
    const handle = s.start([
      { ...hostCall(["touch", "marker.txt"], { cwd: s.out }), parallel: true },
      { toolName: "write", input: { path: join(s.out, "grant.txt"), content: "granted" } },
    ]);
    const asked = await collect(handle, (events) => approvals(events).length === 2);
    const host = approvals(asked).find((card) => card.tool === "host_exec")!;
    const grant = approvals(asked).find((card) => card.tool === "write")!;
    expect(handle.answer(grant.requestId, "allow")).toMatchObject({ outcome: "allowed" });
    // The replacement session settles, so it is the active one when the late allow comes.
    await collect(handle, hasType("result"));
    expect(s.launches).toHaveLength(2);
    expect(handle.answer(host.requestId, "allow")).toEqual({ outcome: "unknown" });
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    expect(existsSync(join(s.out, "marker.txt"))).toBe(false);
  } finally { await s.cleanup(); }
});

test("the tool list names host_exec only when the sandbox is on", async () => {
  const s = setup();
  try {
    s.start([], "srt");
    s.start([], "off");
    expect(s.launches[0]!.args.join(" ")).toContain("bash,read,write,edit,ask_owner,report_progress,report_finding,web_search,web_fetch,run_feature,host_exec");
    expect(s.launches[1]!.args).toContain("bash,read,write,edit,ask_owner,report_progress,report_finding,web_search,web_fetch,run_feature");
    expect(s.launches[1]!.args.join(" ")).not.toContain("host_exec");
  } finally { await s.cleanup(); }
});

test("the pi approval extension does not gate host_exec: the host raises the one card", async () => {
  let handler: ((event: { toolName: string; input: Record<string, unknown> }, ctx: unknown) => Promise<unknown>) | undefined;
  approvalExtension({ on: (_event, registered) => { handler = registered as typeof handler; } });
  const asked: string[] = [];
  const result = await handler!(
    { toolName: "host_exec", input: { argv: ["mo", "clean"], reason: "r" } },
    { ui: { confirm: async (title: string) => { asked.push(title); return true; } } },
  );
  expect(result).toBeUndefined();
  expect(asked).toEqual([]);
});

test("a host_exec request is a high-risk host_exec row, and its verdicts keep the class", async () => {
  const s = await m2Setup();
  try {
    const taskId = await s.started();
    await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
    const input = { command: "mo clean --dry-run", argv: ["mo", "clean", "--dry-run"], cwd: "/tmp/x", reason: "r" };
    const event = { type: "approval_request" as const, requestId: "req-host", tool: "host_exec", input };
    await s.controller.record(taskId, event);
    s.handles.set(taskId, s.handle);
    expect(await s.approvals.register(taskId, event, { handle: s.handle })).toBeDefined();
    expect(await s.db.database.get("SELECT kind, tool, status FROM ha_requests WHERE id = ?", "req-host"))
      .toEqual({ kind: "host_exec", tool: "host_exec", status: "pending" });
    expect(await s.controller.requests()).toMatchObject([{ requestId: "req-host", risk: "high" }]);
    await s.approvals.recordVerdict(taskId, {
      type: "verdict", layer: "owner", class: "host_exec", tool: "host_exec",
      input: { command: input.command, cwd: input.cwd }, verdict: "allow", reason: "r",
    });
    expect(await s.db.database.get("SELECT layer, class, verdict, tool FROM ha_verdicts WHERE task = ?", taskId))
      .toEqual({ layer: "owner", class: "host_exec", verdict: "allow", tool: "host_exec" });
  } finally { await s.close(); }
});
