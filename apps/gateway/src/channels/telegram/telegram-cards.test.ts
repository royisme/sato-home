// The task status cards (`channels/telegram/telegram-cards.ts`, s-tg-7): one silent message per task, edited
// in place by a tick. The Bot API is the fake server (`test/fixtures/fake-telegram.ts`), which
// records every call and answers a queued 400 or 429 per test; the history is a mutable list and
// the clock is a number the test moves. `cardText` is pure and tested against every state.
// Caller: `bun test`.

import { expect, test } from "bun:test";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import type { History, HistoryTask } from "../../agent/history";
import { createTelegramApi } from "./telegram-api";
import { createTelegram, type Telegram, type TelegramDeps } from "./telegram";
import { cardText, createTaskCards, type TaskCards, type TaskCardsDeps } from "./telegram-cards";

const TOKEN = "123:SECRET-TOKEN-xyz";
const CHAT = 42;

/** The fake server's recorded calls for one method. */
const callsOf = (rig: { server: ReturnType<typeof startFakeTelegram> }, method: string) =>
  rig.server.calls.filter((call) => call.method === method);

/** One history task with the defaults every test overrides; `agent` and `id` never matter here. */
const task = (fields: Partial<HistoryTask> = {}): HistoryTask => ({
  id: "t-4f2a",
  title: "Fix the login test",
  agent: "claude",
  status: "running",
  startedAt: 0,
  durationMs: null,
  costUsd: null,
  summary: null,
  verdicts: [],
  ...fields,
});

/** The rig: the fake server, the api and send client on it, a fake history and a fake clock. */
const rig = (options: Pick<TaskCardsDeps, "topic" | "replyMarkup" | "formatEntities"> & Pick<TelegramDeps, "onSent"> = {}) => {
  const server = startFakeTelegram();
  const telegram = createTelegram({
    token: TOKEN,
    allowedChats: [CHAT],
    baseUrl: server.baseUrl,
    ...(options.onSent === undefined ? {} : { onSent: options.onSent }),
  }) as Telegram;
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  let tasks: HistoryTask[] = [];
  let nowMs = 0;
  const cards = createTaskCards({
    api: createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl }),
    telegram,
    chatId: CHAT,
    history: async () => ({ day: "", timeZone: "UTC", approvals: [], tasks }) as History,
    now: () => nowMs,
    language: () => "en",
    ...(options.topic === undefined ? {} : { topic: options.topic }),
    ...(options.replyMarkup === undefined ? {} : { replyMarkup: options.replyMarkup }),
    ...(options.formatEntities === undefined ? {} : { formatEntities: options.formatEntities }),
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  return {
    server,
    stages,
    cards,
    set now(next: number) {
      nowMs = next;
    },
    setTasks(next: HistoryTask[]) {
      tasks = next;
    },
  };
};

test("cardText shows each state's icon and words, the minutes after the state word and no task id", () => {
  const expected: [string, string][] = [
    ["queued", "▶ running"],
    ["starting", "▶ running"],
    ["running", "▶ running"],
    ["waiting_user", "⏸ waiting for approval"],
    ["cancel_requested", "⏳ cancelling"],
    ["recovering", "🔄 recovering"],
    ["needs_attention", "⚠ needs attention"],
    ["completed", "✅ completed"],
    ["failed", "❌ failed"],
    ["cancelled", "⏹ cancelled"],
  ];
  for (const [status, line] of expected) {
    // A living task carries its elapsed minutes; an over task without a duration shows only the
    // state word on the first line (the duration joins it when the row has one).
    expect(cardText(task({ status }), 0, "en").split("\n")[0]).toBe(
      ["completed", "failed", "cancelled"].includes(status) ? line : `${line} · 0 min`,
    );
  }
  // The same card in Chinese: one language only (s-i18n-tg), and the minutes unit from the table.
  expect(cardText(task({ status: "running" }), 0, "zh").split("\n")[0]).toBe("▶ 运行中 · 0 分钟");
  // The card carries no task id anywhere (s-prog-4).
  for (const [status] of expected) expect(cardText(task({ status }), 0, "en")).not.toContain("t-4f2a");
});

