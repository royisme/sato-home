// Purpose: a controller turn's context holds its parts in the stated order, leaves an empty part out, keeps the limits (k-coord-1), reads [features] at turn start (k-ctltools-1), places recent daily notes only in brain turns' trailing facts (d-recentnotes-1), leaves later replies to later words out of the history (d-mouthorder-1), states the lines between a summary and the window after the summary (k-idlefacts-1), and places the live host card at the start of the facts message with system fixed (k-stableprefix-1); the two minds share one context and differ only in their host lines (k-mind-1), and one-mind voice carries only its delivery fact (k-onemind-1); a brain turn alone carries the [skills] index beside [features] (k-skillindex-1) and the [topics] index right after [skills] (k-topicindex-1).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJournal, type JournalEvent, type OtherLine } from "../coordinator/journal";
import { openDb } from "../db/open";
import { deferredLine } from "../agent/conversation-prompts";
import { featureIndex, listFeatures } from "../agent/features";
import { skillIndex } from "../agent/skill-index";
import { topicIndex } from "../agent/topic-index";
import { RECENT_NOTES_CAP, recentNotes } from "../agent/recent-notes";
import { TELEGRAM_VOICE_TAG } from "../channels/telegram/telegram-tags";
import { buildContext, gapLine, BRAIN_HISTORY_CHARS, BRAIN_LINE, CONVERSATION_LINE, MOUTH_LINE, MOUTH_ALONE_LINE, MOUTH_HANDOFF_LINE, NOTES_LINE, OTHERS_CUT, OTHERS_ROWS, summaryLabel, toneLine, VOICE_HISTORY_CHARS, VOICE_LINE, WAKE_HOST_START, wakeFacts, wakeInput, type ContextDeps } from "./context";
import type { NamedFile } from "../agent/deliverables";

/** 2026-11-13 14:05 UTC. */
const AT = Date.parse("2026-11-13T14:05:00Z");

/** The brain's line, word for word as k-mind-1 gives it (a literal, so a reworded constant fails). */
const BRAIN = "[mind] You are answering as your brain: with your tools, after thinking. While you think, your mouth answers the owner at once; your reply is told when this conversation is next quiet, after anything said meanwhile.";
/** The mouth's line, word for word (k-mind-1). */
const MOUTH = "[mind] You are answering as your mouth: at once, with no tools; the tools named here are your brain's. Your brain gets these words, with the same context, when this reply ends; what it says reaches the owner after this reply.";

const event = (over: Partial<JournalEvent> & Pick<JournalEvent, "seq" | "kind">): JournalEvent => ({
  at: AT,
  conv: "telegram",
  task: null,
  payload: {},
  ...over,
});

const deps = (over: Partial<ContextDeps> = {}) => {
  const asked: unknown[] = [];
  const base: ContextDeps = {
    journal: {
      history: async (conv, budget) => {
        asked.push(["history", conv, budget]);
        return [
          event({ seq: 1, kind: "owner_said", payload: { text: "earlier" } }),
          event({ seq: 2, kind: "agent_said", payload: { full: "earlier reply" } }),
          // The trigger itself and a message queued after it are not history yet.
          event({ seq: 5, kind: "owner_said", payload: { text: "[message_id 9]\nnow" } }),
          event({ seq: 6, kind: "owner_said", payload: { text: "queued" } }),
        ];
      },
      others: async (conv, n, cut): Promise<OtherLine[]> => {
        asked.push(["others", conv, n, cut]);
        return [{ seq: 3, at: AT, conv: "page", kind: "owner_said", text: "page words" }];
      },
      since: async (conv) => {
        asked.push(["since", conv]);
        return Array.from({ length: 25 }, (_, index) =>
          event({ seq: 10 + index, kind: "task_progress", conv: null, task: "t-1", payload: { text: `${index}:${"p".repeat(300)}` } }));
      },
    },
    system: () => "SYSTEM",
    threads: () => [],
    label: (conv) => conv,
    tasksLine: async () => "[tasks] t-1 running",
    deferredLine: async () => "[deferred] web_fetch",
    timeZone: "UTC",
    now: () => AT,
    ...over,
  };
  return { deps: base, asked };
};

test("the parts appear in the stated order, after the history, and the trigger ends the last message", async () => {
  const { deps: given, asked } = deps();
  const context = await buildContext(given, "telegram", { seq: 5, text: "[message_id 9]\nnow" });
  expect(context.system).toBe("SYSTEM");
  expect(context.messages.slice(0, 2)).toEqual([
    { role: "user", text: "earlier" },
    { role: "assistant", text: "earlier reply" },
  ]);
  expect(context.messages).toHaveLength(3);
  const [conversation, ...lines] = context.messages[2]!.text.split("\n");
  expect(conversation).toBe(CONVERSATION_LINE);
  expect(lines[0]).toBe("[now] Friday 2026-11-13 14:05 (UTC)");
  expect(lines[1]).toBe("[others] The newest lines of your other conversations, oldest first:");
  expect(lines[2]).toBe("page owner 14:05: page words");
  expect(lines[3]).toBe("[since] Task events since your last reply here, oldest first:");
  // The newest 20 of 25 task rows, each cut to 200 characters.
  const since = lines.slice(4, 24);
  expect(since[0]!.startsWith("14:05 task t-1 task_progress: 5:")).toBe(true);
  expect(since.at(-1)!.startsWith("14:05 task t-1 task_progress: 24:")).toBe(true);
  expect(since.every((line) => line.length === "14:05 task t-1 task_progress: ".length + 200)).toBe(true);
  expect(lines.slice(24)).toEqual(["[tasks] t-1 running", "[deferred] web_fetch", "[message_id 9]", "now"]);
  expect(asked).toEqual([["history", "telegram", BRAIN_HISTORY_CHARS], ["others", "telegram", OTHERS_ROWS, OTHERS_CUT], ["since", "telegram"]]);
});

test("the facts come back by name in order, and their texts joined are the last message (k-ctxview-1)", async () => {
  const { deps: given } = deps();
  const context = await buildContext(given, "telegram", { seq: 5, text: "[message_id 9]\nnow" });
  expect(context.facts.map((fact) => fact.name)).toEqual(["conversation", "now", "others", "since", "tasks", "deferred", "trigger"]);
  expect(context.facts.map((fact) => fact.text).join("\n")).toBe(context.messages[2]!.text);
});

test("an empty part is left out", async () => {
  const { deps: given } = deps({
    journal: { history: async () => [], others: async () => [], since: async () => [] },
    tasksLine: async () => undefined,
    deferredLine: async () => undefined,
  });
  const context = await buildContext(given, "telegram", { seq: 1, text: "hi" });
  expect(context.messages).toEqual([
    {
      role: "user",
      text: `${CONVERSATION_LINE}\n[now] Friday 2026-11-13 14:05 (UTC)\nhi`,
    },
  ]);
});

test("wake facts form context part 7 verbatim, with no title or Files line when absent", async () => {
  const { deps: given } = deps({
    journal: { history: async () => [], others: async () => [], since: async () => [] },
    tasksLine: async () => "[tasks] t-1 failed",
    deferredLine: async () => "[deferred] telegram_send_file",
  });
  const trigger = wakeInput("telegram", [{ taskId: "t-1", title: null, kind: "failed", at: AT, text: "原文 42 `code` https://example.org/a file.ts", files: [], named: [] }], "UTC");
  const context = await buildContext(given, "telegram", { seq: 5, text: trigger });
  expect(context.messages[0]!.text).toBe([
    CONVERSATION_LINE,
    "[now] Friday 2026-11-13 14:05 (UTC)",
    "[tasks] t-1 failed",
    "[deferred] telegram_send_file",
    "[event] Task t-1, ended: failed, at 14:05. Its report, in the executor's own words:",
    "原文 42 `code` https://example.org/a file.ts",
    "This turn was started by the host because of the events above, not by the owner. Your reply goes to the owner on telegram. A reply that is empty or starts with [SILENT] sends nothing.",
  ].join("\n"));
});

test("in self a wake row of the history is a user message, the trigger row is left out, and the closing line and reminder block are exact (k-self-1)", async () => {
  const asked: unknown[] = [];
  const { deps: given } = deps({
    journal: {
      history: async () => [
        event({ seq: 1, kind: "wake", conv: "self", payload: { rows: ["n-0"], text: "[wake] earlier" } }),
        event({ seq: 2, kind: "agent_said", conv: "self", payload: { full: "kept reply" } }),
        event({ seq: 5, kind: "wake", conv: "self", payload: { rows: ["n-1"], text: "the trigger" } }),
      ],
      others: async () => [],
      since: async () => [],
    },
    tasksLine: async () => undefined,
    deferredLine: async (conv) => { asked.push(conv); return undefined; },
  });
  const trigger = wakeInput("self", [
    { kind: "self_input", at: AT, text: "[routine rt-1] Due Friday 2026-11-13 14:00; now Friday 2026-11-13 14:05. Repeat: daily. Kept as: news" },
    { kind: "reminder", at: AT, text: "买牛奶" },
  ], "UTC");
  const context = await buildContext(given, "self", { seq: 5, text: trigger });
  expect(asked).toEqual(["self"]);
  expect(context.messages.slice(0, 2)).toEqual([
    { role: "user", text: "[wake] earlier" },
    { role: "assistant", text: "kept reply" },
  ]);
  expect(context.messages).toHaveLength(3);
  expect(context.messages[2]!.text.split("\n").slice(2)).toEqual([
    "[routine rt-1] Due Friday 2026-11-13 14:00; now Friday 2026-11-13 14:05. Repeat: daily. Kept as: news",
    "[event] A reminder you kept is due, at 14:05. Its text:",
    "买牛奶",
    "This turn was started by the host because of the events above, not by the owner. This is your own conversation, self. Nobody hears or reads your reply; its text is kept as this conversation's history. Tool calls do not stay in the history; when this turn calls tools, a scrubbed trace of them is saved under turns/ and memory_search finds it.",
  ]);
});

