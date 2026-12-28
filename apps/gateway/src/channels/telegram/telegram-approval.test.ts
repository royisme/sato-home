// The approval buttons (`channels/telegram/telegram-approval.ts`, s-tg-3): the `callback_data` form and its
// 64-byte budget, the keyboard, and one tap of each kind against a fake controller and a fake api —
// what is answered, what the message is edited to, and that every tap ends in exactly one
// `answerCallbackQuery`. Caller: `bun test`.

import { expect, test } from "bun:test";
import type { AnswerAudit, PendingRequest, TaskController } from "../../agent/tools";
import { FIXED_LINES } from "../../voice/fixed-lines";
import type { Lang } from "../../voice/host-lines";
import type { ApiResult } from "./telegram-api";
import type { TgCallback } from "./telegram-poll";
import {
  approvalKeyboard,
  approvalTelegramText,
  callbackData,
  createTelegramApproval,
  parseCallback,
} from "./telegram-approval";

/** sha256 hex length, built here so no magic string drifts from the real form. */
const DIGEST = "0123456789abcdef".repeat(4);

const request = (over: Partial<PendingRequest> = {}): PendingRequest => ({
  requestId: "req-1",
  taskId: "t-1",
  prompt: "Task t-1 needs your approval for Bash with {\"command\":\"bun test\"}. Allow or deny?",
  summary: "Bash",
  revision: 3,
  digest: DIGEST,
  risk: "normal",
  ...over,
});

type AnswerCall = {
  requestId: string;
  decision: "allow" | "deny";
  revision: number;
  digest: string;
  audit: AnswerAudit;
};

/** The controller as the buttons see it: the rows it still lists, and every `answer` it was asked. */
const fakeController = (initial: PendingRequest[], hang?: () => Promise<void>) => {
  const pending = [...initial];
  const answers: AnswerCall[] = [];
  let refuseNext = false;
  const controller: Pick<TaskController, "requests" | "answer"> = {
    async requests() {
      return [...pending];
    },
    async answer(
      requestId: string,
      decision: "allow" | "deny",
      expectedRevision: number,
      expectedDigest: string,
      audit: AnswerAudit,
    ) {
      answers.push({ requestId, decision, revision: expectedRevision, digest: expectedDigest, audit });
      await hang?.();
      if (refuseNext) {
        refuseNext = false;
        return { rejected: "stale" };
      }
      const found = pending.find((row) => row.requestId === requestId);
      if (found === undefined || found.revision !== expectedRevision || found.digest !== expectedDigest) {
        return { rejected: "stale" };
      }
      pending.splice(pending.indexOf(found), 1);
      return decision === "allow" ? "approved" : "denied";
    },
  };
  return { pending, answers, controller, refuse: () => void (refuseNext = true) };
};

/** The Bot API as the buttons use it: every call recorded, every answer ok; a delete Telegram
 * refuses (`refuseDelete`) is how the fallback edit gets exercised. */
const fakeApi = () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let refuseDelete = false;
  const api = {
    async call<T>(method: string, params: object): Promise<ApiResult<T>> {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === "deleteMessage" && refuseDelete) {
        return { ok: false, status: 400, reason: "HTTP 400: Bad Request: message to delete not found" };
      }
      return { ok: true, result: undefined as T };
    },
  };
  return { calls, api, refuseDelete: () => void (refuseDelete = true) };
};

/** One rig per test: the controller's rows, the recorded api calls, and the answered request ids. */
const rig = (pending: PendingRequest[], now: () => number = () => 0, language: Lang = "en") => {
  const controller = fakeController(pending);
  const { calls, api, refuseDelete } = fakeApi();
  const answered: string[] = [];
  const approval = createTelegramApproval({
    api,
    controller: controller.controller,
    onAnswered: (requestId) => void answered.push(requestId),
    language: () => language,
    now,
  });
  return { ...controller, calls, answered, approval, refuseDelete };
};

/** `callback_data` as a tap would carry it; `over` varies the stale-tap tests' fields. */
const dataOf = (
  request: PendingRequest,
  choice: "a" | "d" | "c",
  over: { revision?: number; prefix?: string } = {},
): string =>
  `ap:${request.requestId}:${over.revision ?? request.revision}:${over.prefix ?? (request.digest ?? "").slice(0, 12)}:${choice}`;

const tap = (
  approval: { onCallback(cb: TgCallback): Promise<void> },
  data: string,
  id = "cb-1",
): Promise<void> =>
  approval.onCallback({ id, chatId: 42, fromId: 42, messageId: 100, data });

const EXPIRED = "Expired or already answered";

