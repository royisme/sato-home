// Purpose: the isolated maintenance compaction turn (d-compact-isolation-1) writes only the summary row, offers only conversation_read and compact_conversation bound to its own conversation, refuses a summary once aborted, records its prompt as compact-<conv>, and carries no spoken-reply or deferred-tools line.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { getCurrentTools, type Context, type ToolResultMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createJournal, type Conv } from "../coordinator/journal";
import { createThreads } from "../coordinator/threads";
import { openDb } from "../db/open";
import { createCompactTurn, MAX_COMPACT_ROUNDS } from "./compact-turn";
import { VOICE_LINE } from "./context";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const rig = async (responses: ReturnType<typeof fauxAssistantMessage>[], options: { abortOnExisting?: number } = {}) => {
  const db = await openDb(":memory:");
  cleanup.push(() => db.close());
  const home = mkdtempSync(join(tmpdir(), "d-compact-isolation-1-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const journal = createJournal(db.database, () => 1000);
  const realThreads = createThreads(db.database);
  const controller = new AbortController();
  let existingCalls = 0;
  const threads = {
    label: realThreads.label,
    // The seam a test uses to stop the turn between two tool calls of one round.
    existing: (text: string) => {
      existingCalls += 1;
      if (existingCalls === options.abortOnExisting) controller.abort();
      return realThreads.existing(text);
    },
  };
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses(responses);
  const requests: Context[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const turn = createCompactTurn({
    context: {
      journal, label: realThreads.label, system: () => "SYSTEM", threads: () => [],
      tasksLine: async () => undefined, deferredLine: async () => "[deferred] DEFERRED TOOLS",
      speech: () => "[speech] SPEECH FACTS", oneMind: () => true, timeZone: "UTC", now: () => 1000,
    },
    database: db.database,
    threads,
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      streamSimple: (given, context, streamOptions) => {
        requests.push(structuredClone(context));
        return registry.streamSimple(given, context, streamOptions);
      },
    },
    promptDir: home,
    peek: journal,
    onStage: (stage, fields) => void stages.push({ stage, ...(fields === undefined ? {} : { fields }) }),
  });
  const rows = () => db.database.all<{ seq: number; kind: string; conv: string }>("SELECT seq, kind, conv FROM ha_events ORDER BY seq");
  const records = () => readdirSync(join(home, "logs")).flatMap((name) =>
    readFileSync(join(home, "logs", name), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { kind: string }).kind));
  const lastToolResults = () => (requests.at(-1)?.messages ?? []).filter((message): message is ToolResultMessage => message.role === "toolResult")
    .map((message) => ({ name: message.toolName, text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""), isError: message.isError }));
  return { db, journal, turn, controller, requests, stages, rows, records, lastToolResults };
};

const seed = async (s: Awaited<ReturnType<typeof rig>>, conv: Conv) => {
  const first = await s.journal.add({ kind: "owner_said", conv, payload: { text: "first words" } });
  const second = await s.journal.add({ kind: "agent_said", conv, payload: { full: "a reply", reply_to: first } });
  return { first, second };
};

test("a compaction writes only the summary row: no wake, no agent_said, newest and since unchanged, prompt under compact-<conv>, no voice or deferred line", async () => {
  // The seeded lines are #1 and #2 of a fresh database, so the summary reaches #2.
  const t = await rig([
    fauxAssistantMessage([fauxToolCall("compact_conversation", { conversation: "device", summary: "the gist", through: 2 })], { stopReason: "toolUse" }),
    fauxAssistantMessage("never requested"),
  ]);
  const lines = await seed(t, "device");
  expect(lines).toEqual({ first: 1, second: 2 });
  const newestBefore = await t.journal.newest("device");
  const sinceBefore = await t.journal.since("device");
  const before = await t.rows();
  const result = await t.turn.run({ conv: "device", input: "[idle-compact] facts", signal: t.controller.signal });
  expect(result).toEqual({ outcome: "compacted", rounds: 1 });
  const after = await t.rows();
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.slice(before.length).map((row) => [row.kind, row.conv])).toEqual([["summary", "device"]]);
  expect(await t.journal.newest("device")).toEqual(newestBefore);
  expect(await t.journal.since("device")).toEqual(sinceBefore);
  expect(t.records()).toEqual(["compact-device"]);
  expect(t.requests).toHaveLength(1);
  expect(getCurrentTools(t.requests[0]!.messages).map((tool) => tool.name)).toEqual(["conversation_read", "compact_conversation"]);
  const trigger = t.requests[0]!.messages.at(-1);
  const triggerText = typeof trigger?.content === "string" ? trigger.content : "";
  expect(triggerText).toContain("[idle-compact] facts");
  expect(triggerText).not.toContain(VOICE_LINE);
  expect(triggerText).not.toContain("SPEECH FACTS");
  expect(triggerText).not.toContain("DEFERRED TOOLS");
  expect(t.stages).toEqual([{ stage: "compact_turn_done", fields: { conv: "device", outcome: "compacted", rounds: 1 } }]);
});