test("cardText cuts the title's first line at 80 characters and the stage at 300", () => {
  const cut = cardText(
    task({ title: `${"x".repeat(100)}\nsecond line never shown`, summary: "y".repeat(400) }),
    0,
    "en",
  ).split("\n");
  expect(cut).toEqual([
    "▶ running · 0 min",
    "x".repeat(80),
    "y".repeat(300),
  ]);
  // No summary, no third line.
  expect(cardText(task(), 0, "en").split("\n")).toEqual(["▶ running · 0 min", "Fix the login test"]);
});

test("cardText shows floor minutes while running, and rounded minutes with the cost once over", () => {
  expect(cardText(task({ startedAt: 0 }), 750_000, "en").split("\n")[0]).toBe("▶ running · 12 min");
  const done = cardText(
    task({ status: "completed", durationMs: 18 * 60_000 + 20_000, costUsd: 0.423 }),
    0,
    "en",
  ).split("\n");
  expect(done[0]).toBe("✅ completed · 18 min · $0.42");
  // No cost on the row: no dollar part.
  expect(cardText(task({ status: "completed", durationMs: 6 * 60_000 }), 0, "en").split("\n")[0]).toBe(
    "✅ completed · 6 min",
  );
});

test("a finished card shows only its two lines, never the executor's report (d-cardend-1)", () => {
  // The 963-character report the owner saw cut at 300 on a completed card (the NBA table): the
  // finished card is the state, minutes, cost and title only — the result is the agent's to tell.
  const report = `| **matchup** | **score** |\n| --- | --- |\n${"| **LAL 112 : 109 GSW** |\n".repeat(80)}`.slice(0, 963);
  expect(report).toHaveLength(963);
  expect(
    cardText(task({ status: "completed", durationMs: 60_000, costUsd: 0, summary: report }), 0, "en").split("\n"),
  ).toEqual(["✅ completed · 1 min · $0.00", "Fix the login test"]);
  expect(
    cardText(task({ status: "failed", durationMs: 60_000, costUsd: 0, summary: report }), 0, "en").split("\n"),
  ).toEqual(["❌ failed · 1 min · $0.00", "Fix the login test"]);
  // No table mark of the report survives anywhere on the finished card.
  const text = cardText(task({ status: "completed", durationMs: 60_000, costUsd: 0, summary: report }), 0, "en");
  expect(text).not.toContain("|");
  expect(text).not.toContain("**");
});

test("a running card shows the stage, the tool class verb, the quoted last line and the silence line (s-prog-4)", () => {
  const running = task({
    startedAt: 0,
    summary: "downloading chapters (3/10)",
    live: { tool: "bash", line: "curl https://example.net/chapter-1024", movedAt: 4 * 60_000 },
  });
  // The whole card in English, line by line: state and minutes, title, stage (the report line
  // with n/total), the tool class verb (never the raw name), the last output line quoted, silence.
  expect(cardText(running, 9 * 60_000, "en").split("\n")).toEqual([
    "▶ running · 9 min",
    "Fix the login test",
    "downloading chapters (3/10)",
    "running a command",
    '"curl https://example.net/chapter-1024"',
    "no new output for 5 min",
  ]);
  // The same card in Chinese: every fixed word from the zh table, the data lines unchanged.
  expect(
    cardText(
      task({
        startedAt: 0,
        title: "下载《罪案追凶》",
        summary: "下载中 (3/10)",
        live: { tool: "bash", line: "curl https://example.net/chapter-1024", movedAt: 4 * 60_000 },
      }),
      9 * 60_000,
      "zh",
    ).split("\n"),
  ).toEqual([
    "▶ 运行中 · 9 分钟",
    "下载《罪案追凶》",
    "下载中 (3/10)",
    "执行命令",
    "「curl https://example.net/chapter-1024」",
    "已有 5 分钟没有新输出",
  ]);
});