test("a wake row's hop key changes no controller turn's input: buildContext for self is deep-equal with and without it (k-hop-1)", async () => {
  // Purpose: the chain's count rides on the wake row's payload, which no part of a turn's input
  // reads, so the input of every controller turn stays the same until a chain reaches the cap.
  const history = (hop?: number) => [
    event({ seq: 1, kind: "wake", conv: "self", payload: { rows: ["n-0"], text: "[wake] earlier", ...(hop === undefined ? {} : { hop }) } }),
    event({ seq: 2, kind: "agent_said", conv: "self", payload: { full: "kept reply" } }),
    event({ seq: 5, kind: "wake", conv: "self", payload: { rows: ["n-1"], text: "the trigger", ...(hop === undefined ? {} : { hop }) } }),
  ];
  const given = (rows: ReturnType<typeof history>) =>
    deps({
      journal: { history: async () => rows, others: async () => [], since: async () => [] },
      tasksLine: async () => undefined,
      deferredLine: async () => undefined,
    });
  const trigger = wakeInput("self", [{ kind: "reminder", at: AT, text: "买牛奶" }], "UTC");
  const plain = await buildContext(given(history()).deps, "self", { seq: 5, text: trigger });
  const counted = await buildContext(given(history(3)).deps, "self", { seq: 5, text: trigger });
  expect(counted).toEqual(plain);
});

test("a voice note's tag goes directly before the owner's words, so the agent knows they were transcribed", async () => {
  const { deps: given } = deps({
    journal: { history: async () => [], others: async () => [], since: async () => [] },
    tasksLine: async () => "[tasks] t-1 running",
    deferredLine: async () => undefined,
  });
  const context = await buildContext(given, "telegram", { seq: 5, text: "[message_id 9]\nturn on the light", tag: TELEGRAM_VOICE_TAG });
  expect(context.messages[0]!.text.split("\n").slice(2)).toEqual(["[tasks] t-1 running", TELEGRAM_VOICE_TAG, "[message_id 9]", "turn on the light"]);
});

