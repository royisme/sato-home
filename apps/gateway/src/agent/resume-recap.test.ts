// A deterministic table over stored rows: missing fields, last events, cuts, owner words and time.

import { expect, test } from "bun:test";
import { resumeRecap, type RecapEvent, type RecapTask } from "./resume-recap";

const event = (kind: string, payload: unknown, at = "2026-11-05T14:00:00"): RecapEvent => ({
  kind,
  payload: JSON.stringify(payload),
  created_at: Date.parse(at),
});
const use = (tool: string, input?: unknown) => event("tool_use", { tool, input });
const result = (text: string) => event("tool_result", { text });
const steer = (text: string, at?: string) => event("steer", { text, mode: "append", result: "received" }, at);
const HEADER = "Resumed after a restart. Context:";
const STOP = "Stopped at 2026-11-05 14:00.";

type Case = { name: string; task: RecapTask; history: RecapEvent[]; lines: string[] };
const cases: Case[] = [
  { name: "no invented fields", task: {}, history: [], lines: [] },
  { name: "objective without history", task: { objective: "fix the check" }, history: [], lines: ["Objective: fix the check"] },
  {
    name: "all fields from history",
    task: { objective: "fix the check" },
    history: [
      event("created", { objective: "fix the check" }, "2026-11-05T13:40:00"),
      steer("keep it small"),
      use("Bash", { command: "bun test" }),
      result("1 test passed"),
      steer("fix lint too", "2026-11-05T14:01:00"),
    ],
    lines: [
      "Objective: fix the check",
      'Last tool call: Bash {"command":"bun test"}',
      "Last tool result: 1 test passed",
      "Owner's words:", '- "keep it small"', '- "fix lint too"',
      "Stopped at 2026-11-05 14:01.",
    ],
  },
  {
    name: "missing event fields omitted",
    task: {},
    history: [event("tool_use", {}), event("tool_result", {}), steer("")],
    lines: [STOP],
  },
  {
    name: "missing input is not invented as null",
    task: {}, history: [use("Read")], lines: ["Last tool call: Read", STOP],
  },
  {
    name: "only last call and result",
    task: {},
    history: [use("Bash", { command: "old" }), result("old"), use("Read", { path: "a.ts" }), result("latest")],
    lines: ['Last tool call: Read {"path":"a.ts"}', "Last tool result: latest", STOP],
  },
  {
    name: "tool result first 200 characters",
    task: {}, history: [result("x".repeat(300))],
    lines: [`Last tool result: ${"x".repeat(200)}`, STOP],
  },
  {
    name: "short tool input",
    task: {}, history: [use("Write", { path: "a", text: "y".repeat(400) })],
    lines: [`Last tool call: Write ${JSON.stringify({ path: "a", text: "y".repeat(400) }).slice(0, 200)}`, STOP],
  },
  {
    name: "secret-bearing result omitted like a memory note",
    task: {}, history: [result(`the key is ${["sk", "abcdefgh12345678"].join("-")}`)], lines: [STOP],
  },
  {
    name: "scan precedes cutoff inside a secret",
    task: {}, history: [result(`${"x".repeat(195)} ${["sk", "abcdefgh12345678"].join("-")}`)], lines: [STOP],
  },
  {
    name: "secret-key input redacted",
    task: {}, history: [use("Write", { api_key: "private-value", path: "a" })],
    lines: ['Last tool call: Write {"api_key":"[redacted]","path":"a"}', STOP],
  },
  {
    name: "last three owner words-lines quoted, other text excluded",
    task: {},
    history: [steer("first"), steer("second"), steer("third\nnext line"), steer("fourth"), event("progress", { text: "executor" })],
    lines: ["Owner's words:", '- "second"', '- "third\\nnext line"', '- "fourth"', STOP],
  },
];

test.each(cases)("resumeRecap: $name", ({ task, history, lines }) => {
  const original = JSON.stringify({ task, history });
  expect(resumeRecap(task, history)).toBe([HEADER, ...lines].join("\n"));
  expect(JSON.stringify({ task, history })).toBe(original);
});
