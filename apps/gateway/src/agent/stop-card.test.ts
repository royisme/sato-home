// s-prog-3: the stop card is built from facts (the row, the events, the disk), in the owner's
// language, and "continue" resumes the stored session with the host sentence in its first prompt.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuotaJob } from "../ops/host-jobs";
import { createStopButtons, stopKeyboard } from "../../test/fixtures/channels";
import { resumeParkedTask } from "./recover";
import { resumeRecap } from "./resume-recap";
import { running, setup, until } from "./run-task-fixture";
import { readDisk } from "./stop-card";
import { STALL_MS } from "./stall";

const SECOND = 1000;
type Extra = { stop_note: string | null; resume_at: number | null };
const extra = (s: Awaited<ReturnType<typeof setup>>, taskId: string) =>
  s.db.database.get<Extra>("SELECT stop_note, resume_at FROM ha_tasks WHERE id = ?", taskId) as Promise<Extra>;

/** The Bot API as the stop buttons use it: every call recorded, every answer ok; a delete Telegram
 * refuses (`refuseDelete`) is how the fallback edit gets exercised. */
const recordingApi = (refuseDelete = false) => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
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
  return { calls, api };
};

/** A task parked on the stop card's own row: needs_attention with a session and a stop sentence. */
const parked = async (s: Awaited<ReturnType<typeof setup>>) => {
  const taskId = await s.startedTask();
  await s.db.database.run(
    "UPDATE ha_tasks SET state = 'needs_attention', session_id = 'session-1', stop_note = 'N.' WHERE id = ?",
    taskId,
  );
  return taskId;
};

test("readDisk counts the files newer than the start, with their size and the newest name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stop-card-"));
  mkdirSync(join(dir, "books"));
  writeFileSync(join(dir, "old.txt"), "old");
  utimesSync(join(dir, "old.txt"), 1, 1);
  writeFileSync(join(dir, "books", "a.epub"), "x".repeat(100));
  writeFileSync(join(dir, "b.epub"), "y".repeat(50));
  utimesSync(join(dir, "books", "a.epub"), 2000, 2000);
  utimesSync(join(dir, "b.epub"), 3000, 3000);
  expect(await readDisk(dir, 1_000_000, { isRepository: () => false })).toEqual({ kind: "files", count: 2, bytes: 150, newest: "b.epub" });
});

test("readDisk reads git status --porcelain in a repository", async () => {
  const run = async (argv: string[]) => ({ exitCode: 0, output: argv.join(" ") === "git status --porcelain" ? " M a.ts\n?? b.ts\n" : "" });
  expect(await readDisk("/x", 0, { isRepository: () => true, run })).toEqual({ kind: "git", changed: 2, first: [" M a.ts", "?? b.ts"] });
});