test("the [features] line names a feature written after start and is absent when there is none (k-ctltools-1)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ha-features-line-"));
  try {
    const { deps: given } = deps({
      journal: { history: async () => [], others: async () => [], since: async () => [] },
      tasksLine: async () => undefined,
      deferredLine: async () => undefined,
      // The catalog is read through this seam at turn start, as `run.ts` wires it.
      features: () => listFeatures(root),
    });
    const none = await buildContext(given, "telegram", { seq: 1, text: "hi" });
    expect(none.messages[0]!.text).not.toContain("[features]");
    // Written after the deps were built: the next turn still names it, because the line is read at turn start.
    mkdirSync(join(root, "weekly_sheet"));
    writeFileSync(join(root, "weekly_sheet", "run"), "#!/bin/sh\n");
    const withFeature = await buildContext(given, "telegram", { seq: 2, text: "hi again" });
    expect(withFeature.messages[0]!.text.split("\n")).toEqual([
      CONVERSATION_LINE,
      "[features] Your features, run inside a task: weekly_sheet",
      "[now] Friday 2026-11-13 14:05 (UTC)",
      "hi again",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the [threads] line follows the features line and is absent with no thread; the system text is asked for the turn's conversation (k-thread-1)", async () => {
  // Purpose: prove the facts name every thread in one line after [features], and system(conv) gets the turn's conv.
  const asked: string[] = [];
  let threads: `thread:${string}`[] = [];
  const { deps: given } = deps({
    journal: { history: async () => [], others: async () => [], since: async () => [] },
    system: (conv) => { asked.push(conv); return "SYSTEM"; },
    threads: () => threads,
    tasksLine: async () => undefined,
    deferredLine: async () => undefined,
    features: () => ["weekly_sheet"],
  });
  const none = await buildContext(given, "telegram", { seq: 1, text: "hi" });
  expect(none.messages[0]!.text).not.toContain("[threads]");
  threads = ["thread:法语", "thread:面试"];
  const withThreads = await buildContext(given, "thread:法语", { seq: 2, text: "hi again" });
  expect(withThreads.messages[0]!.text.split("\n")).toEqual([
    CONVERSATION_LINE,
    "[features] Your features, run inside a task: weekly_sheet",
    "[threads] Your threads: thread:法语, thread:面试.",
    "[now] Friday 2026-11-13 14:05 (UTC)",
    "hi again",
  ]);
  expect(asked).toEqual(["telegram", "thread:法语"]);
});

test("a thread's wake ends with the thread's closing line (k-thread-1)", () => {
  // Purpose: prove wakeInput closes a thread's wake with the exact sentence for a thread, not a channel's.
  const lines = wakeInput("thread:法语", [{ kind: "note", at: AT, text: "[note] review the verbs" }], "UTC").split("\n");
  expect(lines.at(-1)).toBe("This turn was started by the host because of the events above, not by the owner. Your reply goes to the owner wherever a channel carries this thread; with none, nobody reads it, and its text is kept as this thread's history. A reply that is empty or starts with [SILENT] sends nothing.");
});

test("wakeFacts keeps a wake's events and drops the [event] tags and the host's instruction, for every closing (d-pagetext-1)", () => {
  // Purpose: prove the page reads a wake row's facts: the event blocks without their `[event] ` prefixes, a markdown report verbatim, and neither the host's instruction nor the `[mind]` line, whatever closing the conversation takes (so a closing that drops the shared sentence fails here).
  const events = [
    { kind: "completed" as const, taskId: "t-1", title: "找电视并试 adb 连接", at: AT, text: "## 报告\n\n第一行。\n\n第二行 `code` https://example.org/a file.ts", files: [], named: [] },
    { kind: "reminder" as const, at: AT, text: "买牛奶" },
    { kind: "note" as const, at: AT, text: "[note] review the verbs" },
  ];
  const facts = [
    'Task t-1, "找电视并试 adb 连接", ended: completed, at 14:05. Its report, in the executor\'s own words:',
    "## 报告",
    "",
    "第一行。",
    "",
    "第二行 `code` https://example.org/a file.ts",
    "A reminder you kept is due, at 14:05. Its text:",
    "买牛奶",
    "[note] review the verbs",
  ].join("\n");
  for (const conv of ["self", "thread:法语", "telegram", "device"] as const) {
    // `device` runs with oneMind false, so `BRAIN_LINE` follows the closing and must go with it.
    const read = wakeFacts(wakeInput(conv, events, "UTC"));
    expect(read).toBe(facts);
    expect(read).not.toContain("This turn was started by the host");
    expect(read).not.toContain("[mind]");
  }
  // A wake row is stored cut at `WAKE_TEXT_CUT`, and the cut can fall inside the closing sentence: the
  // part of the sentence left at the end goes, however much of it the cut kept; a short prefix ("This")
  // is an ordinary line and stays.
  const thread = wakeInput("thread:法语", events, "UTC");
  const sentenceAt = thread.indexOf(WAKE_HOST_START);
  for (const cut of [sentenceAt + 20, sentenceAt + 40, sentenceAt + WAKE_HOST_START.length - 1]) {
    expect(wakeFacts(thread.slice(0, cut))).toBe(facts);
  }
  expect(wakeFacts(thread.slice(0, sentenceAt + "This".length))).toBe(`${facts}\nThis`);
});

test("the task-end block lists the executor's named files with their sizes or refusals, and nothing when there are none", () => {
  const named: NamedFile[] = [
    { path: "a.txt", bytes: 2048 },
    { path: "b.zip", refused: "over 20 MB" },
    { path: "c.bin", bytes: 500 },
    { path: "d.iso", bytes: 5_400_000 },
  ];
  const withFiles = wakeInput(
    "telegram",
    [{ taskId: "t-1", title: null, kind: "completed", at: AT, text: "Done.", files: [], named }],
    "UTC",
  );
  expect(withFiles).toContain(
    "Files the executor named in task t-1's directory, none sent to the owner yet: a.txt (2 KB); b.zip (not sendable: over 20 MB); c.bin (500 B); d.iso (5.1 MB).",
  );
  const without = wakeInput(
    "telegram",
    [{ taskId: "t-1", title: null, kind: "completed", at: AT, text: "Done.", files: [], named: [] }],
    "UTC",
  );
  expect(without).not.toContain("Files the executor named");
});

test("wakeInput appends the exact local-clock spoken line for each standby cause and leaves plain events unchanged (k-noanswer-1)", () => {
  // Purpose: verify each spoken cause appends its exact [event] line with local clock while omitting spoken leaves wakeInput unchanged.
  const spokenAt = Date.parse("2026-11-13T14:07:00Z");
  const base = { kind: "completed" as const, taskId: "t-1", title: null, at: AT, text: "Done.", files: [], named: [] };
  const expected: Record<"idle" | "left" | "restart", string> = {
    idle: "[event] This was spoken on device at Friday 2026-11-13 09:07; the owner said nothing there before it went to standby.",
    left: "[event] This was spoken on device at Friday 2026-11-13 09:07; its client left the room before the owner said anything there.",
    restart: "[event] This was spoken on device at Friday 2026-11-13 09:07; the host restarted before the owner said anything there.",
  };
  for (const cause of ["idle", "left", "restart"] as const) {
    const withSpoken = wakeInput("telegram", [{ ...base, spoken: { conv: "device", at: spokenAt, cause } }], "America/New_York");
    const lines = withSpoken.split("\n");
    expect(lines.slice(-2, -1)).toEqual([expected[cause]]);
    const reminderSpoken = wakeInput("telegram", [{ kind: "reminder", at: AT, text: "Tea", spoken: { conv: "device", at: spokenAt, cause } }], "America/New_York");
    expect(reminderSpoken.split("\n").slice(-2, -1)).toEqual([expected[cause]]);
  }
  const plain = wakeInput("telegram", [base], "America/New_York");
  expect(plain).toBe([
    "[event] Task t-1, ended: completed, at 09:05. Its report, in the executor's own words:",
    "Done.",
    "This turn was started by the host because of the events above, not by the owner. Your reply goes to the owner on telegram. A reply that is empty or starts with [SILENT] sends nothing.",
  ].join("\n"));
});

test("a summary row becomes the first user message with summaryLabel and stays even when its seq is above the trigger (k-compact-1)", async () => {
  // Purpose: summary rows carry the exact host label before verbatim text and bypass trigger.seq filtering.
  const summaryAt = Date.parse("2026-11-13T13:30:00Z");
  const { deps: given } = deps({
    journal: {
      history: async () => [
        // seq 99 is above trigger.seq 5 (for example, written by self after trigger was queued).
        event({ seq: 99, at: summaryAt, kind: "summary", payload: { text: "line 1\nline 2", through: 2 } }),
        event({ seq: 3, kind: "owner_said", payload: { text: "after summary" } }),
        event({ seq: 4, kind: "agent_said", payload: { full: "reply after summary" } }),
        event({ seq: 5, kind: "owner_said", payload: { text: "now" } }),
      ],
      others: async () => [],
      since: async () => [],
    },
    tasksLine: async () => undefined,
    deferredLine: async () => undefined,
  });
  const context = await buildContext(given, "telegram", { seq: 5, text: "now" });
  expect(context.messages.slice(0, 3)).toEqual([
    { role: "user", text: `${summaryLabel(2, summaryAt, "UTC")}\nline 1\nline 2` },
    { role: "user", text: "after summary" },
    { role: "assistant", text: "reply after summary" },
  ]);
  expect(context.messages[0]!.text).toBe(
    "[summary] Your own summary of the earlier lines of this conversation, through line #2, written Friday 2026-11-13 13:30:\nline 1\nline 2",
  );
  expect(context.messages).toHaveLength(4);
});

test("the host card moves to the start of the facts message while system stays fixed across turns (k-stableprefix-1)", async () => {
  // Purpose: changing card output between turns leaves context.system identical and puts each card before CONVERSATION_LINE; omitting card leaves CONVERSATION_LINE first.
  let currentCard = "CARD A";
  const { deps: given } = deps({
    journal: { history: async () => [], others: async () => [], since: async () => [] },
    tasksLine: async () => undefined,
    deferredLine: async () => undefined,
    card: () => currentCard,
  });
  const first = await buildContext(given, "telegram", { seq: 1, text: "first" });
  currentCard = "CARD B";
  const second = await buildContext(given, "telegram", { seq: 2, text: "second" });
  expect(first.system).toBe("SYSTEM");
  expect(second.system).toBe(first.system);
  expect(first.messages.at(-1)!.text.split("\n").slice(0, 2)).toEqual(["CARD A", CONVERSATION_LINE]);
  expect(second.messages.at(-1)!.text.split("\n").slice(0, 2)).toEqual(["CARD B", CONVERSATION_LINE]);

  const { deps: noCard } = deps({
    journal: { history: async () => [], others: async () => [], since: async () => [] },
    tasksLine: async () => undefined,
    deferredLine: async () => undefined,
  });
  const plain = await buildContext(noCard, "telegram", { seq: 3, text: "third" });
  expect(plain.messages.at(-1)!.text.split("\n")[0]).toBe(CONVERSATION_LINE);
});

test("a mouth turn and a brain turn on the same trigger get the same system text and history lines, and their facts differ only in the mind line (k-mind-1)", async () => {
  const { deps: given, asked } = deps();
  const trigger = { seq: 5, text: "[message_id 9]\nnow", tag: "[channel] telegram text" };
  const brain = await buildContext(given, "telegram", trigger);
  const mouth = await buildContext(given, "telegram", { ...trigger, mouth: { woken: true } });
  // Each mind asks the journal for its own budget; the fake returns the same rows for both (k-histmind-1).
  expect(asked.filter((entry) => (entry as unknown[])[0] === "history").map((entry) => (entry as unknown[])[2])).toEqual([BRAIN_HISTORY_CHARS, VOICE_HISTORY_CHARS]);
  expect(mouth.system).toBe(brain.system);
  expect(mouth.messages.slice(0, -1)).toEqual(brain.messages.slice(0, -1));
  const mouthFacts = mouth.messages.at(-1)!.text.split("\n");
  const brainFacts = brain.messages.at(-1)!.text.split("\n");
  expect(mouthFacts.filter((line) => line !== MOUTH)).toEqual(brainFacts);
  // The mind line sits directly before the channel's tag.
  expect(mouthFacts.slice(-4)).toEqual([MOUTH, "[channel] telegram text", "[message_id 9]", "now"]);
});

test("only the mouth gets 32000 characters; every other turn gets 64000 (k-mouthswitch-1)", async () => {
  expect(VOICE_HISTORY_CHARS).toBe(32000);
  expect(BRAIN_HISTORY_CHARS).toBe(64000);
  const budgetOf = async (conv: Parameters<typeof buildContext>[1], trigger: Parameters<typeof buildContext>[2], oneMind = false): Promise<unknown> => {
    const { deps: given, asked } = deps({ oneMind: () => oneMind });
    await buildContext(given, conv, trigger);
    return (asked.find((entry) => (entry as unknown[])[0] === "history") as unknown[])[2];
  };
  expect(await budgetOf("telegram", { seq: 5, text: "hi" })).toBe(BRAIN_HISTORY_CHARS);
  expect(await budgetOf("telegram", { seq: 5, text: "hi", spoken: true })).toBe(BRAIN_HISTORY_CHARS);
  expect(await budgetOf("self", { seq: 5, text: "hi" })).toBe(BRAIN_HISTORY_CHARS);
  expect(await budgetOf("thread:法语学习", { seq: 5, text: "hi" })).toBe(BRAIN_HISTORY_CHARS);
  for (const conv of ["device", "page"] as const) {
    for (const oneMind of [false, true]) expect(await budgetOf(conv, { seq: 5, text: "hi", mouth: { woken: true } }, oneMind)).toBe(32000);
    expect(await budgetOf(conv, { seq: 5, text: "hi" }, false)).toBe(BRAIN_HISTORY_CHARS);
    expect(await budgetOf(conv, { seq: 5, text: "hi" }, true)).toBe(BRAIN_HISTORY_CHARS);
  }
});

test("the mouth line is word for word, and goes on with the brain's start and whole seconds when it thinks (k-mind-1)", async () => {
  const { deps: given } = deps();
  const plain = await buildContext(given, "telegram", { seq: 5, text: "hi", mouth: { woken: true } });
  expect(plain.messages.at(-1)!.text.split("\n").slice(-2)).toEqual([MOUTH, "hi"]);
  // The brain began 12.9 s before the turn's clock: the line counts whole seconds.
  const thinking = await buildContext(given, "telegram", { seq: 5, text: "hi", mouth: { woken: true, thinkingSince: AT - 12_900 } });
  expect(thinking.messages.at(-1)!.text.split("\n").slice(-2)).toEqual([
    `${MOUTH} Your brain has been thinking since 14:04 (12 s) about earlier lines; it gets these words after that.`,
    "hi",
  ]);
});

test("the not-woken mouth line is word for word, and goes on with the brain's start and whole seconds when it thinks (k-jev-1)", async () => {
  const { deps: given } = deps();
  const alone = await buildContext(given, "telegram", { seq: 5, text: "hi", mouth: { woken: false } });
  expect(alone.messages.at(-1)!.text.split("\n").slice(-2)).toEqual(["[mind] You are answering as your mouth: at once, with no tools; the tools named here are your brain's. Your brain is not woken for these words.", "hi"]);
  const thinking = await buildContext(given, "telegram", { seq: 5, text: "hi", mouth: { woken: false, thinkingSince: AT - 12_900 } });
  expect(thinking.messages.at(-1)!.text.split("\n").slice(-2)).toEqual([
    "[mind] You are answering as your mouth: at once, with no tools; the tools named here are your brain's. Your brain is not woken for these words. Your brain has been thinking since 14:04 (12 s) about earlier lines.",
    "hi",
  ]);
});

test("oneMind voice has the exact delivery fact in place of every mind line, while other turns keep their context (k-onemind-1)", async () => {
  const { deps: given } = deps({ oneMind: () => true });
  expect(VOICE_LINE).toBe("[voice] Your reply is spoken aloud sentence by sentence as you write it: what you write before a tool call is heard while the tool runs, and while you only think or call tools the owner hears silence.");
  for (const conv of ["device", "page"] as const) {
    const context = await buildContext(given, conv, { seq: 5, text: "owner words" });
    const facts = context.messages.at(-1)!.text;
    expect(facts.split("\n").slice(-2)).toEqual([VOICE_LINE, "owner words"]);
    for (const line of [BRAIN_LINE, MOUTH_LINE, MOUTH_ALONE_LINE, MOUTH_HANDOFF_LINE]) expect(facts).not.toContain(line);
    const mouth = await buildContext(given, conv, { seq: 5, text: "owner words", mouth: { woken: true } });
    expect(mouth.messages.at(-1)!.text).toContain(MOUTH_LINE);
    expect(mouth.messages.at(-1)!.text).not.toContain(VOICE_LINE);
    const off = await buildContext({ ...given, oneMind: () => false }, conv, { seq: 5, text: "owner words" });
    expect(off.messages.at(-1)!.text).not.toContain(VOICE_LINE);
  }
  const telegram = await buildContext(given, "telegram", { seq: 5, text: "owner words" });
  expect(telegram.messages.at(-1)!.text).not.toContain(VOICE_LINE);
});

test("oneMind removes the brain line from voice wake input and the default keeps it (k-onemind-1)", () => {
  const events = [{ kind: "reminder" as const, at: AT, text: "Tea" }];
  for (const conv of ["device", "page"] as const) {
    const normal = wakeInput(conv, events, "UTC");
    expect(normal).toContain(BRAIN_LINE);
    expect(wakeInput(conv, events, "UTC", false)).toBe(normal);
    expect(wakeInput(conv, events, "UTC", true)).toBe(normal.slice(0, -`\n${BRAIN_LINE}`.length));
  }
});

test("the brain line closes a wake on device, and not on telegram or self (k-mind-1)", () => {
  const reminder = { kind: "reminder" as const, at: AT, text: "Tea" };
  expect(wakeInput("device", [reminder], "UTC").split("\n").slice(-2)).toEqual([
    "This turn was started by the host because of the events above, not by the owner. Your reply is spoken aloud to the owner on device. A reply that is empty or starts with [SILENT] sends nothing.",
    BRAIN,
  ]);
  expect(wakeInput("telegram", [reminder], "UTC")).not.toContain("[mind]");
  expect(wakeInput("self", [reminder], "UTC")).not.toContain("[mind]");
});

test("the hand-off mind line appears only when the mouth is offered its tool (k-handoff-1)", async () => {
  const { deps: given } = deps();
  const trigger = { seq: 5, text: "hi" };
  const expected = "[mind] You are answering as your mouth: at once; the tools named here are your brain's, and yours is only hand_to_brain. Your brain is not woken for these words; hand_to_brain gives them to it, and what it says reaches the owner after this reply.";
  const offered = await buildContext(given, "device", { ...trigger, mouth: { woken: false, handOff: () => {} } });
  expect(offered.messages.at(-1)!.text.split("\n").slice(-2)).toEqual([expected, "hi"]);
  const thinking = await buildContext(given, "device", { ...trigger, mouth: { woken: false, handOff: () => {}, thinkingSince: AT - 12_900 } });
  expect(thinking.messages.at(-1)!.text).toContain(`${expected} Your brain has been thinking since 14:04 (12 s) about earlier lines.`);
  for (const mouth of [undefined, { woken: true }, { woken: false }]) {
    const context = await buildContext(given, "device", { ...trigger, ...(mouth === undefined ? {} : { mouth }) });
    expect(context.messages.at(-1)!.text).not.toContain("hand_to_brain");
    expect(offered.system).toBe(context.system);
    expect(offered.messages.slice(0, -1)).toEqual(context.messages.slice(0, -1));
  }
});

test("a think event keeps the hand-off note verbatim, including when the mouth was cut before speaking (k-handoff-1)", () => {
  const note = "state 42 `code` https://example.org/a file.ts\n原文";
  for (const mouth of [{ text: "acknowledged", cut: false }, { text: "part", cut: true }, { text: "", cut: true }]) {
    const trigger = wakeInput("device", [{ kind: "think", at: AT, text: "owner words", mouth: { ...mouth, note } }], "UTC");
    expect(trigger).toContain(`Your mouth handed these words to you with this note:\n${note}`);
    if (mouth.text === "") expect(trigger).toContain("Your mouth said nothing.");
  }
  expect(wakeInput("device", [{ kind: "think", at: AT, text: "owner words" }], "UTC")).not.toContain("with this note:");
});

test("a think event gives the owner's words and one of three endings, word for word (k-mind-1)", () => {
  const think = { kind: "think" as const, at: AT, text: "明天几点下雨？" };
  const body = (event: Parameters<typeof wakeInput>[1][number]) => wakeInput("device", [event], "UTC").split("\n").slice(0, -2);
  expect(body({ ...think, mouth: { text: "我想想啊，等会告诉你。", cut: false } })).toEqual([
    "[event] Speech-to-text heard this at 14:05:",
    "明天几点下雨？",
    "Your mouth answered at once, before your brain thought, in these words:",
    "我想想啊，等会告诉你。",
  ]);
  expect(body({ ...think, mouth: { text: "我想", cut: true } })).toEqual([
    "[event] Speech-to-text heard this at 14:05:",
    "明天几点下雨？",
    "Your mouth's answer was cut by the owner after these words:",
    "我想",
  ]);
  expect(body(think)).toEqual([
    "[event] Speech-to-text heard this at 14:05:",
    "明天几点下雨？",
    "Your mouth said nothing.",
  ]);
});

test("a mouth turn and a brain turn carry the same deferred line, and it names no tool the mouth lacks (d-mouthsearch-1)", async () => {
  // Purpose: A mouth turn and a brain turn carry the same deferred line, and it names no tool the mouth lacks (d-mouthsearch-1).
  const { deps: given } = deps({
    deferredLine: async () => deferredLine(["device_play_audio"]),
  });
  const mouth = await buildContext(given, "device", { seq: 5, text: "play sleep music", mouth: { woken: true } });
  const brain = await buildContext(given, "device", { seq: 5, text: "play sleep music" });
  for (const context of [mouth, brain]) {
    const last = context.messages.at(-1)!.text;
    expect(last).toContain("Tools not loaded yet: device_play_audio.");
    expect(last).not.toContain("tool_search");
  }
});

test("the speech line reaches only a turn whose reply is spoken, directly before its mind line or tag (k-speechfacts-1)", async () => {
  // Purpose: prove the speech engine's facts are a fact of a spoken turn alone: device and page in every mind, a spoken telegram or thread turn before its tag, and no line for telegram, a thread or self without the flag.
  const empty = { journal: { history: async () => [], others: async () => [], since: async () => [] }, tasksLine: async () => undefined, deferredLine: async () => undefined };
  const { deps: given } = deps({ ...empty, speech: () => "SPEECH A" });
  // Device and page: a mouth turn, a brain wake and a one-mind turn all carry the line.
  for (const conv of ["device", "page"] as const) {
    const mouth = await buildContext(given, conv, { seq: 5, text: "hi", mouth: { woken: true } });
    expect(mouth.messages.at(-1)!.text.split("\n").slice(-3)).toEqual(["SPEECH A", MOUTH, "hi"]);
    const wake = await buildContext(given, conv, { seq: 5, text: wakeInput(conv, [{ kind: "reminder", at: AT, text: "Tea" }], "UTC") });
    const wakeLines = wake.messages.at(-1)!.text.split("\n");
    expect(wakeLines[wakeLines.indexOf("SPEECH A") + 1]).toBe("[event] A reminder you kept is due, at 14:05. Its text:");
    const one = await buildContext({ ...given, oneMind: () => true }, conv, { seq: 5, text: "hi" });
    expect(one.messages.at(-1)!.text.split("\n").slice(-3)).toEqual(["SPEECH A", VOICE_LINE, "hi"]);
  }
  // A telegram turn, a thread turn and a self turn carry no line.
  for (const conv of ["telegram", "thread:法语", "self"] as const) {
    const context = await buildContext(given, conv, { seq: 5, text: "hi" });
    expect(context.messages.at(-1)!.text).not.toContain("SPEECH A");
  }
  // A spoken telegram or thread turn (a voice note in a topic) carries it directly before its tag.
  for (const conv of ["telegram", "thread:法语"] as const) {
    const context = await buildContext(given, conv, { seq: 5, text: "hi", tag: "[channel] tag", spoken: true });
    expect(context.messages.at(-1)!.text.split("\n").slice(-3)).toEqual(["SPEECH A", "[channel] tag", "hi"]);
  }
  // A device turn with no speech dep has the same facts as today.
  const { deps: noSpeech } = deps(empty);
  const plain = await buildContext(noSpeech, "device", { seq: 5, text: "hi" });
  expect(plain.messages.at(-1)!.text.split("\n")).toEqual([CONVERSATION_LINE, "[now] Friday 2026-11-13 14:05 (UTC)", "hi"]);
});

test("the speech line changes only the last message: system and history stay byte-equal and hold neither line (k-speechfacts-1)", async () => {
  // Purpose: prove the provider's cached prefix is untouched when only the speech line changes.
  let line = "SPEECH A";
  const { deps: given } = deps({
    journal: { history: async () => [event({ seq: 1, kind: "owner_said", payload: { text: "earlier" } })], others: async () => [], since: async () => [] },
    tasksLine: async () => undefined,
    deferredLine: async () => undefined,
    speech: () => line,
  });
  const first = await buildContext(given, "device", { seq: 5, text: "hi" });
  line = "SPEECH B";
  const second = await buildContext(given, "device", { seq: 5, text: "hi" });
  expect(second.system).toBe(first.system);
  expect(second.messages.slice(0, -1)).toEqual(first.messages.slice(0, -1));
  expect(first.system).not.toContain("SPEECH A");
  expect(second.system).not.toContain("SPEECH B");
  expect(second.messages.at(-1)!.text.replace("SPEECH B", "SPEECH A")).toBe(first.messages.at(-1)!.text);
});

test("a device and a page wake say the reply is spoken aloud; a telegram wake keeps today's sentence (k-speechfacts-1)", () => {
  // Purpose: proves a device or page wake tells the agent its reply is spoken aloud, and a telegram wake keeps the sentence it had.
  const reminder = { kind: "reminder" as const, at: AT, text: "Tea" };
  for (const conv of ["device", "page"] as const) {
    expect(wakeInput(conv, [reminder], "UTC").split("\n").at(-2)).toBe(
      `This turn was started by the host because of the events above, not by the owner. Your reply is spoken aloud to the owner on ${conv}. A reply that is empty or starts with [SILENT] sends nothing.`,
    );
  }
  expect(wakeInput("telegram", [reminder], "UTC")).toContain(
    "This turn was started by the host because of the events above, not by the owner. Your reply goes to the owner on telegram. A reply that is empty or starts with [SILENT] sends nothing.",
  );
});

test("in a bot's turn its own line is an assistant message, the butler's a user message under its name, [others] names by speaker, and [members] follows [threads] (k-bot-1)", async () => {
  // Purpose: prove a bot reads the room with each line under its speaker, and knows the members and which one it is.
  const conv = "thread:法语" as const;
  const systemAsked: unknown[] = [];
  const { deps: given } = deps({
    journal: {
      history: async () => [
        event({ seq: 1, conv, kind: "owner_said", payload: { text: "早" } }),
        event({ seq: 2, conv, kind: "agent_said", payload: { full: "bonjour", reply_to: 1 } }),
        event({ seq: 3, conv, kind: "agent_said", payload: { full: "salut", reply_to: 1, speaker: "a" } }),
        event({ seq: 5, conv, kind: "owner_said", payload: { text: "now" } }),
      ],
      others: async (): Promise<OtherLine[]> => [
        { seq: 7, at: AT, conv: "telegram", kind: "agent_said", text: "butler words" },
        { seq: 8, at: AT, conv: "thread:面试", kind: "agent_said", text: "my words", speaker: "a" },
        { seq: 9, at: AT, conv: "thread:面试", kind: "agent_said", text: "b words", speaker: "b" },
        { seq: 10, at: AT, conv: "telegram", kind: "owner_said", text: "owner words" },
      ],
      since: async () => [],
    },
    system: (asked, identity) => { systemAsked.push([asked, identity]); return "SYSTEM"; },
    threads: () => [conv],
    members: () => ["a", "b"],
  });
  const context = await buildContext(given, conv, { seq: 5, text: "now", identity: "a" });
  expect(systemAsked).toEqual([[conv, "a"]]);
  expect(context.messages.slice(0, 3)).toEqual([
    { role: "user", text: "早" },
    { role: "user", text: "[butler] bonjour" },
    { role: "assistant", text: "salut" },
  ]);
  const names = context.facts.map((fact) => fact.name);
  expect(names.indexOf("members")).toBe(names.indexOf("threads") + 1);
  expect(context.facts.find((fact) => fact.name === "members")?.text)
    .toBe("[members] This thread's members: butler, a, b. You speak as a. A line of another member starts with its name in brackets.");
  expect(context.facts.find((fact) => fact.name === "others")?.text.split("\n").slice(1)).toEqual([
    "telegram butler 14:05: butler words",
    "thread:面试 you 14:05: my words",
    "thread:面试 b 14:05: b words",
    "telegram owner 14:05: owner words",
  ]);
  // The butler's turn in the same room: its own line is the assistant's, the bot's under its name, and it speaks as butler.
  const butler = await buildContext(given, conv, { seq: 5, text: "now" });
  expect(butler.messages.slice(0, 3)).toEqual([
    { role: "user", text: "早" },
    { role: "assistant", text: "bonjour" },
    { role: "user", text: "[a] salut" },
  ]);
  expect(butler.facts.find((fact) => fact.name === "members")?.text).toContain("You speak as butler.");
});

test("with no bot and no members, a turn's context deep-equals the one built with no members dependency, for self, telegram and a thread (k-bot-1, acceptance 9)", async () => {
  // Purpose: prove every live turn keeps its bytes: no identity and an empty members list add nothing.
  for (const conv of ["self", "telegram", "thread:法语"] as const) {
    const before = await buildContext(deps().deps, conv, { seq: 5, text: "[message_id 9]\nnow" });
    const after = await buildContext(deps({ members: () => [] }).deps, conv, { seq: 5, text: "[message_id 9]\nnow" });
    expect(after).toEqual(before);
    expect(after.facts.map((fact) => fact.name)).not.toContain("members");
    expect(after.facts.map((fact) => fact.name)).not.toContain("replies");
  }
});

test("the second member of to: [a, b] reads a's reply to these words after them, in [replies], not in the history (k-bot-1)", async () => {
  // Purpose: prove a later member reads the owner's words first and then the earlier members' replies, and the last message is still the trigger's.
  const conv = "thread:法语" as const;
  const { deps: given } = deps({
    journal: {
      history: async () => [
        event({ seq: 1, conv, kind: "owner_said", payload: { text: "earlier" } }),
        event({ seq: 2, conv, kind: "agent_said", payload: { full: "old reply", reply_to: 1, speaker: "a" } }),
        event({ seq: 5, conv, kind: "owner_said", payload: { text: "问" } }),
        event({ seq: 6, conv, kind: "agent_said", payload: { full: "réponse", reply_to: 5, speaker: "a" } }),
        event({ seq: 7, conv, kind: "agent_said", payload: { full: "butler says", reply_to: 5 } }),
      ],
      others: async () => [],
      since: async () => [],
    },
    members: () => ["a", "b"],
  });
  const context = await buildContext(given, conv, { seq: 5, text: "问", identity: "b" });
  expect(context.messages.slice(0, -1)).toEqual([
    { role: "user", text: "earlier" },
    { role: "user", text: "[a] old reply" },
  ]);
  const last = context.messages.at(-1)!.text;
  expect(last.endsWith("问\n[replies] The replies of other members to these words, in order:\n[a] réponse\n[butler] butler says")).toBe(true);
  expect(context.facts.map((fact) => fact.name).slice(-2)).toEqual(["trigger", "replies"]);
  // The member's own reply to these words stays in the history, where it is today; another's goes to [replies].
  const own = await buildContext(given, conv, { seq: 5, text: "问", identity: "a" });
  expect(own.messages.slice(0, -1)).toEqual([
    { role: "user", text: "earlier" },
    { role: "assistant", text: "old reply" },
    { role: "assistant", text: "réponse" },
  ]);
  expect(own.messages.at(-1)!.text.endsWith("问\n[replies] The replies of other members to these words, in order:\n[butler] butler says")).toBe(true);
});

test("the mouth trigger and the brain think event render the same toneLine, with heard words before it on think and no [tone] line when absent (k-geminidecision-1)", async () => {
  // Purpose: prove both minds read the exact same toneLine fact (mouth between tag and trigger, brain right after heard words on think) without changing system or untoned turns.
  const tone = { label: "neutral", confidence: 0.3 };
  const expected = "[tone] A classifier that heard the audio of these words rated the voice: neutral (confidence 0.30).";
  expect(toneLine(tone)).toBe(expected);

  const withoutTone = await buildContext(deps().deps, "device", { seq: 5, tag: "[device] tag", text: "今天冷吗", mouth: { woken: true } });
  const withTone = await buildContext(deps().deps, "device", { seq: 5, tag: "[device] tag", tone, text: "今天冷吗", mouth: { woken: true } });
  expect(withTone.system).toBe(withoutTone.system);
  expect(withoutTone.facts.map((fact) => fact.name)).not.toContain("tone");
  expect(withoutTone.messages.at(-1)!.text).not.toContain("[tone]");
  expect(withTone.facts.map((fact) => fact.name).slice(-3)).toEqual(["tag", "tone", "trigger"]);
  expect(withTone.facts.find((fact) => fact.name === "tone")?.text).toBe(expected);
  expect(withTone.messages.at(-1)!.text).toContain(`[device] tag\n${expected}\n今天冷吗`);

  const brainWithTone = wakeInput("device", [{ kind: "think", at: AT, text: "今天冷吗", tone, mouth: { text: "有点冷。", cut: false } }], "UTC");
  expect(brainWithTone).toContain(`[event] Speech-to-text heard this at 14:05:\n今天冷吗\n${expected}\nYour mouth answered at once`);
  const brainWithoutTone = wakeInput("device", [{ kind: "think", at: AT, text: "今天冷吗", mouth: { text: "有点冷。", cut: false } }], "UTC");
  expect(brainWithoutTone).not.toContain("[tone]");
});

test("think event renders ownerAt and laterWake purely in the trigger suffix without altering system or history prefix, including across reset and summary floors (owner 2026-12-09)", async () => {
  // Purpose: prove laterWake and ownerAt appear strictly as objective delivery facts in the wake trigger while keeping system and overlapping history byte-identical, and that reset/summary floors leave the trigger self-contained.
  const plainTrigger = wakeInput("device", [{ kind: "think", at: AT + 60_000, text: "去掉吧。", mouth: { text: "好。", cut: false } }], "UTC");
  const factTrigger = wakeInput(
    "device",
    [
      {
        kind: "think",
        at: AT + 60_000,
        ownerAt: AT,
        text: "去掉吧。",
        mouth: { text: "好。", cut: false },
        laterWake: { conv: "device", wakeSeq: 9019, at: AT + 60_000 },
      },
    ],
    "UTC",
  );
  expect(plainTrigger).toContain("[event] Speech-to-text heard this at 14:06:\n去掉吧。");
  expect(factTrigger).toContain(
    "[event] Speech-to-text heard this at 14:05:\n去掉吧。\nYour mouth answered at once, before your brain thought, in these words:\n好。\n[event] After these words were recorded, wake #9019 started on device at 14:06 and its reply was delivered.",
  );
  expect(factTrigger).not.toContain("see history above");

  const plainCtx = await buildContext(deps().deps, "device", { seq: 5, text: plainTrigger });
  const factCtx = await buildContext(deps().deps, "device", { seq: 5, text: factTrigger });
  expect(factCtx.system).toBe(plainCtx.system);
  expect(factCtx.messages.slice(0, -1)).toEqual(plainCtx.messages.slice(0, -1));
  expect(factCtx.facts.slice(0, -1)).toEqual(plainCtx.facts.slice(0, -1));
  expect(factCtx.facts.at(-1)).toEqual({ name: "trigger", text: factTrigger });
  expect(factCtx.messages.at(-1)!.text.endsWith(factTrigger)).toBe(true);

  // Across reset (empty history) and summary floors, the old wake row is outside history yet the trigger stands alone.
  const afterReset = await buildContext(
    deps({ journal: { history: async () => [], others: async () => [], since: async () => [] } }).deps,
    "device",
    { seq: 20, text: factTrigger },
  );
  expect(afterReset.messages).toHaveLength(1);
  expect(afterReset.messages[0]!.text.endsWith(factTrigger)).toBe(true);

  const afterSummary = await buildContext(
    deps({
      journal: {
        history: async () => [{ seq: 15, at: AT, kind: "summary", conv: "device", task: null, payload: { through: 14, text: "older summary" } }],
        others: async () => [],
        since: async () => [],
      },
    }).deps,
    "device",
    { seq: 20, text: factTrigger },
  );
  expect(afterSummary.messages.map((m) => m.role)).toEqual(["user", "user"]);
  expect(afterSummary.messages[0]!.text).toContain("older summary");
  expect(afterSummary.messages[1]!.text.endsWith(factTrigger)).toBe(true);
});

test("a brain turn gets the bounded feature index in its last-message facts and a mouth turn keeps the name-only line, with system and history unchanged (evo-a3)", async () => {
  // Purpose: prove the bounded index reaches only a brain turn's final user facts (read through the real
  // `featureIndex`), a mouth turn keeps the lightweight names and never calls the index reader, and the
  // system text and history prefix stay byte-identical between the two turns.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-features-index-")));
  try {
    mkdirSync(join(root, "alpha"));
    writeFileSync(join(root, "alpha", "run"), "#!/bin/sh\necho hi\n");
    writeFileSync(join(root, "alpha", "README.md"), "Alpha does weekly sheets.\n");
    mkdirSync(join(root, "beta"));
    writeFileSync(join(root, "beta", "run"), "#!/bin/sh\necho hi\n");
    let calls = 0;
    const { deps: given } = deps({
      journal: { history: async () => [event({ seq: 1, kind: "owner_said", payload: { text: "earlier" } })], others: async () => [], since: async () => [] },
      tasksLine: async () => undefined,
      deferredLine: async () => undefined,
      features: () => listFeatures(root),
      featureIndex: () => { calls++; return featureIndex(root, []); },
    });
    const brain = await buildContext(given, "telegram", { seq: 5, text: "hi" });
    expect(calls).toBe(1);
    expect(brain.facts.find((fact) => fact.name === "features")?.text).toBe(featureIndex(root, []));
    expect(brain.messages.at(-1)!.text).toContain("- alpha: Alpha does weekly sheets. [README]");
    expect(brain.messages.at(-1)!.text).toContain("- beta: (no description)");
    expect(brain.messages.at(-1)!.text).toContain(`Only the folders in ${root} are listed;`);
    expect(brain.system).toBe("SYSTEM");
    expect(brain.system).not.toContain("[features]");
    expect(brain.messages.slice(0, -1)).toEqual([{ role: "user", text: "earlier" }]);
    const mouth = await buildContext(given, "telegram", { seq: 5, text: "hi", mouth: { woken: true } });
    // The index reader is brain-only: the mouth turn never calls it.
    expect(calls).toBe(1);
    expect(mouth.system).toBe(brain.system);
    expect(mouth.messages.slice(0, -1)).toEqual(brain.messages.slice(0, -1));
    expect(mouth.facts.find((fact) => fact.name === "features")?.text).toBe("[features] Your features, run inside a task: alpha, beta");
    expect(mouth.messages.at(-1)!.text).not.toContain("- alpha:");
    expect(mouth.messages.at(-1)!.text).not.toContain("[README]");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a brain turn with a featureIndex dependency returning undefined has no [features] fact, while its mouth turn keeps the name line (evo-a3)", async () => {
  // Purpose: prove a present index dependency is authoritative for a brain turn (undefined means no
  // features), and that omitting the dependency (the older tests) keeps the name-only brain line.
  const { deps: given } = deps({
    journal: { history: async () => [], others: async () => [], since: async () => [] },
    tasksLine: async () => undefined,
    deferredLine: async () => undefined,
    features: () => ["alpha"],
    featureIndex: () => undefined,
  });
  const brain = await buildContext(given, "telegram", { seq: 1, text: "hi" });
  expect(brain.messages[0]!.text).not.toContain("[features]");
  expect(brain.facts.map((fact) => fact.name)).not.toContain("features");
  const mouth = await buildContext(given, "telegram", { seq: 1, text: "hi", mouth: { woken: true } });
  expect(mouth.facts.find((fact) => fact.name === "features")?.text).toBe("[features] Your features, run inside a task: alpha");
});

test("a brain turn puts the last three local days' notes between [members] and [now], and a mouth turn omits them (d-recentnotes-1)", async () => {
  // Purpose: prove daily notes appear in trailing facts only on brain turns, keep exact recentNotes output, and leave system and history unchanged.
  const root = mkdtempSync(join(tmpdir(), "ha-recent-notes-"));
  const memory = join(root, "memory");
  mkdirSync(memory, { recursive: true });
  try {
    writeFileSync(join(memory, "2026-11-10.md"), "- outside the three-day window\n", "utf8");
    writeFileSync(join(memory, "2026-11-11.md"), "- oldest kept note\n", "utf8");
    writeFileSync(join(memory, "2026-11-13.md"), "- today's note\n", "utf8");
    const localNow = new Date(2026, 10, 13, 14, 5);
    const { deps: given } = deps({
      memoryDir: memory,
      members: () => ["a"],
      now: () => localNow.getTime(),
      journal: { history: async () => [event({ seq: 1, kind: "owner_said", payload: { text: "earlier" } })], others: async () => [], since: async () => [] },
      tasksLine: async () => undefined,
      deferredLine: async () => undefined,
    });
    const brain = await buildContext(given, "thread:1", { seq: 5, text: "hi" });
    const names = brain.facts.map((fact) => fact.name);
    expect(names.indexOf("notes")).toBe(names.indexOf("members") + 1);
    expect(names.indexOf("now")).toBe(names.indexOf("notes") + 1);
    const expected = recentNotes(memory, localNow).text;
    expect(brain.facts.find((fact) => fact.name === "notes")?.text).toBe(`${NOTES_LINE}\n${expected}`);
    expect(brain.messages.at(-1)!.text).toContain("- oldest kept note");
    expect(brain.messages.at(-1)!.text).toContain("- today's note");
    expect(brain.messages.at(-1)!.text).not.toContain("outside the three-day window");
    expect(brain.system).toBe("SYSTEM");
    expect(brain.system).not.toContain("[notes]");
    expect(brain.messages.slice(0, -1)).toEqual([{ role: "user", text: "earlier" }]);

    const mouth = await buildContext(given, "thread:1", { seq: 5, text: "hi", mouth: { woken: true } });
    expect(mouth.facts.map((fact) => fact.name)).not.toContain("notes");
    expect(mouth.messages.at(-1)!.text).not.toContain("[notes]");
    expect(mouth.system).toBe(brain.system);
    expect(mouth.messages.slice(0, -1)).toEqual(brain.messages.slice(0, -1));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("when there are no recent daily notes or memoryDir is omitted, [notes] is omitted with no empty block (d-recentnotes-1)", async () => {
  // Purpose: prove empty, missing, or out-of-window notes never emit an empty [notes] fact.
  const root = mkdtempSync(join(tmpdir(), "ha-recent-notes-empty-"));
  const memory = join(root, "memory");
  mkdirSync(memory, { recursive: true });
  try {
    const localNow = new Date(2026, 10, 13, 14, 5);
    writeFileSync(join(memory, "2026-11-01.md"), "- too old\n", "utf8");
    writeFileSync(join(memory, "2026-11-13.md"), "   \n", "utf8");
    const { deps: withEmpty } = deps({ memoryDir: memory, now: () => localNow.getTime() });
    const emptyCtx = await buildContext(withEmpty, "telegram", { seq: 5, text: "hi" });
    expect(emptyCtx.facts.map((fact) => fact.name)).not.toContain("notes");
    expect(emptyCtx.messages.at(-1)!.text).not.toContain("[notes]");

    const { deps: withoutDir } = deps({ now: () => localNow.getTime() });
    const omittedCtx = await buildContext(withoutDir, "telegram", { seq: 5, text: "hi" });
    expect(omittedCtx.facts.map((fact) => fact.name)).not.toContain("notes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("oversized recent daily notes are truncated through recentNotes within RECENT_NOTES_CAP (d-recentnotes-1)", async () => {
  // Purpose: prove buildContext forwards the real recentNotes cap without expanding or splitting the tail.
  const root = mkdtempSync(join(tmpdir(), "ha-recent-notes-cap-"));
  const memory = join(root, "memory");
  mkdirSync(memory, { recursive: true });
  try {
    const localNow = new Date(2026, 10, 13, 14, 5);
    const written: string[] = [];
    for (const date of ["2026-11-11", "2026-11-12", "2026-11-13"]) {
      const lines = Array.from({ length: 40 }, (_, index) => `- ${date} note ${index} ${"x".repeat(30)}`);
      written.push(...lines);
      writeFileSync(join(memory, `${date}.md`), `${lines.join("\n")}\n`, "utf8");
    }
    const { deps: given } = deps({ memoryDir: memory, now: () => localNow.getTime() });
    const brain = await buildContext(given, "telegram", { seq: 5, text: "hi" });
    const block = brain.facts.find((fact) => fact.name === "notes")?.text;
    expect(block?.startsWith(`${NOTES_LINE}\n`)).toBe(true);
    const body = block!.slice(NOTES_LINE.length + 1);
    expect(body.length).toBeLessThanOrEqual(RECENT_NOTES_CAP);
    expect(body).toBe(recentNotes(memory, localNow).text);
    expect(body).not.toContain("2026-11-11");
    expect(body.endsWith(written.at(-1)!)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a brain turn on a wake leaves out later owner words and the mouth's reply to them, so the order never flips (d-mouthorder-1)", async () => {
  // Purpose: prove an agent_said at or after trigger.seq that answers other words is not history, while the summary and reply_to contracts hold.
  const { deps: given } = deps({
    journal: {
      history: async () => [
        // The journal returns a summary row first, whatever its seq (k-compact-1).
        event({ seq: 99, conv: "device", kind: "summary", payload: { text: "S", through: 0 } }),
        event({ seq: 1, conv: "device", kind: "owner_said", payload: { text: "O1" } }),
        event({ seq: 2, conv: "device", kind: "agent_said", payload: { full: "M1", reply_to: 1, mind: "mouth" } }),
        event({ seq: 3, conv: "device", kind: "wake", payload: { text: "W" } }),
        event({ seq: 4, conv: "device", kind: "owner_said", payload: { text: "O2" } }),
        event({ seq: 5, conv: "device", kind: "agent_said", payload: { full: "M2", reply_to: 4, mind: "mouth" } }),
      ],
      others: async () => [],
      since: async () => [],
    },
    tasksLine: async () => undefined,
    deferredLine: async () => undefined,
  });
  const context = await buildContext(given, "device", { seq: 3, text: "W" });
  expect(context.messages.slice(0, -1)).toEqual([
    { role: "user", text: `${summaryLabel(0, AT, "UTC")}\nS` },
    { role: "user", text: "O1" },
    { role: "assistant", text: "M1" },
  ]);
  const all = context.messages.map((message) => message.text).join("\n");
  expect(all).not.toContain("O2");
  expect(all).not.toContain("M2");
});

test("a summary row carries the [gap] fact when pending lines sit between it and the window, and nothing when none do (k-idlefacts-1)", async () => {
  // Purpose: prove the gap fact follows the summary text only when the journal's pending count exceeds the window's rows, and is absent with no pending dependency.
  const summaryAt = Date.parse("2026-11-13T13:30:00Z");
  const rows = [
    event({ seq: 50, at: summaryAt, kind: "summary", payload: { text: "S", through: 10 } }),
    event({ seq: 40, kind: "owner_said", payload: { text: "in window" } }),
    event({ seq: 41, kind: "agent_said", payload: { full: "reply in window" } }),
    event({ seq: 45, kind: "owner_said", payload: { text: "now" } }),
  ];
  const journal = (lines: number) => ({
    history: async () => rows, others: async () => [], since: async () => [],
    pending: async () => ({ through: 10, first: 12, last: 45, lines, chars: 999, lastAt: AT }),
  });
  const quiet = { tasksLine: async () => undefined, deferredLine: async () => undefined };
  const label = `${summaryLabel(10, summaryAt, "UTC")}\nS`;

  const withGap = await buildContext(deps({ ...quiet, journal: journal(7) }).deps, "telegram", { seq: 45, text: "now" });
  expect(withGap.messages[0]).toEqual({ role: "user", text: `${label}\n[gap] Your summary reaches line #10 and the lines after it here start at line #40; the 4 lines between them, from line #12, are in no turn now; conversation_read reads them.` });
  expect(withGap.messages.slice(1, 3)).toEqual([{ role: "user", text: "in window" }, { role: "assistant", text: "reply in window" }]);

  const noGap = await buildContext(deps({ ...quiet, journal: journal(3) }).deps, "telegram", { seq: 45, text: "now" });
  expect(noGap.messages[0]).toEqual({ role: "user", text: label });

  const { pending: _unused, ...withoutPending } = journal(7);
  const noDep = await buildContext(deps({ ...quiet, journal: withoutPending }).deps, "telegram", { seq: 45, text: "now" });
  expect(noDep.messages[0]).toEqual({ role: "user", text: label });

  expect(gapLine([rows[0]!], { through: 10, first: 12, lines: 2 })).toBe("[gap] Your summary reaches line #10; none of the 2 lines after it, from line #12, is in this turn now; conversation_read reads them.");
  expect(gapLine(rows.slice(1), { through: 10, first: 12, lines: 7 })).toBeUndefined();
});

test("a brain turn carries the [skills] index right after [features] in its last-message facts, and a mouth turn omits it, with system and history unchanged (k-skillindex-1)", async () => {
  // Purpose: prove the skill index (read through the real `skillIndex`) reaches only a brain turn's trailing
  // facts beside [features], the mouth never calls the reader, and system and history are byte-equal.
  const root = mkdtempSync(join(tmpdir(), "ha-skill-index-ctx-"));
  try {
    mkdirSync(join(root, "skills", "weather"), { recursive: true });
    writeFileSync(join(root, "skills", "weather", "SKILL.md"), "---\nname: weather\ndescription: Reads the forecast.\n---\n");
    let calls = 0;
    const { deps: given } = deps({
      journal: { history: async () => [event({ seq: 1, kind: "owner_said", payload: { text: "earlier" } })], others: async () => [], since: async () => [] },
      tasksLine: async () => undefined,
      deferredLine: async () => undefined,
      features: () => ["alpha"],
      skillIndex: () => { calls++; return skillIndex(root); },
    });
    const brain = await buildContext(given, "telegram", { seq: 5, text: "hi" });
    expect(calls).toBe(1);
    const names = brain.facts.map((fact) => fact.name);
    expect(names.indexOf("skills")).toBe(names.indexOf("features") + 1);
    expect(brain.facts.find((fact) => fact.name === "skills")?.text).toBe(skillIndex(root));
    expect(brain.messages.at(-1)!.text).toContain("[skills] Skills in skill-lib/skills/ (read SKILL.md for details):\n- weather: Reads the forecast.");
    expect(brain.system).toBe("SYSTEM");
    expect(brain.system).not.toContain("[skills]");
    expect(brain.messages.slice(0, -1)).toEqual([{ role: "user", text: "earlier" }]);
    const mouth = await buildContext(given, "telegram", { seq: 5, text: "hi", mouth: { woken: true } });
    expect(calls).toBe(1);
    expect(mouth.system).toBe(brain.system);
    expect(mouth.messages.slice(0, -1)).toEqual(brain.messages.slice(0, -1));
    expect(mouth.facts.map((fact) => fact.name)).not.toContain("skills");
    expect(mouth.messages.at(-1)!.text).not.toContain("[skills]");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a brain turn has no [skills] fact when the dependency is absent or finds no skill (k-skillindex-1)", async () => {
  // Purpose: prove an absent reader and an empty library both leave the block out.
  const base = { journal: { history: async () => [], others: async () => [], since: async () => [] }, tasksLine: async () => undefined, deferredLine: async () => undefined } satisfies Partial<ContextDeps>;
  const root = mkdtempSync(join(tmpdir(), "ha-skill-index-empty-"));
  try {
    for (const over of [{}, { skillIndex: () => skillIndex(root) }]) {
      const { deps: given } = deps({ ...base, ...over });
      const brain = await buildContext(given, "telegram", { seq: 1, text: "hi" });
      expect(brain.facts.map((fact) => fact.name)).not.toContain("skills");
      expect(brain.messages.at(-1)!.text).not.toContain("[skills]");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a brain turn carries the [topics] index right after [skills] in its last-message facts, and a mouth turn omits it, with system and history unchanged (k-topicindex-1)", async () => {
  // Purpose: prove the topic index (read through the real `topicIndex`) reaches only a brain turn's trailing
  // facts right after [skills], the mouth never calls the reader, and system and history are byte-equal.
  const root = mkdtempSync(join(tmpdir(), "ha-topic-index-ctx-"));
  try {
    writeFileSync(join(root, "french.md"), "# French study plan\n\nDaily drills.\n");
    let calls = 0;
    const { deps: given } = deps({
      journal: { history: async () => [event({ seq: 1, kind: "owner_said", payload: { text: "earlier" } })], others: async () => [], since: async () => [] },
      tasksLine: async () => undefined,
      deferredLine: async () => undefined,
      features: () => ["alpha"],
      skillIndex: () => "[skills] Skills in skill-lib/skills/ (read SKILL.md for details):\n- weather: Reads the forecast.",
      topicIndex: () => { calls++; return topicIndex(root); },
    });
    const brain = await buildContext(given, "telegram", { seq: 5, text: "hi" });
    expect(calls).toBe(1);
    const names = brain.facts.map((fact) => fact.name);
    expect(names.indexOf("topics")).toBe(names.indexOf("skills") + 1);
    expect(brain.facts.find((fact) => fact.name === "topics")?.text).toBe(topicIndex(root));
    expect(brain.messages.at(-1)!.text).toContain("[topics] Topic notes in memory/ (read with memory_read):\n- memory/french.md: # French study plan");
    expect(brain.system).toBe("SYSTEM");
    expect(brain.system).not.toContain("[topics]");
    expect(brain.messages.slice(0, -1)).toEqual([{ role: "user", text: "earlier" }]);
    const mouth = await buildContext(given, "telegram", { seq: 5, text: "hi", mouth: { woken: true } });
    expect(calls).toBe(1);
    expect(mouth.system).toBe(brain.system);
    expect(mouth.messages.slice(0, -1)).toEqual(brain.messages.slice(0, -1));
    expect(mouth.facts.map((fact) => fact.name)).not.toContain("topics");
    expect(mouth.messages.at(-1)!.text).not.toContain("[topics]");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a brain turn has no [topics] fact when the dependency is absent or finds no topic note (k-topicindex-1)", async () => {
  // Purpose: prove an absent reader and a memory directory with no topic note both leave the block out.
  const base = { journal: { history: async () => [], others: async () => [], since: async () => [] }, tasksLine: async () => undefined, deferredLine: async () => undefined } satisfies Partial<ContextDeps>;
  const root = mkdtempSync(join(tmpdir(), "ha-topic-index-empty-"));
  try {
    writeFileSync(join(root, "INDEX.md"), "# Index\n");
    for (const over of [{}, { topicIndex: () => topicIndex(root) }]) {
      const { deps: given } = deps({ ...base, ...over });
      const brain = await buildContext(given, "telegram", { seq: 1, text: "hi" });
      expect(brain.facts.map((fact) => fact.name)).not.toContain("topics");
      expect(brain.messages.at(-1)!.text).not.toContain("[topics]");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a thread turn's [others] names the scope and leaves out sibling thread lines (k-otherscope-1)", async () => {
  // Purpose: the header states what a thread turn reads, and a sibling thread's line never reaches it.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => AT);
    await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "tg words" } });
    await journal.add({ kind: "owner_said", conv: "thread:id:2", payload: { text: "sibling words" } });
    const { deps: given } = deps({ journal });
    const thread = await buildContext(given, "thread:id:1", { seq: 99, text: "hi" });
    expect(thread.facts.find((fact) => fact.name === "others")?.text.split("\n")).toEqual([
      "[others] The newest lines of your conversations outside threads, oldest first:",
      "telegram owner 14:05: tg words",
    ]);
    const owner = await buildContext(given, "telegram", { seq: 99, text: "hi" });
    expect(owner.facts.find((fact) => fact.name === "others")?.text.split("\n")).toEqual([
      "[others] The newest lines of your other conversations, oldest first:",
      "thread:id:2 owner 14:05: sibling words",
    ]);
  } finally {
    await db.close();
  }
});


test("a brain owner turn alone asks for the recall cue and places it in the trailing facts before the owner's words (k-recall-cue-1)", async () => {
  // Purpose: the [recall] line is a trailing fact of a brain owner turn, system and history stay unchanged, and a mouth, wake or host turn never asks.
  const calls: unknown[] = [];
  const recallCue: ContextDeps["recallCue"] = async (input) => {
    calls.push(input);
    return "[recall] Earlier lines in this conversation outside the current window mention \"x\": #1 (2026-11-13). Use conversation_read to inspect verbatim.";
  };
  const { deps: plain } = deps();
  const { deps: given } = deps({ recallCue });
  const trigger = { seq: 5, text: "[message_id 9]\nnow", tag: "[tag]" };
  const without = await buildContext(plain, "telegram", trigger);
  const brain = await buildContext(given, "telegram", trigger);
  expect(brain.system).toBe(without.system);
  expect(brain.messages.slice(0, -1)).toEqual(without.messages.slice(0, -1));
  const names = brain.facts.map((fact) => fact.name);
  expect(names.slice(-3)).toEqual(["recall", "tag", "trigger"]);
  expect(calls).toEqual([{ conv: "telegram", triggerText: trigger.text, triggerSeq: 5, visibleHistory: expect.any(Array), visibleText: "earlier\nearlier reply" }]);
  calls.length = 0;
  const mouth = await buildContext(given, "telegram", { ...trigger, mouth: { woken: true } });
  const wake = await buildContext(given, "telegram", { seq: 5, text: wakeInput("telegram", [{ kind: "reminder", at: AT, text: "x" }], "UTC") });
  const host = await buildContext(given, "telegram", { seq: 5, text: "maintenance", wake: true });
  for (const context of [mouth, wake, host]) expect(context.facts.map((fact) => fact.name)).not.toContain("recall");
  expect(calls).toEqual([]);
});