test("the verb falls back to working and the silence line waits for three minutes", () => {
  const twoMinutes = task({ live: { tool: "mystery_tool", line: "out", movedAt: 7 * 60_000 } });
  // Under three minutes of silence: no silence line, and an unknown tool class is "working".
  expect(cardText(twoMinutes, 9 * 60_000 - 1, "en").split("\n")).toEqual([
    "▶ running · 8 min",
    "Fix the login test",
    "working",
    '"out"',
  ]);
  // No running tool and no output line: no verb and no quote; movedAt 0 means "no live move yet",
  // so never a silence line either.
  expect(cardText(task({ live: { tool: undefined, line: "", movedAt: 0 } }), 9 * 60_000, "en").split("\n")).toEqual([
    "▶ running · 9 min",
    "Fix the login test",
  ]);
});

test("a running task gets one silent sendMessage and no reply markup, and a still card is never edited", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task({ startedAt: 0 })]);
    rigCards.now = 60_000;
    await rigCards.cards.tick();
    await rigCards.cards.tick();
    await rigCards.cards.tick();
    const sends = callsOf(rigCards, "sendMessage");
    expect(sends).toHaveLength(1);
    expect(sends[0]!.body).toEqual({ chat_id: CHAT, text: cardText(task({ startedAt: 0 }), 60_000, "en"), disable_notification: true });
    expect("reply_markup" in sends[0]!.body).toBe(false);
    expect(callsOf(rigCards, "editMessageText")).toHaveLength(0);
  } finally {
    rigCards.server.stop();
  }
});

test("a new summary leads to one editMessageText with the new text", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task()]);
    await rigCards.cards.tick();
    rigCards.setTasks([task({ summary: "Ran bun test: 2 failures left" })]);
    await rigCards.cards.tick();
    const edits = callsOf(rigCards, "editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.body).toEqual({
      chat_id: CHAT,
      message_id: 1,
      text: cardText(task({ summary: "Ran bun test: 2 failures left" }), 0, "en"),
    });
  } finally {
    rigCards.server.stop();
  }
});

test("a minute passing leads to one edit of the minutes line", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task()]);
    rigCards.now = 60_000;
    await rigCards.cards.tick();
    rigCards.now = 120_000;
    await rigCards.cards.tick();
    const edits = callsOf(rigCards, "editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.body).toMatchObject({ message_id: 1, text: cardText(task(), 120_000, "en") });
  } finally {
    rigCards.server.stop();
  }
});

test("running then completed is one final edit, and later ticks leave the card alone", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task({ summary: "almost there" })]);
    rigCards.now = 10 * 60_000;
    await rigCards.cards.tick();
    const over = task({
      status: "completed",
      summary: "almost there",
      durationMs: 18 * 60_000,
      costUsd: 0.42,
    });
    rigCards.setTasks([over]);
    rigCards.now = 18 * 60_000;
    await rigCards.cards.tick();
    await rigCards.cards.tick();
    await rigCards.cards.tick();
    const edits = callsOf(rigCards, "editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.body).toMatchObject({ text: cardText(over, 18 * 60_000, "en") });
    expect(String(edits[0]!.body.text)).toContain("✅ completed · 18 min · $0.42");
  } finally {
    rigCards.server.stop();
  }
});

test("the final edit after completion carries no line of the report the running card showed (d-cardend-1)", async () => {
  const rigCards = rig();
  try {
    const report = "halfway: the table follows\n| **LAL 112 : 109 GSW** |";
    rigCards.setTasks([task({ summary: report })]);
    await rigCards.cards.tick();
    rigCards.setTasks([task({ status: "completed", summary: report, durationMs: 60_000, costUsd: 0 })]);
    await rigCards.cards.tick();
    await rigCards.cards.tick();
    const edits = callsOf(rigCards, "editMessageText");
    expect(edits).toHaveLength(1);
    // The one final edit is the two finished lines; not one line of the report is on it.
    for (const line of report.split("\n")) expect(String(edits[0]!.body.text)).not.toContain(line);
    expect(String(edits[0]!.body.text)).toBe("✅ completed · 1 min · $0.00\nFix the login test");
  } finally {
    rigCards.server.stop();
  }
});

