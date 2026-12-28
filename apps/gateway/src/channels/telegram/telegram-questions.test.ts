// The question cards (`channels/telegram/telegram-questions.ts`, s-ask-2): the `ch:` `callback_data` form and
// its 64-byte budget, the keyboard with one button per option, the card a fake Bot API receives —
// sent at once and not silent, quiet hours included — and one tap of each kind against a fake
// question bridge: what is answered, what the message is edited to, and that every tap ends in
// exactly one `answerCallbackQuery`. The `ap:` route's refusal of a question row is here too.
// Caller: `bun test`.

import { expect, test } from "bun:test";
import type { PendingRequest, TaskController } from "../../agent/tools";
import { Approvals } from "../../agent/approvals";
import { type QuestionCard, Questions } from "../../agent/questions";
import { SqliteTaskController } from "../../agent/tasks";
import type { TaskHandle } from "../../executor/types";
import type { Lang } from "../../voice/host-lines";
import { createTelegram } from "./telegram";
import { createTelegramApproval } from "./telegram-approval";
import { routeCallback } from "./telegram-callbacks";
import { createTelegramApi } from "./telegram-api";
import {
  parseQuestionCallback,
  questionCallbackData,
  questionKeyboard,
  questionTelegramText,
  createTelegramQuestions,
} from "./telegram-questions";
import { QUESTION_LINES } from "./telegram-lines";
import type { TgCallback } from "./telegram-poll";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { openDb } from "../../db/open";

/** sha256 hex length, built here so no magic string drifts from the real form. */
const DIGEST = "0123456789abcdef".repeat(4);

const TOKEN = "123:SECRET-TOKEN-xyz";
const CHAT = 42;

/** The card rows the tests above the integration section write to; no request row backs them. */
const store = await openDb(":memory:");
const persisted = { database: store.database, chatId: CHAT, now: () => 0 };

const card = (over: Partial<QuestionCard> = {}): QuestionCard => ({
  requestId: "q-1",
  taskId: "t-1",
  revision: 3,
  digest: DIGEST,
  question: "Which database should I use?",
  options: ["SQLite", "DuckDB"],
  expiresAt: 0,
  ...over,
});

/** One recorded `answer` of the fake bridge. */
type AnswerCall = { requestId: string; option: string; revision: number; digest: string; via: string };

/** The bridge as the buttons see it: the rows it still lists, and every `answer` it was asked. */
const fakeQuestions = (initial: QuestionCard[]) => {
  const pending = [...initial];
  const answers: AnswerCall[] = [];
  let refuseNext = false;
  const questions = {
    async pending() {
      return [...pending];
    },
    async answer(requestId: string, option: string, revision: number, digest: string, via: string) {
      answers.push({ requestId, option, revision, digest, via });
      if (refuseNext) {
        refuseNext = false;
        return { rejected: "stale" as const };
      }
      const found = pending.find((row) => row.requestId === requestId);
      if (found === undefined || found.revision !== revision || found.digest !== digest || !found.options.includes(option)) {
        return { rejected: "stale" as const };
      }
      pending.splice(pending.indexOf(found), 1);
      return "answered" as const;
    },
  };
  return { pending, answers, questions, refuse: () => void (refuseNext = true) };
};

/** The Bot API as the buttons use it: every call recorded, every answer ok; a delete Telegram
 * refuses (`refuseDelete`) is how the fallback edit gets exercised. */
const fakeApi = () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let refuseDelete = false;
  const api = {
    async call<T>(
      method: string,
      params: object,
    ): Promise<{ ok: true; result: T } | { ok: false; status: 400; reason: string }> {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === "deleteMessage" && refuseDelete) {
        return { ok: false, status: 400, reason: "message to delete not found" };
      }
      return { ok: true, result: undefined as T };
    },
  };
  return { calls, api, refuseDelete: () => void (refuseDelete = true) };
};