test("callback_data for a cap- request fits in 64 bytes and parses back", () => {
  const id = `cap-${crypto.randomUUID()}`;
  const data = callbackData(id, 3, DIGEST, "a");
  expect(data).toBe(`ap:${id}:3:${DIGEST.slice(0, 12)}:a`);
  expect(new TextEncoder().encode(data!).length).toBeLessThanOrEqual(64);
  expect(parseCallback(data!)).toEqual({
    requestId: id,
    revision: 3,
    prefix: DIGEST.slice(0, 12),
    choice: "a",
  });
});

test("a long id falls back to the 8-character prefix; an id that still overflows gets no buttons", () => {
  // The budget is arithmetic: "ap:" + id + ":" + revision + ":" + prefix + ":" + choice, so 47
  // characters (revision 3, choice a) leave room for 8 hex but not 12.
  const long = "e".repeat(47);
  const fallback = callbackData(long, 3, DIGEST, "a");
  expect(fallback).toBe(`ap:${long}:3:${DIGEST.slice(0, 8)}:a`);
  expect(new TextEncoder().encode(fallback!).length).toBeLessThanOrEqual(64);

  // 60 characters leave room for no prefix at all: no buttons, so the message stays plain text.
  expect(callbackData("e".repeat(60), 3, DIGEST, "a")).toBeUndefined();
  expect(approvalKeyboard(request({ requestId: "e".repeat(60) }), "en")).toBeUndefined();
});

test("parseCallback splits from the right, so an id with a colon still parses", () => {
  expect(parseCallback(`ap:event:with:colons:3:${DIGEST.slice(0, 12)}:d`)).toEqual({
    requestId: "event:with:colons",
    revision: 3,
    prefix: DIGEST.slice(0, 12),
    choice: "d",
  });
  expect(parseCallback("hello")).toBeUndefined();
  expect(parseCallback(`ap:x:3:zzzzzzzzzzzz:a`)).toBeUndefined();
  expect(parseCallback(`ap:x:three:0123456789ab:a`)).toBeUndefined();
});

test("the keyboard is one row of Allow and Deny, bound to the request's revision and digest", () => {
  const row = request();
  expect(approvalKeyboard(row, "en")).toEqual({
    inline_keyboard: [
      [
        { text: "Allow", callback_data: callbackData("req-1", 3, DIGEST, "a") },
        { text: "Deny", callback_data: callbackData("req-1", 3, DIGEST, "d") },
      ],
    ],
  });
  expect(approvalKeyboard(row, "zh")).toEqual({
    inline_keyboard: [
      [
        { text: "允许", callback_data: callbackData("req-1", 3, DIGEST, "a") },
        { text: "拒绝", callback_data: callbackData("req-1", 3, DIGEST, "d") },
      ],
    ],
  });
});

test("allow on a normal request answers once with the stored digest and via telegram", async () => {
  const row = request();
  const h = rig([row]);
  await tap(h.approval, dataOf(row, "a"));

  expect(h.answers).toEqual([
    { requestId: "req-1", decision: "allow", revision: 3, digest: DIGEST, audit: { via: "telegram" } },
  ]);
  expect(h.pending).toEqual([]);
  // A decided card leaves the chat (s-card-1): the toast first, then the delete; the edit is the
  // fallback only, so it is not called while the delete succeeds.
  expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage"]);
  expect(h.calls.find((call) => call.method === "deleteMessage")?.params).toEqual({ chat_id: 42, message_id: 100 });
  expect(h.answered).toEqual(["req-1"]);
  expect(h.calls.filter((call) => call.method === "answerCallbackQuery")).toEqual([
    {
      method: "answerCallbackQuery",
      params: { callback_query_id: "cb-1", text: FIXED_LINES.en.approvalResult("allow") },
    },
  ]);
});

test("a delete Telegram refuses falls back to the old edit, so no dead button stays", async () => {
  const row = request();
  const h = rig([row]);
  h.refuseDelete();
  await tap(h.approval, dataOf(row, "a"));

  expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage", "editMessageText"]);
  const edit = h.calls.find((call) => call.method === "editMessageText");
  expect(edit?.params.text).toBe(`${approvalTelegramText(row, "en")}\n${FIXED_LINES.en.approvalResult("allow")}`);
  expect(edit?.params.reply_markup).toBeUndefined();
});