test("a task already completed at the first tick gets no card", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task({ status: "failed", durationMs: 60_000 })]);
    await rigCards.cards.tick();
    await rigCards.cards.tick();
    expect(rigCards.server.calls).toHaveLength(0);
  } finally {
    rigCards.server.stop();
  }
});

test("a failed send leaves no card and the next tick tries again", async () => {
  const rigCards = rig();
  try {
    rigCards.server.queue("sendMessage", {
      status: 400,
      body: { ok: false, description: "Bad Request: chat not found" },
    });
    rigCards.setTasks([task()]);
    await rigCards.cards.tick();
    expect(rigCards.server.calls).toHaveLength(1);
    await rigCards.cards.tick();
    const sends = callsOf(rigCards, "sendMessage");
    expect(sends).toHaveLength(2);
    expect(sends[1]!.body).toMatchObject({ disable_notification: true });
  } finally {
    rigCards.server.stop();
  }
});

test("a 400 message is not modified stores the text, so the next tick makes no call", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task()]);
    await rigCards.cards.tick();
    rigCards.server.queue("editMessageText", {
      status: 400,
      body: { ok: false, description: "Bad Request: message is not modified" },
    });
    rigCards.setTasks([task({ summary: "halfway" })]);
    await rigCards.cards.tick();
    await rigCards.cards.tick();
    expect(callsOf(rigCards, "editMessageText")).toHaveLength(1);
    // The stored text is the new one: a completed tick now still only finalizes.
    rigCards.setTasks([task({ status: "completed", summary: "halfway", durationMs: 60_000 })]);
    await rigCards.cards.tick();
    expect(callsOf(rigCards, "editMessageText")).toHaveLength(2);
  } finally {
    rigCards.server.stop();
  }
});

test("a 429 makes no further call in that tick and the next tick edits", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task(), task({ id: "t-99", title: "second" })]);
    await rigCards.cards.tick();
    rigCards.server.queue("editMessageText", {
      status: 429,
      body: { ok: false, description: "Too Many Requests", parameters: { retry_after: 30 } },
    });
    rigCards.setTasks([
      task({ summary: "first moved" }),
      task({ id: "t-99", title: "second", summary: "second moved" }),
    ]);
    await rigCards.cards.tick();
    // The flood answer stopped the tick: one edit tried, the second task untouched.
    expect(callsOf(rigCards, "editMessageText")).toHaveLength(1);
    await rigCards.cards.tick();
    expect(callsOf(rigCards, "editMessageText")).toHaveLength(3);
    const texts = callsOf(rigCards, "editMessageText").map((call) => call.body.text);
    expect(texts[1]).toContain("first moved");
    expect(texts[2]).toContain("second moved");
  } finally {
    rigCards.server.stop();
  }
});

test("a 400 message to edit not found sends a new card, and later edits use the new id", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task()]);
    await rigCards.cards.tick();
    rigCards.server.queue("editMessageText", {
      status: 400,
      body: { ok: false, description: "Bad Request: message to edit not found" },
    });
    rigCards.setTasks([task({ summary: "owner deleted the card" })]);
    await rigCards.cards.tick();
    const sends = callsOf(rigCards, "sendMessage");
    expect(sends).toHaveLength(2);
    expect(sends[1]!.body).toMatchObject({ chat_id: CHAT, disable_notification: true });
    expect(sends[1]!.body.text).toContain("owner deleted the card");
    rigCards.setTasks([task({ summary: "and it moved on" })]);
    await rigCards.cards.tick();
    const edits = callsOf(rigCards, "editMessageText");
    expect(edits).toHaveLength(2);
    // The new card is the fake's second sent message, so later edits carry its id.
    expect(edits[1]!.body).toMatchObject({ chat_id: CHAT, message_id: 2 });
  } finally {
    rigCards.server.stop();
  }
});

