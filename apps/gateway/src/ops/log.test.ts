// The structured mirror of the stage channel (s-log-1): a temp home and a fake clock, so the
// ndjson file, the secret scrub, the leftover run file and the orderly exit are all observable
// without a repository, a gateway or a wall clock.

import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, statSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localIso } from "../config/time-zone";
import { startLifecycle } from "./lifecycle";
import { createStageLog, MAX_CONSOLE_LOG_BYTES, pruneNdjson, rotateConsoleLogs, startGatewayLog, takeLeftoverRuns } from "./log";

const dirs: string[] = [];
const temporaryHome = () => {
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "log-"));
  dirs.push(home);
  return home;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const recovery = { resumed: 0, needsAttention: 0, killed: 0, failed: 0, expired: 0, held: 0 };
const ndjson = (home: string, day: string) =>
  readFileSync(join(home, "logs", `gateway-${day}.ndjson`), "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("a stage line lands in the day's ndjson with its scope, level and origin", async () => {
  const home = temporaryHome();
  const now = new Date(2026, 10, 7, 9, 30);
  await startGatewayLog({ home, pid: 4242, now: () => now, head: async () => "abc1234", envValues: () => [] });
  const stage = createStageLog("agent/memory.ts");
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line: string) => { printed.push(line); });
  // d-logtime-1: both times are local with the offset; the console line reads the real clock, so it is set.
  setSystemTime(now);
  stage("memory_saved", { file: "2026-11-07.md" });
  setSystemTime();
  spy.mockRestore();
  // The console line keeps its shape: a timestamp, the stage and the fields.
  expect(printed).toHaveLength(1);
  expect(printed[0]).toBe(`${localIso(now)} memory_saved {"file":"2026-11-07.md"}`);
  expect(ndjson(home, "2026-11-07")).toEqual([
    {
      ts: localIso(now),
      scope: "agent",
      level: "info",
      fields: { stage: "memory_saved", file: "2026-11-07.md" },
      origin: "memory.ts",
    },
  ]);
});

test("a scope outside the mirrored ones mirrors nothing, and still prints", async () => {
  const home = temporaryHome();
  await startGatewayLog({ home, pid: 4245, now: () => new Date(2026, 10, 7, 9, 30), envValues: () => [] });
  const stage = createStageLog("voice/voice-loop.ts");
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line: string) => { printed.push(line); });
  stage("stt_open", { ms_to_open: 5 });
  spy.mockRestore();
  expect(printed).toHaveLength(1);
  expect(existsSync(join(home, "logs", "gateway-2026-11-07.ndjson"))).toBe(false);
});

// The three scopes a turn's timeline needs (k-logscope-1): the coordinator, controller and
// channels lines reach the day's ndjson, and a label two folders deep keeps its file name.
test("coordinator, controller and channels lines mirror: first path segment the scope, the rest the origin", async () => {
  const home = temporaryHome();
  const now = new Date(2026, 10, 7, 9, 30);
  await startGatewayLog({ home, pid: 4248, now: () => now, envValues: () => [] });
  const spy = spyOn(console, "log").mockImplementation(() => {});
  createStageLog("coordinator/delivery.ts")("delivered", { row: 1, outcome: "spoke" });
  createStageLog("controller/turn.ts")("controller_round", { conv: "c-1", seq: 3, round: 1 });
  createStageLog("channels/voice/session.ts")("voice_spoken", { playout_ms: 240 });
  spy.mockRestore();
  expect(ndjson(home, "2026-11-07").map((line) => [line.scope, line.origin])).toEqual([
    ["coordinator", "delivery.ts"],
    ["controller", "turn.ts"],
    ["channels", "voice/session.ts"],
  ]);
});

test("a secret in the fields is scrubbed before the write, and the task id survives", async () => {
  const home = temporaryHome();
  const now = new Date(2026, 10, 7, 9, 30);
  const log = await startGatewayLog({
    home, pid: 4243, now: () => now,
    envValues: () => ["env-secret-value-42"],
  });
  log.stage("reach", "telegram-channel.ts", "telegram_files_failed", {
    task: "t-9",
    reason: "token sk-abcdefghijklmnop123456 and env-secret-value-42 refused",
  });
  const [entry] = ndjson(home, "2026-11-07");
  expect(entry!.fields.reason).not.toContain("sk-abcdefghijklmnop123456");
  expect(entry!.fields.reason).not.toContain("env-secret-value-42");
  expect(entry!.fields.reason).toContain("[secret]");
  expect(entry!.taskId).toBe("t-9");
});

test("a self_restart line keeps its git SHAs, and one an env value carries still goes", async () => {
  const home = temporaryHome();
  const from = "0123456789abcdef0123456789abcdef01234567";
  const to = "47e1a028e61202f76d899fd103e82a98ba9bc09b";
  const log = await startGatewayLog({ home, pid: 4247, now: () => new Date(2026, 10, 7, 9, 30), envValues: () => [from] });
  log.stage("ops", "self-restart.ts", "self_restart", { from, to });
  const [entry] = ndjson(home, "2026-11-07");
  // The from SHA is an environment value here, so it is scrubbed like any other; the to SHA
  // names the new build and survives the scrub, so a post-mortem can name it (s-verify-1).
  expect(entry!.fields.from).toBe("[secret]");
  expect(entry!.fields.to).toBe(to);
});

