// `/verdicts` (s-sbx-5): the owner's review of the gate's own decisions, read from `ha_verdicts`.
// The default is the newest task that has verdicts; an explicit id names one; nothing is decided
// and no rule changes. Caller: `bun test`.

import { expect, test } from "bun:test";
import { openDb } from "../../db/open";
import { readVerdicts } from "../../agent/verdicts";
import { createTelegramVerdicts, verdictsText } from "./telegram-verdicts";

const setup = async () => {
  const db = await openDb(":memory:");
  const task = (id: string, at: number) =>
    db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, executor, created_at)
       VALUES (?, 'demo', ?, 'fix it', '[]', '[]', 'running', 'pi', ?)`,
      id, `key-${id}`, at,
    );
  const verdict = (
    taskId: string, seq: number, verdict: "allow" | "ask" | "deny", over: Partial<{
      layer: "rule" | "reviewer" | "owner"; class: string | null; tool: string; input: string | null;
      reason: string | null; model: string | null; ms: number | null; at: number;
    }> = {},
  ) =>
    db.database.run(
      `INSERT INTO ha_verdicts (task, seq, class, layer, verdict, tool, input_redacted, reason, model, ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      taskId, seq, over.class ?? null, over.layer ?? "rule", verdict, over.tool ?? "Bash",
      over.input ?? '{"command":"mkdir x"}', over.reason ?? "inside the sandbox", over.model ?? null,
      over.ms ?? null, over.at ?? 1_000,
    );
  return { db, task, verdict, commands: createTelegramVerdicts({ database: db.database, language: () => "en" }) };
};

test("/verdicts with no argument reads the newest task that has verdicts", async () => {
  const s = await setup();
  try {
    await s.task("t-old", 1_000);
    await s.task("t-new", 2_000);
    await s.verdict("t-old", 1, "allow", { at: 1_500 });
    await s.verdict("t-new", 1, "ask", { at: 2_500, tool: "Write", input: '{"file_path":"/tmp/x"}' });
    const text = await s.commands();
    expect(text).toContain("t-new");
    expect(text).not.toContain("t-old");
    expect(text).toContain("ask rule Write");
  } finally { await s.db.close(); }
});

test("/verdicts <task> prints newest first with each action and reason", async () => {
  const s = await setup();
  try {
    await s.task("t-1", 1_000);
    await s.verdict("t-1", 1, "allow", { reason: "inside the sandbox" });
    await s.verdict("t-1", 2, "ask", { layer: "reviewer", class: "write", tool: "Write", input: '{"file_path":"/tmp/out.txt"}', reason: "scratch file", model: "magpie/codex/gpt-6.1-terra", ms: 900, at: 2_000 });
    const text = await s.commands("t-1");
    expect(text.indexOf("#2")).toBeLessThan(text.indexOf("#1"));
    expect(text).toContain("/tmp/out.txt");
    expect(text).toContain("scratch file");
    expect(text).toContain("inside the sandbox");
    const rows = await readVerdicts(s.db.database, "t-1");
    expect(rows.map((row) => [row.seq, row.layer, row.verdict])).toEqual([[2, "reviewer", "ask"], [1, "rule", "allow"]]);
  } finally { await s.db.close(); }
});

test("/verdicts answers an unknown task and an empty table without reading rows", async () => {
  const s = await setup();
  try {
    expect(await s.commands("nope")).toBe("Unknown task nope.");
    expect(await s.commands()).toBe("No verdicts yet.");
    await s.task("t-1", 1_000);
    expect(await s.commands("t-1")).toBe("No verdicts for task t-1.");
  } finally { await s.db.close(); }
});

test("/verdicts shows a path and never the content or the command of an input", async () => {
  const s = await setup();
  try {
    await s.task("t-1", 1_000);
    await s.verdict("t-1", 1, "allow", { tool: "Write", input: '{"file_path":"/tmp/a.txt","content":"PRIVATE-FILE-BODY"}' });
    await s.verdict("t-1", 2, "allow", { tool: "Bash", input: '{"command":"curl -H token=SECRET-IN-COMMAND x"}' });
    const text = await s.commands("t-1");
    expect(text).toContain("/tmp/a.txt");
    expect(text).not.toContain("PRIVATE-FILE-BODY");
    expect(text).not.toContain("SECRET-IN-COMMAND");
    expect(text).not.toContain("curl");
    const rows = await readVerdicts(s.db.database, "t-1");
    expect(JSON.stringify(rows)).not.toContain("PRIVATE-FILE-BODY");
    expect(JSON.stringify(rows)).not.toContain("SECRET-IN-COMMAND");
  } finally { await s.db.close(); }
});

test("the row text is built from the stored row, never from a model's words", () => {
  const text = verdictsText("t-1", [{
    seq: 3, at: 0, layer: "rule", verdict: "deny", class: null, tool: "Bash",
    path: null, reason: "privilege escalation", model: null, ms: null,
  }], "zh");
  expect(text).toContain("审批记录 t-1");
  expect(text).toContain("#3 deny rule Bash");
  expect(text).toContain("privilege escalation");
});
