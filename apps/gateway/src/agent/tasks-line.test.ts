// Purpose: the [tasks] line names each task by its title and shows pending questions and suggestions in place of evidence, with bounded lengths.
import { describe, expect, test } from "bun:test";
import { tasksLine, tasksLineOf } from "./tasks-line";
import type { History } from "./history";

describe("tasksLine", () => {
  test("no tasks: no line", () => {
    expect(tasksLine([], 0)).toBeUndefined();
    expect(tasksLine([], 2)).toBeUndefined();
  });

  test("one task", () => {
    expect(tasksLine([{ id: "t1", title: "fix login", evidence: "fix login", status: "running" }], 0)).toBe('[tasks] t1 running "fix login": fix login');
  });

  test("three tasks and pending approvals", () => {
    const rows = [
      { id: "t1", title: "first", evidence: "a", status: "running" },
      { id: "t2", title: "second", evidence: "b", status: "waiting_user" },
      { id: "t3", title: "third", evidence: "c", status: "starting" },
    ];
    expect(tasksLine(rows, 2)).toBe('[tasks] t1 running "first": a; t2 waiting_user "second": b; t3 starting "third": c; approvals waiting: 2');
  });

  test("from history: finished tasks and answered approvals are left out", () => {
    const task = (id: string, status: string) => ({
      id, title: id, agent: "pi", status, startedAt: 0, durationMs: null, costUsd: null, summary: null, verdicts: [],
    });
    const approval = (decision: "pending" | "allow") => ({
      id: "r", taskId: "t1", at: 0, summary: "", command: "", risk: "normal" as const, decision,
      via: null, heardText: null, answeredAt: null,
    });
    const history: History = {
      day: "d", timeZone: "UTC",
      tasks: [task("t1", "running"), task("t2", "completed")],
      approvals: [approval("pending"), approval("allow")],
    };
    expect(tasksLineOf(history)).toBe('[tasks] t1 running "t1"; approvals waiting: 1');
  });

  test("a waiting task's question and suggestions replace evidence and are cut to 200 characters", () => {
    const question = { text: "Which database?", options: ["SQLite", "DuckDB"] };
    const history: History = { day: "d", timeZone: "UTC", approvals: [], tasks: [{
      id: "t1", title: "title", agent: "pi", status: "waiting_user", startedAt: 0,
      durationMs: null, costUsd: null, summary: "old evidence", verdicts: [], question,
    }] };
    expect(tasksLineOf(history)).toBe('[tasks] t1 waiting_user "title": question: Which database? (suggested: SQLite | DuckDB)');
    question.text = "字".repeat(190);
    expect(tasksLineOf(history)).toBe(`[tasks] t1 waiting_user "title": ${`question: ${question.text} (suggested: SQLite | DuckDB)`.slice(0, 200)}`);
    history.tasks[0]!.status = "running";
    expect(tasksLineOf(history)).toBe('[tasks] t1 running "title": old evidence');
  });

  test("the last evidence is listed, cut to 80 characters; no evidence, no tail", () => {
    const task = (summary: string | null) => ({
      id: "t1", title: "the title", agent: "pi", status: "running", startedAt: 0, durationMs: null, costUsd: null, summary, verdicts: [],
    });
    const line = (summary: string | null) => tasksLineOf({ day: "d", timeZone: "UTC", tasks: [task(summary)], approvals: [] });
    expect(line("editing foo.ts")).toBe('[tasks] t1 running "the title": editing foo.ts');
    expect(line("x".repeat(100))).toBe(`[tasks] t1 running "the title": ${"x".repeat(80)}`);
    expect(line(null)).toBe('[tasks] t1 running "the title"');
  });

  test("a task that reported still shows its title", () => {
    const history: History = { day: "d", timeZone: "UTC", approvals: [], tasks: [{
      id: "t1", title: "整理照片", agent: "pi", status: "running", startedAt: 0,
      durationMs: null, costUsd: null, summary: "editing foo.ts", verdicts: [],
    }] };
    expect(tasksLineOf(history)).toBe('[tasks] t1 running "整理照片": editing foo.ts');
  });

  test("a title longer than 60 characters is cut", () => {
    const history: History = { day: "d", timeZone: "UTC", approvals: [], tasks: [{
      id: "t1", title: "y".repeat(100), agent: "pi", status: "starting", startedAt: 0,
      durationMs: null, costUsd: null, summary: null, verdicts: [],
    }] };
    expect(tasksLineOf(history)).toBe(`[tasks] t1 starting "${"y".repeat(60)}"`);
  });
});