test("a disallowed tool and another conversation are refused, and nothing is written", async () => {
  const s = await rig([
    fauxAssistantMessage([
      fauxToolCall("bash", { command: "rm -rf /" }),
      fauxToolCall("telegram_send_message", { text: "hi" }),
      fauxToolCall("conversation_read", { conversation: "page" }),
      fauxToolCall("compact_conversation", { conversation: "page", summary: "other", through: 1 }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("nothing to do")]),
  ]);
  await seed(s, "telegram");
  await seed(s, "page");
  const before = await s.rows();
  const result = await s.turn.run({ conv: "telegram", input: "[idle-compact] facts", signal: s.controller.signal });
  expect(result).toEqual({ outcome: "no_change", rounds: 2 });
  expect(await s.rows()).toEqual(before);
  expect(s.lastToolResults()).toEqual([
    { name: "bash", text: "Tool bash not found", isError: true },
    { name: "telegram_send_message", text: "Tool telegram_send_message not found", isError: true },
    { name: "conversation_read", text: "refused: this turn may only use conversation_read on telegram.", isError: true },
    { name: "compact_conversation", text: "refused: this turn may only use compact_conversation on telegram.", isError: true },
  ]);
});

test("an aborted signal keeps compact_conversation from writing and returns aborted", async () => {
  const s = await rig([
    fauxAssistantMessage([
      fauxToolCall("conversation_read", { conversation: "telegram" }),
      fauxToolCall("compact_conversation", { conversation: "telegram", summary: "late", through: 1 }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("never requested"),
  ], { abortOnExisting: 1 });
  await seed(s, "telegram");
  const before = await s.rows();
  const result = await s.turn.run({ conv: "telegram", input: "[idle-compact] facts", signal: s.controller.signal });
  expect(result.outcome).toBe("aborted");
  expect(await s.rows()).toEqual(before);
  expect(s.requests).toHaveLength(1);
});

test("a reply with no tool call is no_change and writes no row", async () => {
  const s = await rig([fauxAssistantMessage("[SILENT]")]);
  await seed(s, "chat");
  const before = await s.rows();
  const result = await s.turn.run({ conv: "chat", input: "[idle-compact] facts", signal: s.controller.signal });
  expect(result).toEqual({ outcome: "no_change", rounds: 1 });
  expect(await s.rows()).toEqual(before);
});

test("the rounds are bounded by MAX_COMPACT_ROUNDS", async () => {
  const reads = Array.from({ length: MAX_COMPACT_ROUNDS + 2 }, () =>
    fauxAssistantMessage([fauxToolCall("conversation_read", { conversation: "chat" })], { stopReason: "toolUse" }));
  const s = await rig(reads);
  await seed(s, "chat");
  const result = await s.turn.run({ conv: "chat", input: "[idle-compact] facts", signal: s.controller.signal });
  expect(result).toEqual({ outcome: "no_change", rounds: MAX_COMPACT_ROUNDS });
});

test("candidate mode keeps the summary in memory: no row, the window's head unmoved, a through past maxThrough refused", async () => {
  const s = await rig([
    fauxAssistantMessage([fauxToolCall("compact_conversation", { conversation: "telegram", summary: "too far", through: 4 })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("compact_conversation", { conversation: "telegram", summary: "the gist", through: 2 })], { stopReason: "toolUse" }),
    fauxAssistantMessage("never requested"),
  ]);
  await seed(s, "telegram");
  await seed(s, "telegram");
  const window = await s.journal.history("telegram", 30);
  const before = await s.rows();
  const result = await s.turn.generateCandidate({ conv: "telegram", input: "[staged-compact] facts", signal: s.controller.signal, maxThrough: 2 });
  expect(result).toEqual({ outcome: "staged", rounds: 2, candidate: { summaryText: "the gist", through: 2 } });
  expect(await s.rows()).toEqual(before);
  expect((await s.journal.peekHistory("telegram", 30)).anchor).toBe(window[0]!.seq);
  expect(s.lastToolResults()).toEqual([
    { name: "compact_conversation", text: "refused: line #4 is among the recent turns of telegram kept verbatim; a summary here reaches at most line #2.", isError: false },
  ]);
  expect(s.stages.at(-1)).toEqual({ stage: "compact_turn_done", fields: { conv: "telegram", outcome: "compacted", rounds: 2, mode: "candidate" } });
});
