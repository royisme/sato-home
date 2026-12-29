// Purpose: the scripted canary's check, scratch database reset, approval stop, failure report and /status reader.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { RunTaskDeps } from "../agent/run-task";
import { liveConfig } from "../config/store";
import type { TaskEvent } from "../executor/types";
import { canaryTask } from "./canary-task";
import { readCanary, canaryPath } from "./canary-state";
import { canaryFailureLine, runCanary } from "./canary";

for (const writeAnswer of [true, false]) {
  test(`canary runs in its scratch repo with the durable driver and check: answer written = ${writeAnswer}`, async () => {
    const home = mkdtempSync(join(tmpdir(), "canary-test-"));
    const settings = liveConfig.current!;
    const configured = { canaryModel: settings.task.canaryModel, defaultModel: settings.task.defaultModel };
    settings.task.canaryModel = undefined;
    settings.task.defaultModel = "custom/default-model";
    const starts: { cwd: string; model?: string }[] = [];
    const executor: RunTaskDeps["startExecutor"] = (kind, params) => {
      expect(kind).toBe("pi");
      starts.push({ cwd: params.cwd, model: params.model });
      return {
        events: (async function* (): AsyncGenerator<TaskEvent> {
          yield { type: "init", sessionId: crypto.randomUUID() };
          if (writeAnswer) {
            yield { type: "tool_use", id: "write-1", tool: "write", input: { path: "answer.txt", content: "canary\n" } };
            writeFileSync(join(params.cwd, "answer.txt"), "canary\n");
            yield { type: "tool_result", toolUseId: "write-1", text: "wrote answer.txt" };
          }
          yield { type: "result", ok: true, text: "done", costUsd: 0 };
        })(),
        cancel: async () => {}, steer: async () => {}, answer: () => {}, sessionId: undefined,
      };
    };
    try {
      const result = await runCanary({ home, run: (path) => canaryTask(path, executor) });
      expect(result.ok).toBe(writeAnswer);
      expect(readCanary(home)).toEqual(result);
      expect(starts).toHaveLength(1);
      expect(starts[0]!.cwd).toEndWith("/repo"); // the scratch repo is both root and cwd (r-home-1)
      expect(starts[0]!.model).toBe("custom/default-model");
      expect(existsSync(join(home, "canary.sqlite"))).toBe(false);
      const db = new Database(join(home, "verify", "canary.sqlite"), { readonly: true });
      try {
        expect(db.query("SELECT state, acceptance_state, check_exit_code FROM ha_tasks").get()).toEqual({
          state: "completed", acceptance_state: writeAnswer ? "verified" : "failed", check_exit_code: writeAnswer ? 0 : 1,
        });
        expect(db.query("SELECT COUNT(*) AS count FROM ha_notifications").get()).toEqual({ count: 1 });
      } finally { db.close(); }
      expect(existsSync(starts[0]!.cwd)).toBe(false);
      // The working directory is never inside `home` (the sandbox denies reading `~/.homeagent`), and the
      // sibling fixture directory is removed at the end.
      expect(starts[0]!.cwd.startsWith(`${home}/`)).toBe(false);
      expect(readdirSync(dirname(home)).filter((name) => name.startsWith(`${basename(home)}-canary-repo-`))).toEqual([]);
    } finally {
      settings.task.canaryModel = configured.canaryModel;
      settings.task.defaultModel = configured.defaultModel;
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("task.canaryModel wins over task.defaultModel when the owner sets it", async () => {
  const home = mkdtempSync(join(tmpdir(), "canary-model-"));
  const settings = liveConfig.current!;
  const configured = { canaryModel: settings.task.canaryModel, defaultModel: settings.task.defaultModel };
  settings.task.defaultModel = "custom/default-model";
  settings.task.canaryModel = "custom/canary-model";
  const models: (string | undefined)[] = [];
  const executor: RunTaskDeps["startExecutor"] = (_kind, params) => {
    models.push(params.model);
    return {
      events: (async function* (): AsyncGenerator<TaskEvent> {
        yield { type: "init", sessionId: crypto.randomUUID() };
        writeFileSync(join(params.cwd, "answer.txt"), "canary\n");
        yield { type: "result", ok: true, text: "done", costUsd: 0 };
      })(),
      cancel: async () => {}, steer: async () => {}, answer: () => {}, sessionId: undefined,
    };
  };
  try {
    expect((await canaryTask(home, executor)).ok).toBe(true);
    expect(models).toEqual(["custom/canary-model"]);
  } finally {
    settings.task.canaryModel = configured.canaryModel;
    settings.task.defaultModel = configured.defaultModel;
    rmSync(home, { recursive: true, force: true });
  }
});

test("an approval stops the unattended canary without granting it", async () => {
  const home = mkdtempSync(join(tmpdir(), "canary-approval-"));
  let cancelled = false;
  const executor: RunTaskDeps["startExecutor"] = () => ({
    sessionId: undefined,
    events: (async function* (): AsyncGenerator<TaskEvent> {
      yield { type: "init", sessionId: crypto.randomUUID() };
      yield { type: "approval_request", requestId: crypto.randomUUID(), tool: "bash", input: { command: "echo inspect" } };
      expect(cancelled).toBe(true);
      yield { type: "result", ok: false, text: "cancelled", costUsd: 0 };
    })(),
    cancel: async () => { cancelled = true; }, steer: async () => {},
    answer: () => { throw new Error("the canary must never grant approval"); },
  });
  try {
    expect((await canaryTask(home, executor)).ok).toBe(false);
    expect(cancelled).toBe(true);
    expect(existsSync(join(home, "canary.sqlite"))).toBe(false);
    const db = new Database(join(home, "verify", "canary.sqlite"), { readonly: true });
    try {
      expect(db.query("SELECT state FROM ha_tasks").get()).toEqual({ state: "cancelled" });
      expect(db.query("SELECT COUNT(*) AS count FROM ha_requests WHERE status = 'pending' OR status = 'approved'").get()).toEqual({ count: 0 });
    } finally { db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the canary scratch database holds only the latest run", async () => {
  const home = mkdtempSync(join(tmpdir(), "canary-repeat-"));
  const executor: RunTaskDeps["startExecutor"] = (_kind, params) => ({
    events: (async function* (): AsyncGenerator<TaskEvent> {
      yield { type: "init", sessionId: crypto.randomUUID() };
      writeFileSync(join(params.cwd, "answer.txt"), "canary\n");
      yield { type: "result", ok: true, text: "done", costUsd: 0 };
    })(),
    cancel: async () => {}, steer: async () => {}, answer: () => {}, sessionId: undefined,
  });
  try {
    expect((await canaryTask(home, executor)).ok).toBe(true);
    expect((await canaryTask(home, executor)).ok).toBe(true);
    const db = new Database(join(home, "verify", "canary.sqlite"), { readonly: true });
    try {
      expect(db.query("SELECT COUNT(*) AS count FROM ha_tasks").get()).toEqual({ count: 1 });
    } finally { db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("sandbox failure is persisted before exactly one Telegram text; success stays quiet", async () => {
  const home = mkdtempSync(join(tmpdir(), "canary-report-"));
  const texts: string[] = [];
  const now = Date.now();
  const telegram = { send: async (text: string) => {
    expect(readCanary(home)?.ok).toBe(false);
    texts.push(text);
    return { ok: true as const, messageIds: [1] };
  } };
  try {
    const result = await runCanary({ home, telegram, now: () => now, run: async () => { throw new Error("sandbox startup failed: EACCES"); } });
    expect(result).toEqual({ ok: false, at: now, reason: "sandbox startup failed: EACCES" });
    expect(texts).toEqual(["每日自检失败：sandbox startup failed: EACCES"]);
  expect(canaryFailureLine("沙箱没起来。 (pi exited (code 1): Error: EPERM\n at x)")).toBe("每日自检失败：沙箱没起来。");
    await runCanary({ home, telegram, run: async () => ({ ok: true, reason: "passed" }) });
    expect(texts).toHaveLength(1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the /status reader accepts the report and ignores missing or malformed files", () => {
  const home = mkdtempSync(join(tmpdir(), "canary-read-"));
  try {
    expect(readCanary(home)).toBeUndefined();
    writeFileSync(canaryPath(home), '{"ok":"true"}');
    expect(readCanary(home)).toBeUndefined();
    writeFileSync(canaryPath(home), JSON.stringify({ ok: true, at: Date.now(), reason: "passed" }));
    expect(readCanary(home)?.ok).toBe(true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