/** One rig per test: the bridge's rows and the recorded api calls, in one language. */
const rig = (cards: QuestionCard[], language: Lang = "en") => {
  const bridge = fakeQuestions(cards);
  const { calls, api, refuseDelete } = fakeApi();
  const questions = createTelegramQuestions({
    ...persisted,
    api,
    telegram: { send: async () => ({ ok: true, messageIds: [1] }), sendFile: async () => ({ ok: true, messageIds: [1] }) },
    questions: bridge.questions,
    language: () => language,
  });
  return { ...bridge, calls, refuseDelete, questions };
};

const tap = (questions: { onCallback(cb: TgCallback): Promise<void> }, data: string, id = "cb-1"): Promise<void> =>
  questions.onCallback({ id, chatId: CHAT, fromId: CHAT, messageId: 100, data });

const EXPIRED = QUESTION_LINES.en.expired;

test("callback_data fits in 64 bytes and parses back; a long id falls back, a longer gets no buttons", () => {
  const id = crypto.randomUUID();
  const data = questionCallbackData(id, 3, DIGEST, 2);
  expect(data).toBe(`ch:${id}:3:${DIGEST.slice(0, 12)}:2`);
  expect(new TextEncoder().encode(data!).length).toBeLessThanOrEqual(64);
  expect(parseQuestionCallback(data!)).toEqual({
    requestId: id, revision: 3, prefix: DIGEST.slice(0, 12), index: 2,
  });

  // The budget is arithmetic: "ch:" + id + ":3:" + prefix + ":2", so 46 characters leave room for
  // 8 hex but not 12, and 60 leave room for none.
  const long = "e".repeat(46);
  expect(questionCallbackData(long, 3, DIGEST, 2)).toBe(`ch:${long}:3:${DIGEST.slice(0, 8)}:2`);
  expect(questionCallbackData("e".repeat(60), 3, DIGEST, 2)).toBeUndefined();
  expect(questionKeyboard(card({ requestId: "e".repeat(60) }))).toBeUndefined();

  expect(parseQuestionCallback("hello")).toBeUndefined();
  expect(parseQuestionCallback(`ch:x:3:${DIGEST.slice(0, 12)}:4`)).toBeUndefined();
  expect(parseQuestionCallback(`ch:x:three:${DIGEST.slice(0, 12)}:1`)).toBeUndefined();
  expect(parseQuestionCallback(`ch:x:3:zzzzzzzzzzzz:1`)).toBeUndefined();
});

test("the keyboard is one button per option, one row each, bound to the row's revision and digest", () => {
  expect(questionKeyboard(card())).toEqual({
    inline_keyboard: [
      [{ text: "SQLite", callback_data: `ch:q-1:3:${DIGEST.slice(0, 12)}:0` }],
      [{ text: "DuckDB", callback_data: `ch:q-1:3:${DIGEST.slice(0, 12)}:1` }],
    ],
  });
});

test("sendCard sends one message at once, with the keyboard and with sound", async () => {
  const fake = startFakeTelegram();
  try {
    const api = createTelegramApi({ token: TOKEN, baseUrl: fake.baseUrl });
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: fake.baseUrl });
    if (telegram === undefined) throw new Error("the fake channel is configured");
    const questions = createTelegramQuestions({
      ...persisted, api, telegram, questions: fakeQuestions([]).questions, language: () => "zh",
    });

    expect(await questions.sendCard(card())).toBe(true);
    const sent = fake.calls.filter((call) => call.method === "sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.text).toBe(questionTelegramText(card(), "zh"));
    expect(sent[0]!.body.reply_markup).toEqual(questionKeyboard(card()));
    // Not silent: a question blocks its task, so it reaches the phone in quiet hours too.
    expect(sent[0]!.body.disable_notification).toBeUndefined();
  } finally {
    fake.stop();
  }
});