test("any other edit failure is one telegram_card_failed stage and the next tick retries", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task()]);
    await rigCards.cards.tick();
    rigCards.server.queue("editMessageText", {
      status: 400,
      body: { ok: false, description: "Bad Request: chat not found" },
    });
    rigCards.setTasks([task({ summary: "moved" })]);
    await rigCards.cards.tick();
    expect(rigCards.stages).toEqual([
      { stage: "telegram_card_failed", fields: { task: "t-4f2a", reason: "HTTP 400: Bad Request: chat not found" } },
    ]);
    await rigCards.cards.tick();
    expect(callsOf(rigCards, "editMessageText")).toHaveLength(2);
  } finally {
    rigCards.server.stop();
  }
});

test("the timer ticks at 15 s by default and never runs two ticks at once", async () => {
  const server = startFakeTelegram();
  try {
    let historyCalls = 0;
    let release: (() => void) | undefined;
    let fire: (() => void) | undefined;
    let intervalMs = 0;
    let cleared = false;
    const cards: TaskCards = createTaskCards({
      api: createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl }),
      telegram: createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram,
      chatId: CHAT,
      history: async () => {
        historyCalls += 1;
        if (historyCalls === 1) await new Promise<void>((resolve) => (release = resolve));
        return { day: "", timeZone: "UTC", approvals: [], tasks: [] } as History;
      },
      now: () => 0,
      language: () => "en",
      setTimer: (handler, ms) => {
        intervalMs = ms;
        fire = handler;
        return 0 as unknown as ReturnType<typeof setInterval>;
      },
      clearTimer: () => {
        cleared = true;
      },
    });
    cards.start();
    expect(intervalMs).toBe(15000);
    // The first tick hangs in its history read; the second fire is skipped, not overlapped.
    fire!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fire!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(historyCalls).toBe(1);
    release!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fire!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(historyCalls).toBe(2);
    // Stop clears the timer: the tick loop is over even if the interval would fire again.
    cards.stop();
    expect(cleared).toBe(true);
  } finally {
    server.stop();
  }
});

test("no card call carries a reply markup and no stage field carries the token", async () => {
  const rigCards = rig();
  try {
    rigCards.setTasks([task({ id: "t-1" }), task({ id: "t-2", title: "another" })]);
    rigCards.now = 5 * 60_000;
    await rigCards.cards.tick();
    rigCards.server.queue("editMessageText", {
      status: 400,
      body: { ok: false, description: "Bad Request: wrong message id" },
    });
    rigCards.setTasks([task({ id: "t-1", summary: "moved" }), task({ id: "t-2", title: "another", summary: "moved" })]);
    await rigCards.cards.tick();
    for (const call of rigCards.server.calls) {
      expect("reply_markup" in call.body).toBe(false);
    }
    expect(JSON.stringify(rigCards.stages)).not.toContain(TOKEN);
    expect(JSON.stringify(rigCards.server.calls)).not.toContain(TOKEN);
  } finally {
    rigCards.server.stop();
  }
});

test("the card text holds no FILE line", () => {
  // A running card shows the report's text, so this still checks the FILE: line is dropped.
  const text = cardText(task({ summary: "Done.\nFILE: out/report.md" }), 0, "en");
  expect(text).toContain("Done.");
  expect(text).not.toContain("FILE");
});