test("a stall ask tap that keeps waiting decides the card: deleted, or the edit when Telegram refuses the delete", async () => {
  // The stall ask (s-prog-2) is a time_cap row through the same buttons: Allow keeps waiting.
  const row = request({ kind: "time_cap", prompt: FIXED_LINES.en.stallAsk("t-1", 10) });
  const ok = rig([row]);
  await tap(ok.approval, dataOf(row, "a"));

  expect(ok.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage"]);
  expect(ok.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params.text).toBe(
    FIXED_LINES.en.approvalResult("allow"),
  );

  const refused = rig([row]);
  refused.refuseDelete();
  await tap(refused.approval, dataOf(row, "a"));

  expect(refused.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage", "editMessageText"]);
  const edit = refused.calls.find((call) => call.method === "editMessageText");
  expect(edit?.params.text).toBe(`${approvalTelegramText(row, "en")}\n${FIXED_LINES.en.approvalResult("allow")}`);
  expect(edit?.params.reply_markup).toBeUndefined();
});

test("a time-cap ask tap that stops the task decides the card: deleted, or the edit when Telegram refuses the delete", async () => {
  // The hour is up: the same row with the hour's prompt, and Deny is the stop.
  const row = request({
    kind: "time_cap",
    prompt: "Task t-1 has run for an hour. Continue for one more hour, or stop it?",
  });
  const ok = rig([row]);
  await tap(ok.approval, dataOf(row, "d"));

  expect(ok.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage"]);
  expect(ok.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params.text).toBe(
    FIXED_LINES.en.approvalResult("deny"),
  );

  const refused = rig([row]);
  refused.refuseDelete();
  await tap(refused.approval, dataOf(row, "d"));

  expect(refused.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage", "editMessageText"]);
  const edit = refused.calls.find((call) => call.method === "editMessageText");
  expect(edit?.params.text).toBe(`${approvalTelegramText(row, "en")}\n${FIXED_LINES.en.approvalResult("deny")}`);
  expect(edit?.params.reply_markup).toBeUndefined();
});

test("deny answers deny and dismisses the tapped message", async () => {
  const row = request();
  const h = rig([row]);
  await tap(h.approval, dataOf(row, "d"));

  expect(h.answers).toEqual([
    { requestId: "req-1", decision: "deny", revision: 3, digest: DIGEST, audit: { via: "telegram" } },
  ]);
  expect(h.calls.find((call) => call.method === "deleteMessage")?.params).toEqual({ chat_id: 42, message_id: 100 });
  expect(h.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params.text).toBe(
    FIXED_LINES.en.approvalResult("deny"),
  );
});

test("a stale tap answers nothing but still removes the dead card: toast, delete, fallback", async () => {
  const row = request();
  // Answered by voice first: the controller no longer lists it.
  const gone = rig([]);
  await tap(gone.approval, dataOf(row, "a"));
  // A tap on the revision before the request's.
  const older = rig([row]);
  await tap(older.approval, dataOf(row, "a", { revision: 2 }));
  // A tap whose prefix names a different action than the row's digest.
  const changed = rig([request({ digest: "f".repeat(64) })]);
  await tap(changed.approval, dataOf(row, "a"));

  for (const h of [gone, older, changed]) {
    expect(h.answers).toEqual([]);
    expect(h.answered).toEqual([]);
    // The refusal answers the toast and then dismisses the dead card (s-card-3): no answer is
    // recorded, but the card leaves the chat.
    expect(h.calls).toEqual([
      { method: "answerCallbackQuery", params: { callback_query_id: "cb-1", text: EXPIRED } },
      { method: "deleteMessage", params: { chat_id: 42, message_id: 100 } },
    ]);
  }

  // A delete Telegram refuses falls back to stripping the buttons: the row is gone, so there is
  // no text to rebuild.
  const refused = rig([]);
  refused.refuseDelete();
  await tap(refused.approval, dataOf(row, "a"));
  expect(refused.calls.map((call) => call.method)).toEqual([
    "answerCallbackQuery",
    "deleteMessage",
    "editMessageReplyMarkup",
  ]);
  expect(refused.calls.at(-1)?.params).toEqual({ chat_id: 42, message_id: 100, reply_markup: { inline_keyboard: [] } });
});

test("an unparsable callback_data is answered expired, and nothing else is called", async () => {
  const h = rig([request()]);
  await tap(h.approval, "hello");
  expect(h.answers).toEqual([]);
  expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery"]);
});

test("a high-risk allow arms a 20 s confirm; the confirm button answers allow inside it", async () => {
  let at = 1000;
  const row = request({ risk: "high" });
  const h = rig([row], () => at);
  await tap(h.approval, dataOf(row, "a"));

  // No answer yet: the keyboard became the confirm row, and the tap was told to confirm.
  expect(h.answers).toEqual([]);
  const edit = h.calls.find((call) => call.method === "editMessageText");
  expect(edit?.params.text).toBe(approvalTelegramText(row, "en"));
  const buttons = (edit?.params.reply_markup as { inline_keyboard: { text: string }[][] }).inline_keyboard[0]!;
  expect(buttons.map((button) => button.text)).toEqual(["Confirm allow", "Deny"]);
  expect(h.calls.filter((call) => call.method === "answerCallbackQuery")).toEqual([
    {
      method: "answerCallbackQuery",
      params: { callback_query_id: "cb-1", text: "Confirm within 20 s" },
    },
  ]);

  at = 1000 + 19_999;
  await tap(h.approval, dataOf(row, "c"), "cb-2");
  expect(h.answers.map((answer) => answer.decision)).toEqual(["allow"]);
  expect(h.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params.text).toBe(
    FIXED_LINES.en.approvalResult("allow"),
  );
  expect(h.answered).toEqual(["req-1"]);
});

test("a confirm past its 20 s answers nothing, and a confirm with no first tap answers nothing", async () => {
  let at = 1000;
  const row = request({ risk: "high" });
  const late = rig([row], () => at);
  await tap(late.approval, dataOf(row, "a"));
  at = 1000 + 20_000;
  await tap(late.approval, dataOf(row, "c"), "cb-2");
  expect(late.answers).toEqual([]);
  // The expired confirm still tells its toast, and the dead card leaves the chat (s-card-3).
  expect(late.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params).toEqual({
    callback_query_id: "cb-2",
    text: EXPIRED,
  });
  expect(late.calls.at(-1)).toEqual({ method: "deleteMessage", params: { chat_id: 42, message_id: 100 } });

  // The same expired confirm, with a delete Telegram refuses: the fallback strips the buttons.
  const refused = rig([row], () => at);
  refused.refuseDelete();
  await tap(refused.approval, dataOf(row, "a"));
  at = 1000 + 40_000;
  await tap(refused.approval, dataOf(row, "c"), "cb-2");
  expect(refused.calls.at(-1)).toEqual({
    method: "editMessageReplyMarkup",
    params: { chat_id: 42, message_id: 100, reply_markup: { inline_keyboard: [] } },
  });

  const never = rig([request({ risk: "high" })], () => at);
  await tap(never.approval, dataOf(row, "c"));
  expect(never.answers).toEqual([]);
  expect(never.calls).toEqual([
    { method: "answerCallbackQuery", params: { callback_query_id: "cb-1", text: EXPIRED } },
    { method: "deleteMessage", params: { chat_id: 42, message_id: 100 } },
  ]);
});

test("two taps at once: the first is answered, the second is told it is already handled", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const row = request();
  const controller = fakeController([row], () => gate);
  const { calls, api } = fakeApi();
  const approval = createTelegramApproval({
    api,
    controller: controller.controller,
    onAnswered: () => {},
    language: () => "en",
    now: () => 0,
  });

  const first = tap(approval, dataOf(row, "a"), "cb-1");
  // The first tap is inside the controller's answer; the second lands while it is there.
  for (let round = 0; round < 50 && controller.answers.length === 0; round += 1) {
    await Promise.resolve();
  }
  await tap(approval, dataOf(row, "a"), "cb-2");
  release();
  await first;

  expect(controller.answers).toHaveLength(1);
  const texts = calls
    .filter((call) => call.method === "answerCallbackQuery")
    .map((call) => call.params.callback_query_id);
  expect(texts.sort()).toEqual(["cb-1", "cb-2"]);
});

test("a controller that refuses the answer is told expired, and the dead card still leaves the chat", async () => {
  const row = request();
  const h = rig([row]);
  h.refuse();
  await tap(h.approval, dataOf(row, "a"));

  // The answer was attempted (the row is the truth on the controller's side) and refused: another
  // channel decided it, so this tap decides nothing — but the card is dead either way, so it
  // leaves the chat (s-card-3).
  expect(h.answers).toHaveLength(1);
  expect(h.answered).toEqual([]);
  expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage"]);
  expect(h.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params.text).toBe(EXPIRED);
});

test("a refused answer falls back to stripping the buttons when the delete fails, in its language", async () => {
  const row = request();
  const h = rig([row], () => 0, "zh");
  h.refuse();
  h.refuseDelete();
  await tap(h.approval, dataOf(row, "a"));

  expect(h.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage", "editMessageReplyMarkup"]);
  expect(h.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params.text).toBe("已过期或已处理");
  expect(h.calls.at(-1)?.params).toEqual({ chat_id: 42, message_id: 100, reply_markup: { inline_keyboard: [] } });
});

test("the dismiss follows the owner's language: a Chinese tap is answered 已拒绝", async () => {
  const row = request();
  const h = rig([row], () => 0, "zh");
  await tap(h.approval, dataOf(row, "d"));

  expect(h.calls.find((call) => call.method === "deleteMessage")?.params).toEqual({ chat_id: 42, message_id: 100 });
  expect(h.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params.text).toBe(
    FIXED_LINES.zh.approvalResult("deny"),
  );
});