test("a stalled download is stopped: the card has the facts and the stopped command, continue resumes with them", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  // The executor "downloaded" two files before the long call (isRepository is false in the fixture).
  const dir = mkdtempSync(join(tmpdir(), "stop-dl-"));
  writeFileSync(join(dir, "one.txt"), "1".repeat(10));
  writeFileSync(join(dir, "two.txt"), "2".repeat(20));
  await s.db.database.run("UPDATE ha_tasks SET worktree_path = ?, title = 'Download the novel' WHERE id = ?", dir, taskId);
  s.stream.push({ type: "tool_use", id: "t1", tool: "bash", input: { command: "sleep 1000", timeout: 1100 } } as never);
  s.stream.live.tools = [{ id: "t1", kind: "bash", startedAt: s.clock.now, timeoutS: 1100 }];
  s.stream.live.moves += 1;
  await s.asleep();
  await s.advance(SECOND);
  await s.asleep();
  await s.advance(1160 * SECOND);
  await until(async () => (await s.capRow(taskId)) !== undefined);
  const cap = (await s.capRow(taskId))!;
  const task = await s.taskRow(taskId);
  await s.controller.answer(cap.id, "deny", task.revision, cap.action_digest, { via: "page" });
  await s.asleep();
  await s.advance(SECOND * 3);
  await drive;

  const parked = await s.taskRow(taskId);
  expect(parked).toMatchObject({ state: "needs_attention", session_id: "session-1" });
  const notice = (await s.db.database.all<{ payload: string }>("SELECT payload FROM ha_notifications WHERE task = ? AND kind = 'failed'", taskId))[0]!;
  const text = (JSON.parse(notice.payload) as { text: string }).text;
  expect(text).toContain('Task "Download the novel" was stopped');
  expect(text).toContain("Ran 19 min.");
  expect(text).toContain("2 new files in the task directory, 30 B in total");
  expect((await extra(s, taskId)).stop_note).toContain("bash (timeout 1100 s)");
  expect((await extra(s, taskId)).stop_note).toContain("look at what is in the task directory first");

  // The card has both buttons, bound to this revision (give-up is the stop card's own tag, not
  // the /tasks list's cancel, so the card can leave the chat without touching the list).
  const keyboard = stopKeyboard(taskId, parked.revision, "en") as { inline_keyboard: { callback_data: string }[][] };
  expect(keyboard.inline_keyboard[0]!.map((button) => button.callback_data)).toEqual([
    `st:${taskId}:${parked.revision}`,
    `st:g:${taskId}:${parked.revision}`,
  ]);

  // Continue: the tap marks the task for the resume job, which starts the stored session with the sentence.
  const { calls, api } = recordingApi();
  const buttons = createStopButtons({ api: api as never, controller: s.controller, database: s.db.database, now: () => s.clock.now, language: () => "en" });
  await buttons.onCallback({ id: "cb", chatId: 1, fromId: 1, messageId: 1, data: `st:${taskId}:${parked.revision}` });
  // The decided card leaves the chat (s-card-1): the toast first, then the delete.
  expect(calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage"]);
  expect(calls[1]!.params).toEqual({ chat_id: 1, message_id: 1 });
  expect((await extra(s, taskId)).resume_at).toBe(s.clock.now);
  await createQuotaJob(s.deps).run(s.clock.now);
  await until(() => s.started.length === 2);
  expect(s.started[1]!.resumeSessionId).toBe("session-1");
  expect(s.started[1]!.objective).toContain("The command that was stopped: bash (timeout 1100 s)");
  expect((await extra(s, taskId)).stop_note).toBeNull();
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
});

test("readDisk reports a failed git (exit 128) as unavailable, never as changes", async () => {
  const run = async () => ({ exitCode: 128, output: "fatal: not a git repository\n" });
  expect(await readDisk("/x", 0, { isRepository: () => true, run })).toEqual({ kind: "unavailable" });
  const throws = async (): Promise<never> => { throw new Error("spawn git ENOENT"); };
  expect(await readDisk("/x", 0, { isRepository: () => true, run: throws })).toEqual({ kind: "unavailable" });
});

test("a task cancelled between the job selecting it and claiming it is not resumed", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  await s.db.database.run(
    "UPDATE ha_tasks SET state = 'needs_attention', session_id = 'session-1', resume_at = ?, stop_note = 'N.' WHERE id = ?",
    s.clock.now,
    taskId,
  );
  const selected = (await s.db.database.get<never>("SELECT * FROM ha_tasks WHERE id = ?", taskId))!;
  expect(await s.controller.cancel(taskId, "owner gave up")).toBe("cancelled");
  await resumeParkedTask(s.deps, selected, s.clock.now);
  expect(s.started).toEqual([]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "cancelled" });
});

