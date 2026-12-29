// Purpose: a mouth turn reads only the talk and the facts it can use, in the stated order, with its own lines marked and its brain's lines named, and every line it reads the brain reads too (k-mouthroute-1).
import { expect, test } from "bun:test";
import { createJournal, type JournalRow } from "../coordinator/journal";
import { COMMAND_MENU, pageCard, telegramCard } from "../../test/fixtures/channels";
import { buildMouthCard } from "../agent/home-card";
import { deviceCard } from "../channels/device/device-card";
import { DEVICE_TAG, PAGE_TAG } from "../channels/voice/home-llm";
import { config } from "../config";
import { openDb } from "../db/open";
import { buildContext, type ContextDeps } from "./context";
import { BRAIN_WORDS_CUT, type BrainState } from "./mouth-view";

/** 2026-11-13 14:05 UTC. */
const AT = Date.parse("2026-11-13T14:05:00Z");

/** The contract, word for word as k-mouthroute-1 gives it (a literal, so a reworded constant fails). */
const MIND = [
  "[mind] You are answering as your mouth: at once, with no tools. You see this conversation and the facts in this message, and nothing else. Your brain has your tools, notes, tasks and other conversations. Start every reply with one of three markers; the host removes it and speaks the words after it to the owner.",
  "[SILENT] The words were not said to you: people talking to each other, a lesson, a call, a video, a stray sound. The microphone hears the whole room, and much of it is not for you. Nothing is spoken.",
  "[FAST] Talk that you can finish yourself, from this conversation and the facts here. You can do, change, play and keep nothing: if he wants anything done, played, changed or remembered, however small, it is [BRAIN].",
  "[BRAIN] Everything else said to you: a request to do, play, change, send, keep, remember or look something up, a change to such a request, the state of a task, a fact that is not here, an answer to something your brain asked. Your brain gets the owner's words, begins only when you have finished speaking, and speaks after you. Say now, to the owner, one short sentence of your own about what you are going to do. It has not happened yet, so never say it as done; nothing is done, found or saved until your brain has said so here.",
];

/** Every part a turn can carry is there, so a part that reaches the mouth unasked shows. */
const full = (over: Partial<ContextDeps> = {}): ContextDeps => ({
  journal: { history: async () => [], others: async () => [{ seq: 1, at: AT, conv: "telegram", kind: "owner_said", text: "OTHERS" }], since: async () => [{ seq: 2, at: AT, conv: null, kind: "task_progress", task: "t-1", payload: { text: "SINCE" } }] },
  system: (_conv, _identity, mind) => (mind === "mouth" ? "MOUTH SYSTEM" : "SYSTEM"),
  threads: () => ["thread:法语"],
  label: (conv) => conv,
  members: () => ["a"],
  tasksLine: async () => "[tasks] t-1 running",
  deferredLine: async () => "[deferred] web_fetch",
  featureIndex: () => "[features] FEATURES",
  skillIndex: () => "[skills] SKILLS",
  topicIndex: () => "[topics] TOPICS",
  card: () => "WHOLE CARD",
  mouthCard: () => "MOUTH CARD",
  speech: () => "SPEECH",
  recallCue: async () => "[recall] RECALL",
  timeZone: "UTC",
  now: () => AT,
  ...over,
});

test("the last message holds the card, the time, the tasks, the speech, the brain, the contract, the tag without its last sentence, the tone and the words, and nothing else", async () => {
  const brain: BrainState = { since: AT - 41_900, words: ["查天气"], finished: false, queued: [] };
  const context = await buildContext(full(), "device", { seq: 5, text: "进展如何", tag: DEVICE_TAG, tone: { label: "calm", confidence: 0.9 }, mouth: { brain } });
  expect(context.system).toBe("MOUTH SYSTEM");
  expect(context.facts.map((fact) => fact.name)).toEqual(["card", "now", "tasks", "speech", "brain", "mind", "tag", "tone", "trigger"]);
  expect(context.messages).toEqual([{ role: "user", text: [
    "MOUTH CARD",
    "[now] Friday 2026-11-13 14:05 (UTC)",
    "[tasks] t-1 running",
    "SPEECH",
    "[brain] Your brain has been working for 41 s on these words of the owner: «查天气». It has not finished; when it has, its answer is told by itself, in a turn of its own.",
    ...MIND,
    "[device] Speech-to-text wrote this from what the room audio board's microphone heard; it does not tell who spoke or to whom. Your reply is spoken aloud by the board.",
    "[tone] A classifier that heard the audio of these words rated the voice: calm (confidence 0.90).",
    "进展如何",
  ].join("\n") }]);
  // The channels' own tags still end with the sentence, for the turns that have no marks.
  for (const tag of [DEVICE_TAG, PAGE_TAG]) expect(tag).toEndWith(" A reply that is empty or starts with [SILENT] sends nothing.");
});

