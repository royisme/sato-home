// One task's detail (s-tg-14, `channels/telegram/telegram-task-detail.ts`): the rows are read as they are and the text
// is shaped from them — the steps, the steers, the last progress texts, the approvals, the files
// and the result. Nothing but the counts and the texts is shown: no tool input, no tool result and
// no request input. Caller: `bun test`.

import { expect, test } from "bun:test";
import { openDb } from "../../db/open";
import { detailText, readTaskDetail } from "./telegram-task-detail";

const ZONE = "America/Toronto";
/** 2026-11-05 17:30Z is 12:30 in Toronto (EST, -5). */
const START = Date.parse("2026-11-05T17:30:00Z");

/** One task with its events and its requests, as the controller would have written them. */
const seed = async () => {
  const db = await openDb(":memory:");
  await db.database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state,
                           revision, executor, created_at)
     VALUES ('t-1', 'demo', 'session-1:call-1', 'fix the failing check\nand the docs', '[]', '[]',
             'completed', 2, 'claude', ?)`,
    START,
  );
  const event = async (
    seq: number,
    kind: string,
    payload: object,
    options: { late?: number; at?: number } = {},
  ) => {
    await db.database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, late, created_at) VALUES ('t-1', ?, ?, ?, ?, ?)",
      seq,
      kind,
      JSON.stringify(payload),
      options.late ?? 0,
      options.at ?? START + seq * 60_000,
    );
  };
  const request = async (id: string, status: string) => {
    await db.database.run(
      `INSERT INTO ha_requests (id, task, kind, task_revision, tool, action_digest, spoken_prompt,
                                status, expires_at, created_at)
       VALUES (?, 't-1', 'approval', 2, 'Bash', 'digest', 'Allow Bash?', ?, ?, ?)`,
      id,
      status,
      START + 3_600_000,
      START,
    );
  };
  await event(1, "created", { project: "demo", objective: "fix the failing check" });
  await event(2, "progress", { type: "progress", text: "reading the tests" });
  await event(3, "tool_use", { type: "tool_use", id: "tool-1", tool: "Read", input: { file_path: "a.ts" } });
  await event(4, "tool_result", { type: "tool_result", toolUseId: "tool-1", text: "SECRET=abc" });
  await event(5, "tool_use", { type: "tool_use", id: "tool-2", tool: "Bash", input: { command: "rm -rf /" } });
  await event(6, "steer", { type: "steer", text: "also fix the docs", mode: "append", result: "received" });
  await event(7, "progress", { type: "progress", text: "running the checks" });
  await event(8, "result", {
    type: "result",
    ok: true,
    text: "checks pass\nFILE: report.md\nFILE: out.png",
    costUsd: 0.1234,
  });
  // A late event: the task was over when it arrived, so it is not part of the detail.
  await event(9, "progress", { type: "progress", text: "late text" }, { late: 1 });
  await event(10, "approval_request", { type: "approval_request", requestId: "req-1", tool: "Bash", input: { command: "PRIVATE_APPROVAL_INPUT" } });
  await event(11, "tool_use", { type: "tool_use", id: "late", tool: "LateTool", input: {} }, { late: 1 });
  await event(12, "result", { type: "result", ok: false, text: "late result", costUsd: 99 }, { late: 1 });
  await request("req-1", "approved");
  await request("req-2", "denied");
  await request("req-3", "expired");
  return db;
};

test("the detail counts the steps by tool, the steers and the approvals", async () => {
  const db = await seed();
  try {
    const detail = await readTaskDetail(db.database, "t-1");
    expect(detail).toBeDefined();
    expect(detail!.steps.total).toBe(2);
    expect(detail!.steps.byTool).toEqual([
      ["Read", 1],
      ["Bash", 1],
    ]);
    expect(detail!.steers).toBe(1);
    expect(detail!.approvals).toEqual({ asked: 3, allowed: 1, denied: 1 });
    expect(detail!.state).toBe("completed");
    expect(detail!.project).toBe("demo");
    expect(detail!.executor).toBe("claude");
    expect(detail!.startedAt).toBe(START);
    expect(detail!.result).toEqual({
      ok: true,
      text: "checks pass\nFILE: report.md\nFILE: out.png",
      costUsd: 0.1234,
    });
    // The result's FILE: lines are the file list, not part of the text.
    expect(detail!.files).toEqual(["report.md", "out.png"]);
    expect(detail!.endedAt).toBe(START + 8 * 60_000);
    expect(detail!.progress.map((line) => line.text)).toEqual(["reading the tests", "running the checks"]);
  } finally {
    await db.close();
  }
});

test("an unknown task has no detail", async () => {
  const db = await seed();
  try {
    expect(await readTaskDetail(db.database, "t-missing")).toBeUndefined();
  } finally {
    await db.close();
  }
});

test("the detail keeps the last fifteen progress texts, in order, and leaves the late ones out", async () => {
  const db = await openDb(":memory:");
  try {
    await db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state,
                             revision, executor, created_at)
       VALUES ('t-2', 'demo', 'k', 'o', '[]', '[]', 'running', 1, 'claude', ?)`,
      START,
    );
    for (let index = 1; index <= 20; index += 1) {
      await db.database.run(
        "INSERT INTO ha_task_events (task, seq, kind, payload, late, created_at) VALUES ('t-2', ?, 'progress', ?, 0, ?)",
        index,
        JSON.stringify({ type: "progress", text: `line ${index}` }),
        START + index * 1000,
      );
    }
    const detail = await readTaskDetail(db.database, "t-2");
    expect(detail!.progress).toHaveLength(15);
    expect(detail!.progress[0]!.text).toBe("line 6");
    expect(detail!.progress.at(-1)!.text).toBe("line 20");
    expect(detail!.progress.map((line) => line.text)).toEqual(
      Array.from({ length: 15 }, (_, index) => `line ${index + 6}`),
    );
    // A task that lives shows the minutes it has been running, not a result's minutes.
    expect(detailText(detail!, START + 30 * 60_000, ZONE, "en")).toContain("Started 12:30 · 30 min");
  } finally {
    await db.close();
  }
});