test("a tap answers with the row's own option, dismisses the card and ends in one answerCallbackQuery", async () => {
  const row = card();
  const h = rig([row]);
  await tap(h.questions, `ch:q-1:3:${DIGEST.slice(0, 12)}:1`);

  expect(h.answers).toEqual([
    { requestId: "q-1", option: "DuckDB", revision: 3, digest: DIGEST, via: "telegram" },
  ]);
  expect(h.pending).toEqual([]);
  // A decided card leaves the chat (s-card-1): the toast first, then the delete; the edit is the
  // fallback only, so it is not called while the delete succeeds.
  expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage"]);
  expect(h.calls.find((call) => call.method === "deleteMessage")?.params).toEqual({ chat_id: CHAT, message_id: 100 });
  expect(h.calls.filter((call) => call.method === "answerCallbackQuery")).toEqual([
    { method: "answerCallbackQuery", params: { callback_query_id: "cb-1", text: QUESTION_LINES.en.chosen("DuckDB") } },
  ]);
});

test("a delete Telegram refuses falls back to the old edit, so no dead button stays", async () => {
  const row = card();
  const h = rig([row]);
  h.refuseDelete();
  await tap(h.questions, `ch:q-1:3:${DIGEST.slice(0, 12)}:0`);

  expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage", "editMessageText"]);
  const edit = h.calls.find((call) => call.method === "editMessageText");
  expect(edit?.params.text).toBe(`${questionTelegramText(row, "en")}\n${QUESTION_LINES.en.chosen("SQLite")}`);
  expect(edit?.params.reply_markup).toBeUndefined();
});

test("a stale tap answers nothing but still removes the dead card: toast, delete, fallback", async () => {
  const row = card();
  // Answered on the phone first: the bridge no longer lists it.
  const gone = rig([]);
  await tap(gone.questions, `ch:q-1:3:${DIGEST.slice(0, 12)}:0`);
  // A tap on the revision before the row's.
  const older = rig([row]);
  await tap(older.questions, `ch:q-1:2:${DIGEST.slice(0, 12)}:0`);
  // A tap whose prefix names a different question than the row's digest.
  const changed = rig([card({ digest: "f".repeat(64) })]);
  await tap(changed.questions, `ch:q-1:3:${DIGEST.slice(0, 12)}:0`);
  // An index the row's options do not have.
  const beyond = rig([row]);
  await tap(beyond.questions, `ch:q-1:3:${DIGEST.slice(0, 12)}:3`);

  for (const h of [gone, older, changed, beyond]) {
    expect(h.answers).toEqual([]);
    // The refusal answers the toast and then dismisses the dead card (s-card-3): no answer is
    // recorded, but the card leaves the chat.
    expect(h.calls).toEqual([
      { method: "answerCallbackQuery", params: { callback_query_id: "cb-1", text: EXPIRED } },
      { method: "deleteMessage", params: { chat_id: CHAT, message_id: 100 } },
    ]);
  }

  // A delete Telegram refuses falls back to stripping the buttons: the row is gone, so there is
  // no text to rebuild.
  const refused = rig([]);
  refused.refuseDelete();
  await tap(refused.questions, `ch:q-1:3:${DIGEST.slice(0, 12)}:0`);
  expect(refused.calls.map((call) => call.method)).toEqual([
    "answerCallbackQuery",
    "deleteMessage",
    "editMessageReplyMarkup",
  ]);
  expect(refused.calls.at(-1)?.params).toEqual({ chat_id: CHAT, message_id: 100, reply_markup: { inline_keyboard: [] } });
});

test("a refused answer is told expired and the dead card still leaves the chat, in the owner's language", async () => {
  const row = card();
  const h = rig([row], "zh");
  h.refuse();
  h.refuseDelete();
  await tap(h.questions, `ch:q-1:3:${DIGEST.slice(0, 12)}:0`);

  // Another channel answered first, so this tap decides nothing — but the card is dead either
  // way: deleted, or the buttons stripped when Telegram refuses the delete (s-card-3).
  expect(h.answers).toHaveLength(1);
  expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage", "editMessageReplyMarkup"]);
  expect(h.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params.text).toBe(QUESTION_LINES.zh.expired);
  expect(h.calls.at(-1)?.params).toEqual({ chat_id: CHAT, message_id: 100, reply_markup: { inline_keyboard: [] } });
});