test("the brain line has four forms, each text cut at 300 characters, the waiting words also stand alone, and there is none when there is nothing to tell", async () => {
  const lines = async (brain?: BrainState) => (await buildContext(full(), "page", { seq: 5, text: "hi", mouth: brain === undefined ? {} : { brain } })).facts.find((fact) => fact.name === "brain")?.text;
  const base = { since: AT - 41_000, finished: false, queued: [] };
  expect(await lines()).toBeUndefined();
  expect(await lines({ ...base, words: ["一", "二"] })).toBe("[brain] Your brain has been working for 41 s on these words of the owner: «一», «二». It has not finished; when it has, its answer is told by itself, in a turn of its own.");
  expect(await lines({ ...base, words: ["一"], finished: true })).toBe("[brain] Your brain has finished these words of the owner: «一». Its answer is told in a turn of its own, right after this reply.");
  expect(await lines({ ...base, words: [] })).toBe("[brain] Your brain has been working for 41 s on something that is not these words: the end of a task, a reminder or a note.");
  // No turn works (the owner stopped it), but words wait.
  expect(await lines({ words: [], finished: false, queued: ["二"] })).toBe("[brain] These words of the owner wait for your brain's next turn: «二».");
  expect(await lines({ ...base, words: ["一"], queued: ["长".repeat(BRAIN_WORDS_CUT + 1)] })).toBe([
    "[brain] Your brain has been working for 41 s on these words of the owner: «一». It has not finished; when it has, its answer is told by itself, in a turn of its own.",
    `[brain] These words of the owner wait for your brain's next turn: «${"长".repeat(300)}».`,
  ].join("\n"));
});

test("the talk has no wake row, marks the mouth's own lines, names the brain's, leaves out what nobody heard, and is all in the brain's view of the same moment", async () => {
  // Purpose: read through the real journal, so the window and the trigger rule are the ones a live turn has.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => AT);
    const add = (row: Pick<JournalRow, "kind" | "payload">) => journal.add({ conv: "device", ...row });
    const mouth = (payload: Record<string, unknown>) => add({ kind: "agent_said", payload: { reply_to: 0, interrupted: false, mind: "mouth", heard: payload.full, ...payload } });
    const brain = (text: string) => add({ kind: "agent_said", payload: { reply_to: 0, interrupted: false, mind: "brain", full: text, heard: text } });
    await add({ kind: "owner_said", payload: { text: "你好" } });
    await mouth({ full: "我在。", route: "fast" });
    await add({ kind: "owner_said", payload: { text: "放首歌" } });
    await mouth({ full: "好，我去放。", route: "brain" });
    await add({ kind: "wake", payload: { text: "WAKE ROW" } });
    await brain("放好了。");
    await brain("[SILENT]");
    await mouth({ full: "[SILENT]", heard: "", route: "silent" });
    await mouth({ full: "没有记号", route: "none" });
    // Rows from before the marks.
    await mouth({ full: "旧的交接", handed: true, note: "OLD NOTE" });
    await mouth({ full: "旧的回答" });
    await mouth({ full: "[SILENT]\n\n旧", heard: "" });
    // A cut reply is what was heard of it.
    await mouth({ full: "好的，我马上去", heard: "好的", interrupted: true, route: "brain" });
    const seq = await add({ kind: "owner_said", payload: { text: "现在呢" } });
    await add({ kind: "owner_said", payload: { text: "LATER" } });
    const deps = full({ journal });
    const view = await buildContext(deps, "device", { seq, text: "现在呢", mouth: {} });
    expect(view.messages.slice(0, -1)).toEqual([
      { role: "user", text: "你好" },
      { role: "assistant", text: "[FAST] 我在。" },
      { role: "user", text: "放首歌" },
      { role: "assistant", text: "[BRAIN] 好，我去放。" },
      { role: "user", text: "[your brain, spoken to the owner] 放好了。" },
      { role: "assistant", text: "[SILENT]" },
      { role: "assistant", text: "[FAST] 没有记号" },
      { role: "assistant", text: "[BRAIN] 旧的交接" },
      { role: "assistant", text: "[FAST] 旧的回答" },
      { role: "assistant", text: "[SILENT]" },
      { role: "assistant", text: "[BRAIN] 好的" },
    ]);
    // The brain reads every one of these lines, unmarked, and its own view still has the wake row.
    const brainView = await buildContext(deps, "device", { seq, text: "现在呢" });
    const brainLines = brainView.messages.map((message) => message.text);
    for (const { text } of view.messages.slice(0, -1)) {
      const said = text.replace(/^\[(FAST|BRAIN|your brain, spoken to the owner)\] /, "");
      expect(brainLines.some((line) => line.startsWith(said))).toBe(true);
    }
    expect(brainLines).toContain("WAKE ROW");
    expect(JSON.stringify(brainLines)).not.toMatch(/\[FAST\]|\[BRAIN\]|your brain, spoken/);
  } finally {
    await db.close();
  }
});

