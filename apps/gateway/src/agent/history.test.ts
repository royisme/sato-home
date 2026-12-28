// The Today sheet's read (s-ui-a): today's approvals and tasks out of `ha_requests`, `ha_tasks`
// and `ha_task_events`, mapped in code — the duration, the cost and the day window are never the
// model's to say. Caller: `bun test`; the real caller is run.ts's `VoiceLoopOptions.history`.

import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import { readHistory, type HistoryApproval } from "./history";

/** The day under test: 2026-11-05 in UTC, so the window is two clean UTC midnights. */
const DAY_START = Date.UTC(2026, 10, 5);
const NOW = DAY_START + 12 * 60 * 60 * 1000;

const setup = async () => {
  const db = await openDb(":memory:");
  const task = (id: string, createdAt: number, state = "running", objective = `objective ${id}`) =>
    db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state,
         executor, last_evidence_text, created_at)
       VALUES (?, 'demo', ?, ?, '[]', '[]', ?, 'pi', ?, ?)`,
      id,
      `key-${id}`,
      objective,
      state,
      `evidence ${id}`,
      createdAt,
    );
  const result = (taskId: string, at: number, costUsd: number) =>
    db.database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, 2, 'result', ?, ?)",
      taskId,
      JSON.stringify({ type: "result", ok: true, text: "done", costUsd }),
      at,
    );
  const request = (
    id: string,
    taskId: string,
    createdAt: number,
    status = "pending",
    audit: { via?: "voice" | "page"; heard?: string; answeredAt?: number } = {},
  ) =>
    db.database.run(
      `INSERT INTO ha_requests (id, task, kind, task_revision, tool, input_redacted, action_digest,
         spoken_prompt, status, expires_at, created_at, answered_at, answered_via, heard_text)
       VALUES (?, ?, 'approval', 1, 'Bash', ?, 'digest', 'may I run this?', ?, ?, ?, ?, ?, ?)`,
      id,
      taskId,
      '{"command":"bun test"}',
      status,
      createdAt + 3600_000,
      createdAt,
      audit.answeredAt ?? null,
      audit.via ?? null,
      audit.heard ?? null,
    );
  const read = () => readHistory(db.database, NOW, "UTC", "/tmp");
  return { db, task, result, request, read };
};

test("a task with a result maps to its duration and cost; a running one has neither", async () => {
  const s = await setup();
  await s.task("t-done", DAY_START + 3600_000, "completed");
  s.result("t-done", DAY_START + 3600_000 + 480_000, 0.04);
  await s.task("t-live", DAY_START + 2 * 3600_000);

  const history = await s.read();
  expect(history.day).toBe("2026-11-05");
  expect(history.timeZone).toBe("UTC");
  const done = history.tasks.find((task) => task.id === "t-done");
  expect(done).toMatchObject({
    title: "objective t-done",
    agent: "pi",
    status: "completed",
    startedAt: DAY_START + 3600_000,
    durationMs: 480_000,
    costUsd: 0.04,
    summary: "evidence t-done",
  });
  expect(history.tasks.find((task) => task.id === "t-live")?.durationMs).toBeNull();
});

test("a request answered by voice carries the decision, the channel and the words heard", async () => {
  const s = await setup();
  await s.task("t-1", DAY_START);
  const answeredAt = DAY_START + 60_000;
  s.request("r-voice", "t-1", DAY_START + 30_000, "approved", {
    via: "voice",
    heard: "可以",
    answeredAt,
  });
  s.request("r-old", "t-1", DAY_START + 20_000, "expired");

  const [voice, expired] = (await s.read()).approvals as [HistoryApproval, HistoryApproval];
  expect(voice).toMatchObject({
    id: "r-voice",
    taskId: "t-1",
    at: DAY_START + 30_000,
    summary: "bun test",
    command: '{"command":"bun test"}',
    risk: "normal",
    decision: "allow",
    via: "voice",
    heardText: "可以",
    answeredAt,
  });
  expect(expired).toMatchObject({ id: "r-old", decision: "expired", via: null, heardText: null });
});

test("a row from yesterday is not today's, and 60 rows give 50, newest first", async () => {
  const s = await setup();
  await s.task("t-count", DAY_START);
  s.request("r-yesterday", "t-count", DAY_START - 1000);
  for (let index = 1; index <= 60; index++) s.request(`r-${index}`, "t-count", DAY_START + index * 1000);

  const approvals = (await s.read()).approvals;
  expect(approvals).toHaveLength(50);
  expect(approvals[0]?.id).toBe("r-60");
  expect(approvals[49]?.id).toBe("r-11");
  expect(approvals.some((approval) => approval.id === "r-yesterday")).toBe(false);
});

test("today's verdicts ride on each task, oldest first (s-sbx-5)", async () => {
  const s = await setup();
  await s.task("t-done", DAY_START + 3600_000, "completed");
  await s.db.database.run(
    `INSERT INTO ha_verdicts (task, seq, class, layer, verdict, tool, input_redacted, reason, created_at)
     VALUES ('t-done', 2, NULL, 'rule', 'ask', 'Bash', '{"command":"git push"}', 'git push publishes work', ?),
            ('t-done', 1, NULL, 'rule', 'allow', 'Bash', '{"command":"bun test"}', 'inside the sandbox', ?)`,
    DAY_START + 3700_000,
    DAY_START + 3600_000,
  );
  const history = await s.read();
  expect(history.tasks.find((task) => task.id === "t-done")?.verdicts.map((row) => [row.seq, row.verdict, row.tool]))
    .toEqual([[1, "allow", "Bash"], [2, "ask", "Bash"]]);
  await s.db.close();
});

test("a busy early task cannot hide a later task's verdicts (s-sbx-5)", async () => {
  const s = await setup();
  await s.task("t-busy", DAY_START + 3600_000, "completed");
  await s.task("t-late", DAY_START + 3700_000, "completed");
  for (let seq = 1; seq <= 205; seq += 1) {
    await s.db.database.run(
      `INSERT INTO ha_verdicts (task, seq, layer, verdict, tool, created_at) VALUES ('t-busy', ?, 'rule', 'allow', 'Bash', ?)`,
      seq,
      DAY_START + 3600_000 + seq,
    );
  }
  await s.db.database.run(
    `INSERT INTO ha_verdicts (task, seq, layer, verdict, tool, created_at) VALUES ('t-late', 1, 'rule', 'ask', 'Write', ?)`,
    DAY_START + 4000_000,
  );
  const history = await s.read();
  expect(history.tasks.find((task) => task.id === "t-late")?.verdicts.map((row) => row.seq)).toEqual([1]);
  expect(history.tasks.find((task) => task.id === "t-busy")?.verdicts).toHaveLength(200);
  await s.db.close();
});

test("a task's title is the stored title; a blank or missing one falls back to the objective's first line", async () => {
  const s = await setup();
  await s.task("t-titled", DAY_START + 3600_000, "running", "Download the novel 罪案追凶 from chapter 1024");
  await s.db.database.run("UPDATE ha_tasks SET title = ? WHERE id = ?", "下载罪案追凶", "t-titled");
  await s.task("t-old", DAY_START + 2 * 3600_000, "running", "  fix the login test\nthen the logout test");
  await s.task("t-blank", DAY_START + 3 * 3600_000, "running", "check the build\nand the lint");
  await s.db.database.run("UPDATE ha_tasks SET title = '   ' WHERE id = ?", "t-blank");

  const titles = Object.fromEntries((await s.read()).tasks.map((task) => [task.id, task.title]));
  expect(titles).toEqual({
    "t-titled": "下载罪案追凶",
    "t-old": "fix the login test",
    "t-blank": "check the build",
  });
});

test("a running task's report_progress line replaces its evidence in the summary (s-prog-6)", async () => {
  const s = await setup();
  await s.task("t-a", DAY_START + 3600_000);
  await s.task("t-b", DAY_START + 2 * 3600_000);
  const live = (id: string) =>
    id === "t-a" ? { tools: [], line: "", moves: 0, movedAt: 0, report: "downloading (3/10)" } : undefined;
  const history = await readHistory(db(s), NOW, "UTC", "/tmp", live);
  expect(history.tasks.find((task) => task.id === "t-a")?.summary).toBe("downloading (3/10)");
  expect(history.tasks.find((task) => task.id === "t-b")?.summary).toBe("evidence t-b");
});
test("history reads only a pending, unexpired question for each task, including one asked yesterday", async () => {
  const s = await setup();
  try {
    await s.task("t-q", DAY_START, "waiting_user");
    await s.task("t-expired", DAY_START, "waiting_user");
    await s.task("t-answered", DAY_START, "running");
    for (const [id, task, status, expiry] of [
      ["q-old", "t-q", "answered", NOW + 1],
      ["q-live", "t-q", "pending", NOW + 1],
      ["q-expired", "t-expired", "pending", NOW],
      ["q-answered", "t-answered", "answered", NOW + 1],
    ] as const) {
      await s.db.database.run(
        `INSERT INTO ha_requests (id, task, kind, task_revision, input_redacted, action_digest,
          spoken_prompt, status, expires_at, created_at)
         VALUES (?, ?, 'question', 1, '["A","B"]', 'digest', 'Which one?', ?, ?, ?)`,
        id, task, status, expiry, id === "q-live" ? DAY_START - 1 : DAY_START,
      );
    }
    await s.request("approval", "t-answered", DAY_START, "approved");
    const history = await s.read();
    expect(history.approvals.map((row) => row.id)).toEqual(["approval"]);
    expect(history.tasks.find((task) => task.id === "t-q")?.question).toEqual({ text: "Which one?", options: ["A", "B"] });
    expect(history.tasks.find((task) => task.id === "t-expired")?.question).toBeUndefined();
    expect(history.tasks.find((task) => task.id === "t-answered")?.question).toBeUndefined();
  } finally {
    await s.db.close();
  }
});

const db = (s: { db: { database: Parameters<typeof readHistory>[0] } }) => s.db.database;
