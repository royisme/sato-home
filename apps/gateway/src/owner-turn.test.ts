// The owner turn (`owner-turn.ts`, s-tg-4): the Telegram text turn and the page's spoken turn
// run the same path — the persona reload, the host's lines and the model — over a fake
// conversation. Caller: `bun test`.

import { expect, test } from "bun:test";
import type { Conversation } from "./agent/conversation";
import type { OwnerChannel } from "./agent/conversation-prompts";
import { telegramChannel } from "./channels/telegram/telegram-tags";
import { turnStream } from "./agent/conversation-fixture";
import { claimOwnerWords, clearOwnerWords, recentOwnerWords } from "./executor/owner-words";
import { createOwnerTurns, type OwnerTurnDeps } from "./owner-turn";

const NOW = new Date("2026-11-05T15:00:00Z");
const TIME_ZONE = "UTC";
/** The host line every owner turn opens with (k-now-1): the fixed clock's time in `TIME_ZONE`. */
const NOW_LINE = "[now] Thursday 2026-11-05 15:00 (UTC)";

const setup = (options: Pick<OwnerTurnDeps, "tasksLine" | "deferredLine" | "repairNote"> = {}) => {
  const submits: { text: string; heard?: string; channel?: OwnerChannel; tasks?: string; images?: unknown[] }[] = [];
  let scripted: string[] = [];
  const conversation: Pick<Conversation, "submit"> = {
    submit(text, submitOptions) {
      submits.push(submitOptions === undefined ? { text } : { text, ...submitOptions });
      const deltas = scripted;
      scripted = [];
      return turnStream((async function* () {
        for (const delta of deltas) yield delta;
      })());
    },
  };
  const turns = createOwnerTurns({
    conversation,
    now: () => NOW,
    timeZone: TIME_ZONE,
    onStage: () => {},
    ...(options.tasksLine === undefined ? {} : { tasksLine: options.tasksLine }),
    ...(options.deferredLine === undefined ? {} : { deferredLine: options.deferredLine }),
    ...(options.repairNote === undefined ? {} : { repairNote: options.repairNote }),
  });
  return { turns, submits, reply: (...deltas: string[]) => void (scripted = deltas) };
};

const collect = async (stream: AsyncIterable<string>): Promise<string[]> => {
  const deltas: string[] = [];
  for await (const delta of stream) deltas.push(delta);
  return deltas;
};

test("ownerText reaches the conversation with the channel, and ownerTurn without one", async () => {
  const s = await setup();
  s.reply("好");
  await collect(s.turns.ownerText("可以吗", { channel: telegramChannel("text") }));
  s.reply("好");
  await collect(s.turns.ownerTurn("继续"));
  expect(s.submits).toEqual([
    { text: "可以吗", channel: telegramChannel("text"), tasks: NOW_LINE },
    { text: "继续", tasks: NOW_LINE },
  ]);
});

test("every channel's turn carries the [tasks] line once and its text lands in the owner-words ring", async () => {
  clearOwnerWords();
  const s = await setup({ tasksLine: () => Promise.resolve("[tasks] t1 running: a") });
  await collect(s.turns.ownerTurn("first"));
  await collect(s.turns.ownerText("second", { channel: telegramChannel("text") }));
  expect(s.submits).toEqual([
    { text: "first", tasks: `${NOW_LINE}\n[tasks] t1 running: a` },
    { text: "second", channel: telegramChannel("text"), tasks: `${NOW_LINE}\n[tasks] t1 running: a` },
  ]);
  // The words wait unclaimed until a task takes them (s-aud-2): the ring the next task claims.
  claimOwnerWords("t-words", null);
  expect(recentOwnerWords("t-words")).toEqual(["first", "second"]);
});

test("no tasks line: the turn carries the [now] line alone", async () => {
  const s = await setup({ tasksLine: () => Promise.resolve(undefined) });
  await collect(s.turns.ownerTurn("plain"));
  expect(s.submits).toEqual([{ text: "plain", tasks: NOW_LINE }]);
});

// k-now-1: the fixed clock and zone, so the exact line the host states is the one asserted.
test("with a fixed clock and zone, an owner turn's tasks text starts with the [now] line", async () => {
  const s = await setup();
  await collect(s.turns.ownerTurn("现在几点了？"));
  expect(s.submits[0]?.tasks?.startsWith(NOW_LINE)).toBe(true);
});

test("with a tasks line and a deferred-tools line, the [now] line is first and both follow unchanged", async () => {
  const tasks = "[tasks] t1 running: a";
  const deferred = "Tools not loaded yet: telegram_react.";
  const s = await setup({ tasksLine: () => Promise.resolve(tasks), deferredLine: () => Promise.resolve(deferred) });
  await collect(s.turns.ownerTurn("hello"));
  expect(s.submits[0]?.tasks).toBe(`${NOW_LINE}\n${tasks}\n${deferred}`);
});

test("a photo turn reaches the conversation with its caption and a text ref", async () => {
  const s = await setup();
  s.reply("是登录页。");
  const text = "看这个\n[image ref r1, 1 KB, image/jpeg]";
  await collect(s.turns.ownerText(text, { channel: telegramChannel("text") }));
  expect(s.submits).toEqual([{ text, channel: telegramChannel("text"), tasks: NOW_LINE }]);
});

// A sentence that starts with 记住 is an ordinary owner turn: the conversation receives the
// text unchanged and the reply is the model's (no local save, no fixed line).
test("a sentence that starts with 记住 is an ordinary owner turn", async () => {
  const s = await setup();
  s.reply("好的，我记下了。");
  expect(await collect(s.turns.ownerTurn("记住 我喜欢简短回答"))).toEqual(["好的，我记下了。"]);
  expect(s.submits).toEqual([{ text: "记住 我喜欢简短回答", tasks: NOW_LINE }]);
});

test("a repair note rides the first owner turn only, before the [tasks] line", async () => {
  const s = await setup({ repairNote: "[config] repaired", tasksLine: () => Promise.resolve("[tasks] t1 running: a") });
  for await (const _ of s.turns.ownerTurn("first")) void _;
  for await (const _ of s.turns.ownerTurn("second")) void _;
  expect(s.submits.map((submit) => submit.tasks)).toEqual([
    `${NOW_LINE}\n[config] repaired\n[tasks] t1 running: a`,
    `${NOW_LINE}\n[tasks] t1 running: a`,
  ]);
});