test("a new card of a thread's task goes into the thread's topic and is journaled there; a main task's card carries no topic (k-tgtopic-1)", async () => {
  // Purpose: prove a card's first send takes the task's topic (`topics.ofTask`) and the send client's onSent names the thread's conv, while a main task's card names telegram.
  const seen: { task?: string; conv: string }[] = [];
  const rigCards = rig({
    topic: async (taskId) => (taskId === "t-fr" ? { conv: "thread:法语", id: 10 } : undefined),
    onSent: (_full, _source, _ids, taskId, conv) => void seen.push({ ...(taskId === undefined ? {} : { task: taskId }), conv }),
  });
  try {
    rigCards.setTasks([task({ id: "t-fr" }), task({ id: "t-main" })]);
    await rigCards.cards.tick();
    const sends = callsOf(rigCards, "sendMessage");
    expect(sends.map((call) => call.body.message_thread_id)).toEqual([10, undefined]);
    expect(seen).toEqual([{ task: "t-fr", conv: "thread:法语" }, { task: "t-main", conv: "telegram" }]);
  } finally {
    rigCards.server.stop();
  }
});

test("with replyMarkup and formatEntities a live card carries its buttons and spans, an end strips them, a new revision re-edits (k-tg-cards-1)", async () => {
  // Purpose: the card's keyboard follows the task (Detail and a revision-bound Cancel while it lives, none once over) and a refused span set never loses the edit.
  let revision = 3;
  const markup = async (row: HistoryTask) =>
    ["completed", "failed", "cancelled"].includes(row.status)
      ? { inline_keyboard: [] }
      : { inline_keyboard: [[{ text: "Detail", callback_data: `tk:d:${row.id}` }, { text: "Cancel", callback_data: `tk:c:${row.id}:${revision}` }]] };
  const h = rig({ replyMarkup: markup, formatEntities: true });
  try {
    h.setTasks([task()]);
    await h.cards.tick();
    const sent = callsOf(h, "sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({
      text: "▶ running · 0 min\nFix the login test",
      disable_notification: true,
      reply_markup: { inline_keyboard: [[{ callback_data: "tk:d:t-4f2a" }, { callback_data: "tk:c:t-4f2a:3" }]] },
      entities: [{ type: "bold", offset: 0, length: 17 }, { type: "bold", offset: 18, length: 18 }],
    });

    // Same text, new revision: the keyboard alone makes an edit.
    revision = 4;
    await h.cards.tick();
    const edits = callsOf(h, "editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.body).toMatchObject({ text: "▶ running · 0 min\nFix the login test", reply_markup: { inline_keyboard: [[{}, { callback_data: "tk:c:t-4f2a:4" }]] } });
    // Nothing changed: no edit.
    await h.cards.tick();
    expect(callsOf(h, "editMessageText")).toHaveLength(1);

    // The end: the edit is refused for its spans once, sent plain, and the dead buttons are stripped.
    h.server.queue("editMessageText", { status: 400, body: { ok: false, description: "Bad Request: can't parse entities" } });
    h.setTasks([task({ status: "completed", durationMs: 120_000 })]);
    await h.cards.tick();
    const final = callsOf(h, "editMessageText").slice(1);
    expect(final).toHaveLength(2);
    expect(final[0]!.body).toMatchObject({ text: "✅ completed · 2 min\nFix the login test", reply_markup: { inline_keyboard: [] } });
    expect(final[0]!.body).toHaveProperty("entities");
    const { entities: _refused, ...plain } = final[0]!.body;
    expect(final[1]!.body).toEqual(plain);
    expect(h.stages).toEqual([{ stage: "telegram_format_fallback", fields: { reason: "telegram_400" } }]);
    // Final: no further edit.
    await h.cards.tick();
    expect(callsOf(h, "editMessageText")).toHaveLength(3);
  } finally {
    h.server.stop();
  }
});

test("without replyMarkup no card send or edit carries a keyboard or entities (k-tg-cards-1)", async () => {
  // Purpose: the new deps are opt-in; a caller that passes neither gets the plain cards of s-tg-7.
  const h = rig();
  try {
    h.setTasks([task()]);
    await h.cards.tick();
    h.setTasks([task({ status: "completed" })]);
    await h.cards.tick();
    for (const call of [...callsOf(h, "sendMessage"), ...callsOf(h, "editMessageText")]) {
      expect(call.body).not.toHaveProperty("reply_markup");
      expect(call.body).not.toHaveProperty("entities");
    }
  } finally {
    h.server.stop();
  }
});