test("with every channel's card there, the board's view has only the board's notes and the page's only the page's, with no Telegram command and no thread", async () => {
  const page = pageCard(() => true);
  const board = deviceCard({ validPhrase: () => true, set: () => false, joined: () => {}, report: () => undefined, refusal: () => undefined, kept: () => undefined, connected: () => true }, "UTC", () => undefined);
  const telegram = telegramCard({ telegram: {} as never, lastSuccess: () => AT, topics: () => ({ on: true, timeZone: "UTC", threads: [{ label: "thread:法语" }] }) }, () => AT);
  const cards = { page: () => page, device: () => board, telegram: () => telegram };
  const deps = full({ mouthCard: (conv) => buildMouthCard(conv, { config, cards }) });
  const quiet = `Quiet hours: ${config.quietHours.start}-${config.quietHours.end} (${config.quietHours.timeZone}).`;
  for (const [conv, own, other] of [["device", board, page], ["page", page, board]] as const) {
    const view = await buildContext(deps, conv, { seq: 5, text: "hi", mouth: {} });
    expect(view.facts[0]).toEqual({ name: "card", text: [...own.notes, quiet].join("\n") });
    const all = JSON.stringify(view);
    for (const note of [...other.notes, ...telegram.notes, "thread:", ...COMMAND_MENU.map((entry) => `/${entry.command}:`)]) expect(all).not.toContain(note);
  }
});

test("a summary stays as every turn reads it, and the mouth gets no [gap] line", async () => {
  const deps = full({ journal: {
    history: async () => [
      { seq: 9, at: AT, kind: "summary", conv: "device", task: null, payload: { through: 4, text: "SUMMARY" } },
      { seq: 8, at: AT, kind: "owner_said", conv: "device", task: null, payload: { text: "早" } },
    ],
    others: async () => [], since: async () => [],
    pending: async () => ({ through: 4, first: 5, lines: 4, chars: 100, oldest: AT }) as never,
  } });
  const mouth = await buildContext(deps, "device", { seq: 10, text: "hi", mouth: {} });
  const brain = await buildContext(deps, "device", { seq: 10, text: "hi" });
  expect(mouth.messages[0]).toEqual({ role: "user", text: "[summary] Your own summary of the earlier lines of this conversation, through line #4, written Friday 2026-11-13 14:05:\nSUMMARY" });
  expect(brain.messages[0]!.text).toStartWith(mouth.messages[0]!.text);
  expect(brain.messages[0]!.text).toContain("[gap]");
});