test("a value added after start is scrubbed on the next line, and an unreadable list drops the line", async () => {
  const home = temporaryHome();
  const now = new Date(2026, 10, 7, 9, 30);
  const values = ["first-fixture-value"];
  let unreadable = false;
  const log = await startGatewayLog({ home, pid: 4250, now: () => now, envValues: () => {
    if (unreadable) throw new Error("the list cannot be read");
    return values;
  } });
  log.stage("reach", "telegram.ts", "first", { reason: "first-fixture-value" });
  values.push("second-fixture-value");
  log.stage("reach", "telegram.ts", "second", { reason: "second-fixture-value" });
  unreadable = true;
  log.stage("reach", "telegram.ts", "third", { reason: "must never be written unscrubbed" });
  expect(ndjson(home, "2026-11-07").map((line) => [line.fields.stage, line.fields.reason])).toEqual([
    ["first", "[secret]"],
    ["second", "[secret]"],
  ]);
});

test("a leftover running file is reported once and then removed", async () => {
  const home = temporaryHome();
  writeFileSync(join(home, "run-999.json"), JSON.stringify({ startedAt: 1, status: "running" }));
  const sent: string[] = [];
  const deps = {
    home, env: {}, supervised: true, now: () => 1000, language: "en" as const,
    send: async (line: string) => { sent.push(line); }, onStage: () => {},
  };
  const first = (await startLifecycle(deps))!;
  await first.announce(recovery);
  expect(sent).toEqual(["restarted: unclean exit (crash or SIGKILL), 0 tasks resumed, 0 needs attention"]);
  expect(existsSync(join(home, "run-999.json"))).toBe(false);
  // The file is gone, so the next start has nothing left to report: the orderly exit below
  // replaces the marker and the restart stays quiet.
  first.markExit("SIGTERM");
  await (await startLifecycle(deps))!.announce(recovery);
  expect(sent).toHaveLength(1);
});

test("both leftover run files are removed, but only the running one counts", () => {
  const home = temporaryHome();
  writeFileSync(join(home, "run-1.json"), JSON.stringify({ startedAt: 1, status: "running" }));
  writeFileSync(join(home, "run-2.json"), JSON.stringify({ startedAt: 2, status: "exited" }));
  writeFileSync(join(home, "starts.json"), "{}");
  expect(takeLeftoverRuns(home)).toBe(1);
  expect(existsSync(join(home, "run-1.json"))).toBe(false);
  expect(existsSync(join(home, "run-2.json"))).toBe(false);
  expect(existsSync(join(home, "starts.json"))).toBe(true);
  expect(takeLeftoverRuns(home)).toBe(0);
});

test("an orderly exit removes the run file", async () => {
  const home = temporaryHome();
  const log = await startGatewayLog({ home, pid: 4244, now: () => new Date(0), head: async () => "abc1234", envValues: () => [] });
  expect(JSON.parse(readFileSync(join(home, "run-4244.json"), "utf8"))).toEqual({
    startedAt: 0,
    head: "abc1234",
    status: "running",
  });
  log.exited();
  expect(existsSync(join(home, "run-4244.json"))).toBe(false);
});

test("ndjson files older than fourteen days are pruned", () => {
  const home = temporaryHome();
  const logs = join(home, "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "gateway-2026-01-01.ndjson"), "");
  writeFileSync(join(logs, "gateway-2026-01-06.ndjson"), "");
  writeFileSync(join(logs, "gateway-2026-01-06.txt"), "");
  pruneNdjson(logs, () => new Date(2026, 0, 20));
  expect(readdirSync(logs).sort()).toEqual(["gateway-2026-01-06.ndjson", "gateway-2026-01-06.txt"]);
});

test("a console log over the cap is copied to .1 and truncated; a small one is left alone", () => {
  const logs = join(temporaryHome(), "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "gateway.log"), "x".repeat(MAX_CONSOLE_LOG_BYTES + 1));
  writeFileSync(join(logs, "gateway.err.log"), "small");
  rotateConsoleLogs(logs);
  expect(readFileSync(join(logs, "gateway.log"), "utf8")).toBe("");
  expect(readFileSync(join(logs, "gateway.log.1"), "utf8").length).toBe(MAX_CONSOLE_LOG_BYTES + 1);
  expect(readFileSync(join(logs, "gateway.err.log"), "utf8")).toBe("small");
  expect(existsSync(join(logs, "gateway.err.log.1"))).toBe(false);
});

test("rotation replaces an older .1, keeps the live inode and ignores missing files", () => {
  const logs = join(temporaryHome(), "logs");
  mkdirSync(logs, { recursive: true });
  rotateConsoleLogs(logs); // both files missing: no throw
  writeFileSync(join(logs, "gateway.log"), "y".repeat(MAX_CONSOLE_LOG_BYTES + 1));
  writeFileSync(join(logs, "gateway.log.1"), "old");
  const inode = statSync(join(logs, "gateway.log")).ino;
  rotateConsoleLogs(logs);
  expect(statSync(join(logs, "gateway.log")).ino).toBe(inode);
  expect(statSync(join(logs, "gateway.log")).size).toBe(0);
  expect(readFileSync(join(logs, "gateway.log.1"), "utf8")[0]).toBe("y");
});

// The room server's console logs rotate like the gateway's (d-logrotate-1).
test("the room server's console logs rotate like the gateway's", () => {
  const logs = join(temporaryHome(), "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "livekit.err.log"), "x".repeat(MAX_CONSOLE_LOG_BYTES + 1));
  writeFileSync(join(logs, "livekit.log"), "small");
  const inode = statSync(join(logs, "livekit.err.log")).ino;
  rotateConsoleLogs(logs);
  expect(readFileSync(join(logs, "livekit.err.log"), "utf8")).toBe("");
  expect(statSync(join(logs, "livekit.err.log")).ino).toBe(inode);
  expect(readFileSync(join(logs, "livekit.err.log.1"), "utf8").length).toBe(MAX_CONSOLE_LOG_BYTES + 1);
  expect(readFileSync(join(logs, "livekit.log"), "utf8")).toBe("small");
  expect(existsSync(join(logs, "livekit.log.1"))).toBe(false);
});