test("an unparsable callback_data is answered expired, and nothing else is called", async () => {
  const h = rig([card()]);
  await tap(h.questions, "hello");
  expect(h.answers).toEqual([]);
  expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery"]);
});

test("the ch: tag reaches the question handler; every other tap is the approval's fallback", async () => {
  const h = rig([card()]);
  const fallbacks: string[] = [];
  const routed = routeCallback(
    { ch: h.questions.onCallback },
    async (cb) => {
      fallbacks.push(cb.data);
    },
  );
  await routed({ id: "cb-1", chatId: CHAT, fromId: CHAT, messageId: 100, data: `ch:q-1:3:${DIGEST.slice(0, 12)}:0` });
  await routed({ id: "cb-2", chatId: CHAT, fromId: CHAT, messageId: 101, data: "xx:whatever" });
  expect(h.answers.map((answer) => answer.option)).toEqual(["SQLite"]);
  expect(fallbacks).toEqual(["xx:whatever"]);
});

test("the ap: route refuses a question row: no answer, the row stays pending", async () => {
  const row: PendingRequest = {
    requestId: "q-1", taskId: "t-1", kind: "question",
    prompt: "Which database should I use?", summary: "question", revision: 3, digest: DIGEST, risk: "normal",
  };
  const answers: unknown[] = [];
  const controller: Pick<TaskController, "requests" | "answer"> = {
    async requests() {
      return [row];
    },
    async answer(...args: unknown[]) {
      answers.push(args);
      return "approved";
    },
  };
  const { calls, api } = fakeApi();
  const approval = createTelegramApproval({ api, controller, onAnswered: () => {}, language: () => "en", now: () => 0 });

  await tap(approval, `ap:q-1:3:${DIGEST.slice(0, 12)}:a`);
  expect(answers).toEqual([]);
  expect(calls).toEqual([
    { method: "answerCallbackQuery", params: { callback_query_id: "cb-1", text: EXPIRED } },
    { method: "deleteMessage", params: { chat_id: CHAT, message_id: 100 } },
  ]);
});

// evo-a2: the cards recorded in `ha_question_cards` and stripped when the question ends. Everything below is
// real except the Bot API: a database, the question bridge, the controller, the Telegram client and a fake server.

const QUIET = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const CLOCK = Date.parse("2026-11-05T19:00:00Z");
const clock = { now: CLOCK };

const cardRig = async () => {
  const db = await openDb(":memory:");
  const handles = new Map<string, TaskHandle>();
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {},
    answer: () => {},
    choose: () => true,
    sessionId: undefined,
  };
  const controller = new SqliteTaskController({
    database: db.database, root: "/tmp", now: () => clock.now, launch: async () => {}, handles,
  });
  const approvals = new Approvals({
    database: db.database, now: () => clock.now, quiet: QUIET, approvalMinutes: 120,
    onQuestionExpired: (requestId, taskId) => handles.get(taskId)?.choose?.(requestId, undefined),
  });
  const bridge = new Questions({ database: db.database, now: () => clock.now, quiet: QUIET, handles });
  const fake = startFakeTelegram();
  const api = createTelegramApi({ token: TOKEN, baseUrl: fake.baseUrl });
  const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: fake.baseUrl });
  if (telegram === undefined) throw new Error("the fake channel is configured");
  const cards = createTelegramQuestions({
    database: db.database, chatId: CHAT, now: () => clock.now, api, telegram, questions: bridge, language: () => "en",
  });
  const started = await controller.start({
    requestKey: `session-1:${crypto.randomUUID()}`, objective: "fix the failing check", constraints: [], acceptance: [],
  });
  if ("refused" in started) throw new Error(started.refused);
  await controller.record(started.taskId, { type: "init", sessionId: "session-1" });
  handles.set(started.taskId, handle);
  const ask = async (requestId = "q-1") => {
    const event = { type: "question" as const, requestId, question: "Which database?", options: ["SQLite", "DuckDB"] };
    await controller.record(started.taskId, event);
    await bridge.register(started.taskId, event, { handle });
  };
  const requestOf = (requestId: string) =>
    db.database.get<{ status: string; task_revision: number; action_digest: string }>(
      "SELECT status, task_revision, action_digest FROM ha_requests WHERE id = ?", requestId,
    );
  const cardRows = () =>
    db.database.all<{ request_id: string; chat_id: number; message_id: number; closed_at: number | null }>(
      "SELECT request_id, chat_id, message_id, closed_at FROM ha_question_cards ORDER BY message_id",
    );
  const answerOnPage = async (requestId = "q-1", option = "DuckDB") => {
    const row = await requestOf(requestId);
    return bridge.answer(requestId, option, row!.task_revision, row!.action_digest, "page");
  };
  const strips = () => fake.calls.filter((call) => call.method === "editMessageReplyMarkup");
  return { controller, approvals, bridge, cards, fake, ask, answerOnPage, cardRows, requestOf, strips, taskId: started.taskId };
};