test("the text shows the state, the counts and the files, and never a tool input or a tool result", async () => {
  const db = await seed();
  try {
    const detail = await readTaskDetail(db.database, "t-1");
    const text = detailText(detail!, Date.parse("2026-11-05T18:00:00Z"), ZONE, "en");
    expect(text.split("\n")[0]).toBe("✅ completed · t-1");
    expect(text).toContain("fix the failing check");
    expect(text).toContain("Project demo · Executor claude");
    expect(text).toContain("Started 12:30 · 8 min");
    expect(text).toContain("Steps 2 (Read 1 · Bash 1)");
    expect(text).toContain("Steers 1");
    expect(text).toContain("Approvals 3 (allowed 1 / denied 1)");
    expect(text).toContain("Progress");
    expect(text).toContain("12:32 reading the tests");
    expect(text).toContain("Result ok · $0.12");
    expect(text).toContain("checks pass");
    expect(text).toContain("Files report.md, out.png");
    // The tool input, the tool result and the raw payload are never shown.
    expect(text).not.toContain("SECRET=abc");
    expect(text).not.toContain("rm -rf");
    expect(text).not.toContain("file_path");
    expect(text).not.toContain("PRIVATE_APPROVAL_INPUT");
    expect(text).not.toContain("late text");
    expect(text).not.toContain("late result");
    expect(text).not.toContain("LateTool");
    expect(text).not.toContain("and the docs");
    // The FILE: lines are the file list, not part of the result text.
    expect(text).not.toContain("FILE:");
  } finally {
    await db.close();
  }
});

test("the zh labels are used for a Chinese answer and the en labels for an English one", async () => {
  const db = await seed();
  try {
    const detail = await readTaskDetail(db.database, "t-1");
    const now = Date.parse("2026-11-05T18:00:00Z");
    const zh = detailText(detail!, now, ZONE, "zh");
    const en = detailText(detail!, now, ZONE, "en");
    expect(zh).toContain("项目 demo · 执行 claude");
    expect(zh).toContain("开始 12:30 · 8 分钟");
    expect(zh).toContain("步骤 2");
    expect(zh).toContain("指示 1");
    expect(zh).toContain("审批 3 (允许 1 / 拒绝 1)");
    expect(zh).toContain("进展");
    expect(zh).toContain("结果：成功 · $0.12");
    expect(zh).toContain("文件 report.md, out.png");
    expect(en).toContain("Project demo · Executor claude");
    expect(en).toContain("Approvals 3 (allowed 1 / denied 1)");
    expect(en).not.toContain("项目");
    expect(en).not.toContain("允许");
  } finally {
    await db.close();
  }
});