test("a tap on a card whose task moved on is answered as expired, changes nothing and removes the dead card", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const { calls, api } = recordingApi();
  const buttons = createStopButtons({ api: api as never, controller: s.controller, database: s.db.database, now: () => s.clock.now, language: () => "en" });
  await buttons.onCallback({ id: "cb", chatId: 1, fromId: 1, messageId: 1, data: `st:${taskId}:1` });
  // The refusal answers the toast and then dismisses the dead card (s-card-3); nothing else moves.
  expect(calls).toEqual([
    { method: "answerCallbackQuery", params: { callback_query_id: "cb", text: "Expired" } },
    { method: "deleteMessage", params: { chat_id: 1, message_id: 1 } },
  ]);
  expect((await extra(s, taskId)).resume_at).toBeNull();

  // A delete Telegram refuses falls back to stripping the buttons.
  const refused = recordingApi(true);
  const refusing = createStopButtons({ api: refused.api as never, controller: s.controller, database: s.db.database, now: () => s.clock.now, language: () => "en" });
  await refusing.onCallback({ id: "cb", chatId: 1, fromId: 1, messageId: 1, data: `st:${taskId}:1` });
  expect(refused.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage", "editMessageReplyMarkup"]);
  expect(refused.calls.at(-1)!.params).toEqual({ chat_id: 1, message_id: 1, reply_markup: { inline_keyboard: [] } });
});

test("a give-up the controller refuses is told expired and the dead card still leaves the chat", async () => {
  const s = await setup();
  const taskId = await parked(s);
  const { calls, api } = recordingApi();
  // The task moved on between the row check and the cancel: the tap decides nothing, and the
  // card goes anyway (s-card-3).
  const buttons = createStopButtons({
    api: api as never,
    controller: { cancel: async () => ({ refused: "stale" }) },
    database: s.db.database,
    now: () => s.clock.now,
    language: () => "en",
  });
  await buttons.onCallback({ id: "cb", chatId: 1, fromId: 1, messageId: 7, data: `st:g:${taskId}:1` });

  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
  expect(calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage"]);
  expect(calls[0]!.params).toEqual({ callback_query_id: "cb", text: "Expired" });
  expect(calls[1]!.params).toEqual({ chat_id: 1, message_id: 7 });
});

test("give up cancels the parked task, toasts and dismisses the card (s-card-1)", async () => {
  const s = await setup();
  const taskId = await parked(s);
  const { calls, api } = recordingApi();
  const buttons = createStopButtons({ api: api as never, controller: s.controller, database: s.db.database, now: () => s.clock.now, language: () => "en" });
  await buttons.onCallback({ id: "cb", chatId: 1, fromId: 1, messageId: 7, data: `st:g:${taskId}:1` });

  expect(await s.taskRow(taskId)).toMatchObject({ state: "cancelled" });
  expect(calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage"]);
  expect(calls[0]!.params).toEqual({ callback_query_id: "cb", text: "Given up" });
  expect(calls[1]!.params).toEqual({ chat_id: 1, message_id: 7 });
});

test("a delete Telegram refuses falls back to the old edit, so no dead button stays", async () => {
  const s = await setup();
  const taskId = await parked(s);
  const { calls, api } = recordingApi(true);
  const buttons = createStopButtons({ api: api as never, controller: s.controller, database: s.db.database, now: () => s.clock.now, language: () => "en" });
  await buttons.onCallback({ id: "cb", chatId: 1, fromId: 1, messageId: 7, data: `st:${taskId}:1` });

  expect((await extra(s, taskId)).resume_at).toBe(s.clock.now);
  expect(calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "deleteMessage", "editMessageReplyMarkup"]);
  expect(calls.at(-1)!.params).toEqual({ chat_id: 1, message_id: 7, reply_markup: { inline_keyboard: [] } });
});

test("the resume recap carries the host sentence last", () => {
  expect(resumeRecap({ objective: "o", note: "N." }, []).split("\n").at(-1)).toBe("N.");
});

test("the card is in the owner's language", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.deps.language = () => "zh";
  await s.asleep();
  await s.advance(STALL_MS);
  await until(async () => (await s.capRow(taskId)) !== undefined);
  const cap = (await s.capRow(taskId))!;
  await s.controller.answer(cap.id, "deny", (await s.taskRow(taskId)).revision, cap.action_digest, { via: "page" });
  await s.asleep();
  await s.advance(SECOND * 3);
  await drive;
  const notice = (await s.db.database.all<{ payload: string }>("SELECT payload FROM ha_notifications WHERE task = ? AND kind = 'failed'", taskId))[0]!;
  expect(notice.payload).toContain("已停下");
  expect(notice.payload).toContain("已运行 15 分钟");
});