test("a sent question card is recorded with the real chat and message id, and stays open while pending", async () => {
  const r = await cardRig();
  try {
    r.bridge.through(r.cards.sendCard);
    await r.ask();
    expect(await r.cardRows()).toEqual([{ request_id: "q-1", chat_id: CHAT, message_id: 1, closed_at: null }]);
    await r.cards.dismissClosed();
    expect(r.strips()).toHaveLength(0);
  } finally {
    r.fake.stop();
  }
});

test("an answer from another channel strips the keyboard and closes the card; the claim stays", async () => {
  const r = await cardRig();
  try {
    r.bridge.through(r.cards.sendCard);
    await r.ask();
    expect(await r.answerOnPage()).toBe("answered");
    await r.cards.dismissClosed();

    expect(r.strips().map((call) => call.body)).toEqual([
      { chat_id: CHAT, message_id: 1, reply_markup: { inline_keyboard: [] } },
    ]);
    expect((await r.cardRows())[0]!.closed_at).toBe(clock.now);
    expect((await r.requestOf("q-1"))!.status).toBe("answered");
    // A closed card is not stripped twice.
    await r.cards.dismissClosed();
    expect(r.strips()).toHaveLength(1);
  } finally {
    r.fake.stop();
  }
});

test("a question answered before Telegram acknowledged the send is stripped as soon as the card is recorded", async () => {
  const r = await cardRig();
  try {
    r.bridge.through(async (card) => {
      expect(await r.answerOnPage(card.requestId)).toBe("answered");
      return r.cards.sendCard(card);
    });
    await r.ask();

    expect(r.strips()).toHaveLength(1);
    expect((await r.cardRows())[0]).toMatchObject({ request_id: "q-1", message_id: 1, closed_at: clock.now });
  } finally {
    r.fake.stop();
  }
});

test("an API error leaves the card open for the next sweep; a message Telegram no longer has closes it", async () => {
  const r = await cardRig();
  try {
    r.bridge.through(r.cards.sendCard);
    await r.ask();
    await r.answerOnPage();

    r.fake.queue("editMessageReplyMarkup", {
      status: 400, body: { ok: false, description: "Bad Request: chat not found" },
    });
    await r.cards.dismissClosed();
    expect((await r.cardRows())[0]!.closed_at).toBeNull();
    expect((await r.requestOf("q-1"))!.status).toBe("answered");

    r.fake.queue("editMessageReplyMarkup", {
      status: 400, body: { ok: false, description: "Bad Request: message is not modified" },
    });
    await r.cards.dismissClosed();
    expect((await r.cardRows())[0]!.closed_at).toBe(clock.now);
    expect(r.strips()).toHaveLength(2);
  } finally {
    r.fake.stop();
  }
});