test("tool counts sort descending and show at most six tools", async () => {
  const db = await seed();
  try {
    for (let tool = 1, seq = 13; tool <= 8; tool += 1) {
      for (let count = 0; count < tool; count += 1) {
        await db.database.run(
          "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES ('t-1', ?, 'tool_use', ?, ?)",
          seq++, JSON.stringify({ type: "tool_use", tool: `Tool${tool}`, input: {} }), START,
        );
      }
    }
    const detail = await readTaskDetail(db.database, "t-1");
    expect(detail!.steps.byTool).toEqual([
      ["Tool8", 8], ["Tool7", 7], ["Tool6", 6], ["Tool5", 5], ["Tool4", 4], ["Tool3", 3],
    ]);
    expect(detail!.steps.total).toBe(2 + Array.from({ length: 8 }, (_, i) => i + 1).reduce((sum, n) => sum + n, 0));
  } finally { await db.close(); }
});

test("the whole text is cut at 4000 characters", async () => {
  const db = await openDb(":memory:");
  try {
    await db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state,
                             revision, executor, created_at)
       VALUES ('t-3', 'demo', 'k', ?, '[]', '[]', 'completed', 1, 'claude', ?)`,
      "x".repeat(1000),
      START,
    );
    for (let index = 1; index <= 15; index += 1) {
      await db.database.run(
        "INSERT INTO ha_task_events (task, seq, kind, payload, late, created_at) VALUES ('t-3', ?, 'progress', ?, 0, ?)",
        index,
        JSON.stringify({ type: "progress", text: "p".repeat(500) }),
        START + index * 1000,
      );
    }
    await db.database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, late, created_at) VALUES ('t-3', 16, 'result', ?, 0, ?)",
      JSON.stringify({ type: "result", ok: true, text: "y".repeat(900), costUsd: 1 }),
      START,
    );
    const detail = await readTaskDetail(db.database, "t-3");
    const text = detailText(detail!, START, ZONE, "en");
    expect(text.length).toBe(4000);
    expect(text.split("\n")[1]).toBe("x".repeat(200));
    const shorter = detailText({ ...detail!, progress: [] }, START, ZONE, "en");
    expect(shorter.split("\n").at(-1)).toBe("y".repeat(800));
    expect(shorter).not.toContain("Steers");
    expect(shorter).not.toContain("Approvals");
  } finally {
    await db.close();
  }
});

test("with options the detail lists the last tool calls, scrubbed, and names a stalled open call (k-tg-cards-1)", async () => {
  // Purpose: the detail's tool lines come from `readTaskStream`, so a secret value never reaches the phone and a silent open call is named.
  const db = await openDb(":memory:");
  try {
    await db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state,
                             revision, executor, created_at)
       VALUES ('t-5', 'demo', 'k5', 'deploy the site', '[]', '[]', 'running', 1, 'pi', ?)`,
      START,
    );
    const event = (seq: number, kind: string, payload: object) =>
      db.database.run(
        "INSERT INTO ha_task_events (task, seq, kind, payload, late, created_at) VALUES ('t-5', ?, ?, ?, 0, ?)",
        seq, kind, JSON.stringify(payload), START + seq * 1000,
      );
    for (let index = 0; index < 10; index += 1) {
      await event(index * 2 + 1, "tool_use", { type: "tool_use", id: `c-${index}`, tool: "read", input: { path: `file-${index}.ts` } });
      await event(index * 2 + 2, "tool_result", { type: "tool_result", toolUseId: `c-${index}`, text: "ok", isError: index === 9 });
    }
    await event(30, "tool_use", { type: "tool_use", id: "open", tool: "bash", input: { command: "deploy --token sk-live-SECRETVALUE-123456" } }); // secret-scan: allow
    const now = START + 30_000 + 5 * 60_000;
    const detail = await readTaskDetail(db.database, "t-5", { envValues: () => ["sk-live-SECRETVALUE-123456"], now: () => now }); // secret-scan: allow
    expect(detail!.stream!.items).toHaveLength(8);
    expect(detail!.stream!.items[0]!.summary).toBe("file-3.ts");
    expect(detail!.stream!.pendingTool).toEqual({ name: "bash", silentMs: 5 * 60_000, stale: true });
    const text = detailText(detail!, now, ZONE, "en");
    expect(text).toContain("Recent tool calls\n✓ read: file-3.ts");
    expect(text).toContain("✗ read: file-9.ts");
    expect(text).toMatch(/⋯ bash: deploy --token /);
    expect(text).toContain("⚠ bash has not returned for 5 min");
    expect(text).not.toContain("SECRETVALUE");
    expect(detailText(detail!, now, ZONE, "zh")).toContain("最近工具调用");
    // Without options no tool input leaves, as before.
    expect((await readTaskDetail(db.database, "t-5"))!.stream).toBeUndefined();
    expect(detailText((await readTaskDetail(db.database, "t-5"))!, now, ZONE, "en")).not.toContain("Recent tool calls");
  } finally {
    await db.close();
  }
});