test("a question that expired or was cancelled loses its keyboard too", async () => {
  const r = await cardRig();
  try {
    r.bridge.through(r.cards.sendCard);
    await r.ask("q-1");
    expect(await r.controller.cancel(r.taskId, "stopped")).toBe("cancel_requested");
    expect((await r.requestOf("q-1"))!.status).toBe("invalidated");
    await r.cards.dismissClosed();
    expect(r.strips()).toHaveLength(1);
    expect((await r.cardRows())[0]!.closed_at).not.toBeNull();
  } finally {
    r.fake.stop();
  }

  const e = await cardRig();
  try {
    e.bridge.through(e.cards.sendCard);
    await e.ask("q-1");
    clock.now += 3 * 60 * 60 * 1000;
    await e.approvals.expireDue(clock.now);
    expect((await e.requestOf("q-1"))!.status).toBe("expired");
    await e.cards.dismissClosed();
    expect(e.strips()).toHaveLength(1);
  } finally {
    e.fake.stop();
    clock.now = CLOCK;
  }
});

test("a tap on the card itself closes its row, so the sweep never touches the dismissed message", async () => {
  const r = await cardRig();
  try {
    r.bridge.through(r.cards.sendCard);
    await r.ask();
    const row = (await r.requestOf("q-1"))!;
    await r.cards.onCallback({
      id: "cb-1", chatId: CHAT, fromId: CHAT, messageId: 1,
      data: questionCallbackData("q-1", row.task_revision, row.action_digest, 0)!,
    });
    expect((await r.requestOf("q-1"))!.status).toBe("answered");
    expect((await r.cardRows())[0]!.closed_at).toBe(clock.now);
    await r.cards.dismissClosed();
    expect(r.strips()).toHaveLength(0);
  } finally {
    r.fake.stop();
  }
});

// evo-review-fixes: a tapped card whose delete and fallback edit both failed is not recorded closed,
// so the sweep retries it; a card Telegram says is gone is closed.
test.each([
  { editReason: "Bad Request: internal error", closed: false },
  { editReason: "Bad Request: message to edit not found", closed: true },
])("a tap on a stale card closes its row only when the card is gone (edit says: $editReason)", async ({ editReason, closed }) => {
  const messageId = closed ? 801 : 800;
  await store.database.run(
    `INSERT INTO ha_requests
      (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt, status, expires_at, created_at)
     VALUES (?, 't-1', 'question', 1, NULL, '[]', ?, 'ask', 'answered', 0, 0)`,
    `q-dismiss-${messageId}`, DIGEST,
  );
  await store.database.run(
    "INSERT INTO ha_question_cards (request_id, chat_id, message_id) VALUES (?, ?, ?)",
    `q-dismiss-${messageId}`, CHAT, messageId,
  );
  const stages: string[] = [];
  const api = {
    async call<T>(method: string): Promise<{ ok: true; result: T } | { ok: false; status: 400; reason: string }> {
      if (method === "deleteMessage") return { ok: false, status: 400, reason: "Bad Request: message can't be deleted" };
      if (method === "editMessageReplyMarkup") return { ok: false, status: 400, reason: editReason };
      return { ok: true, result: undefined as T };
    },
  };
  const cards = createTelegramQuestions({
    ...persisted,
    api,
    telegram: { send: async () => ({ ok: true, messageIds: [1] }), sendFile: async () => ({ ok: true, messageIds: [1] }) },
    questions: fakeQuestions([]).questions,
    language: () => "en",
    onStage: (stage) => void stages.push(stage),
  });
  await cards.onCallback({ id: "cb-1", chatId: CHAT, fromId: CHAT, messageId, data: `ch:q-1:3:${DIGEST.slice(0, 12)}:0` });
  const row = await store.database.get<{ closed_at: number | null }>(
    "SELECT closed_at FROM ha_question_cards WHERE chat_id = ? AND message_id = ?", CHAT, messageId,
  );
  expect(row!.closed_at !== null).toBe(closed);
  expect(stages).toEqual(closed ? [] : ["question_card_dismiss_failed"]);
});

