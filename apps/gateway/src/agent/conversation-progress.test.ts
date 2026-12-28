// The s-prog-7 acceptance path: the owner asks "progress?" on Telegram — typed text or a
// transcribed voice note — and the voice model answers from `get_task_status` through the
// conversation's own registry and the real SQLite controller. The faux model has nothing in its
// head but the tool result, so the answer can only come from the task-status data; it is phrased
// in the owner's language, and the turn creates no task row (`SELECT COUNT(*) FROM ha_tasks`).
// The description sentences are pinned in `conversation-prompts.test.ts`; this file runs the path.
// Caller: `bun test`.

import { expect, test } from "bun:test";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { openConversation } from "./conversation";
import { TELEGRAM_TAG, TELEGRAM_VOICE_TAG, telegramChannel } from "../../test/fixtures/channels";
import type { OwnerChannel } from "./conversation-prompts";
import { collect, setup as setupConversation } from "./conversation-fixture";
import { createTaskTools } from "./tools";
import { NOW, setup as setupTasks } from "../../test/m2-fixture";

/** The data fields the faux model reads out of the tool result before phrasing its answer. */
type StatusData = { title: string; stage: string; elapsedMin: string; silentMin: string };

/** The `get_task_status` result of the turn in flight, as it reached the model. */
const statusOf = (turn: Parameters<FauxResponseFactory>[0]): string => {
  for (const message of [...turn.messages].reverse()) {
    if (message.role === "toolResult" && message.toolName === "get_task_status") {
      return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    }
  }
  throw new Error("no get_task_status result reached the model");
};

const dataOf = (status: string): StatusData => {
  const line = (name: string) => {
    const found = status.split("\n").find((candidate) => candidate.startsWith(`${name}: `));
    if (found === undefined) throw new Error(`the task status carries no ${name} line`);
    return found.slice(name.length + 2);
  };
  return {
    title: line("Title"),
    stage: line("Stage"),
    elapsedMin: line("Elapsed").replace(" min", ""),
    silentMin: line("No new output").replace(" min", ""),
  };
};

/**
 * One acceptance run: one seeded running task over the real controller (row plus live record,
 * like the card's own tests), then one owner turn on the given channel. The faux model first
 * calls `get_task_status`, then phrases what it read; the phrasing is a pure function of the
 * tool result, so the reply pins that every word came from the data.
 */
const progressTurn = async (options: {
  channel: OwnerChannel;
  question: string;
  seed: { title: string; stage: string; line: string };
  answer: (data: StatusData) => string;
}) => {
  const tasks = await setupTasks();
  const result = await tasks.controller.start({
    requestKey: "session-1:call-1",
    objective: "Download the novel 罪案追凶 from chapter 1024 onwards",
    title: options.seed.title,
    constraints: [],
    acceptance: [],
  });
  if ("refused" in result) throw new Error(result.refused);
  await tasks.controller.record(result.taskId, { type: "init", sessionId: "session-1" });
  // 23 minutes in: the running Bash call began 4 minutes ago, output last moved 6 minutes ago.
  tasks.clock.now = NOW + 23 * 60_000;
  tasks.handles.set(result.taskId, {
    ...tasks.handle,
    live: {
      tools: [{ id: "tool-1", kind: "Bash", startedAt: NOW + 19 * 60_000 }],
      line: options.seed.line,
      moves: 5,
      movedAt: NOW + 17 * 60_000,
      report: options.seed.stage,
    },
  });

  const { faux, models, agent } = setupConversation();
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "homeagent-tools",
      tools: createTaskTools(tasks.controller, "session-1"),
    }),
  );
  const conversation = await openConversation({
    storage: await SqliteStorage.open(tasks.db.database),
    models,
    registry,
    agent,
  });
  try {
    let input = "";
    let status = "";
    faux.setResponses([
      (transcript) => {
        input = String(transcript.messages.at(-1)?.content);
        return fauxAssistantMessage([fauxToolCall("get_task_status", {})], { stopReason: "toolUse" });
      },
      (transcript) => {
        status = statusOf(transcript);
        return fauxAssistantMessage(options.answer(dataOf(status)));
      },
    ]);
    const reply = await collect(conversation.submit(options.question, { channel: options.channel }));
    return { input, status, reply, taskCount: await tasks.taskCount() };
  } finally {
    // The storage owns the database it was given: its close is the database's close (the same
    // order `conversation-image.test.ts` keeps — no second close of the same handle).
    await conversation.close();
  }
};

// The channel only changes the tag the turn carries; the language follows the turn's language.
// Each test pins the whole path: the tagged input, the data the tool returned, the reply phrased
// from that data alone, and the one seeded row still being the only row in ha_tasks.

test("a Chinese progress question typed on Telegram is answered in Chinese from the task-status data, and no task row appears (s-prog-7)", async () => {
  const turn = await progressTurn({
    channel: telegramChannel("text"),
    question: "任务进展怎么样？",
    seed: { title: "下载《罪案追凶》", stage: "下载章节 (12/40)", line: "chapter 12 saved" },
    answer: (data) =>
      `任务「${data.title}」已运行 ${data.elapsedMin} 分钟，正在${data.stage}，已有 ${data.silentMin} 分钟没有新输出。`,
  });
  expect(turn.input).toBe(`${TELEGRAM_TAG}\n任务进展怎么样？`);
  expect(turn.status.split("\n")[0]).toMatch(/^task [^:]+: running, revision 2\.$/);
  expect(turn.status).toContain("Title: 下载《罪案追凶》");
  expect(turn.status).toContain("Elapsed: 23 min");
  expect(turn.status).toContain("Stage: 下载章节 (12/40)");
  expect(turn.status).toContain("Tool: run, 4 min");
  expect(turn.status).toContain("Last output: chapter 12 saved");
  expect(turn.status).toContain("No new output: 6 min");
  expect(turn.reply).toBe("任务「下载《罪案追凶》」已运行 23 分钟，正在下载章节 (12/40)，已有 6 分钟没有新输出。");
  expect(turn.taskCount).toBe(1);
});

test("an English progress question typed on Telegram is answered in English from the task-status data, and no task row appears (s-prog-7)", async () => {
  const turn = await progressTurn({
    channel: telegramChannel("text"),
    question: "progress?",
    seed: { title: "Fix the login test", stage: "checking the build (12/40)", line: "12 pass, 0 fail" },
    answer: (data) =>
      `Task "${data.title}" has been running for ${data.elapsedMin} minutes and is at "${data.stage}"; no new output for ${data.silentMin} minutes.`,
  });
  expect(turn.input).toBe(`${TELEGRAM_TAG}\nprogress?`);
  expect(turn.status.split("\n")[0]).toMatch(/^task [^:]+: running, revision 2\.$/);
  expect(turn.status).toContain("Title: Fix the login test");
  expect(turn.status).toContain("Elapsed: 23 min");
  expect(turn.status).toContain("Stage: checking the build (12/40)");
  expect(turn.status).toContain("Tool: run, 4 min");
  expect(turn.status).toContain("Last output: 12 pass, 0 fail");
  expect(turn.status).toContain("No new output: 6 min");
  expect(turn.reply).toBe(
    'Task "Fix the login test" has been running for 23 minutes and is at "checking the build (12/40)"; no new output for 6 minutes.',
  );
  expect(turn.taskCount).toBe(1);
});

test("a Chinese progress question in a transcribed Telegram voice note is answered in Chinese from the task-status data, and no task row appears (s-prog-7)", async () => {
  const turn = await progressTurn({
    channel: telegramChannel("voice"),
    question: "现在进行到哪一步了？",
    seed: { title: "下载《罪案追凶》", stage: "下载章节 (12/40)", line: "chapter 12 saved" },
    answer: (data) =>
      `任务「${data.title}」已运行 ${data.elapsedMin} 分钟，正在${data.stage}，已有 ${data.silentMin} 分钟没有新输出。`,
  });
  expect(turn.input).toBe(`${TELEGRAM_VOICE_TAG}\n现在进行到哪一步了？`);
  expect(turn.status).toContain("Title: 下载《罪案追凶》");
  expect(turn.status).toContain("Elapsed: 23 min");
  expect(turn.status).toContain("Stage: 下载章节 (12/40)");
  expect(turn.status).toContain("No new output: 6 min");
  expect(turn.reply).toBe("任务「下载《罪案追凶》」已运行 23 分钟，正在下载章节 (12/40)，已有 6 分钟没有新输出。");
  expect(turn.taskCount).toBe(1);
});

test("an English progress question in a transcribed Telegram voice note is answered in English from the task-status data, and no task row appears (s-prog-7)", async () => {
  const turn = await progressTurn({
    channel: telegramChannel("voice"),
    question: "how is it going?",
    seed: { title: "Fix the login test", stage: "checking the build (12/40)", line: "12 pass, 0 fail" },
    answer: (data) =>
      `Task "${data.title}" has been running for ${data.elapsedMin} minutes and is at "${data.stage}"; no new output for ${data.silentMin} minutes.`,
  });
  expect(turn.input).toBe(`${TELEGRAM_VOICE_TAG}\nhow is it going?`);
  expect(turn.status).toContain("Title: Fix the login test");
  expect(turn.status).toContain("Elapsed: 23 min");
  expect(turn.status).toContain("Stage: checking the build (12/40)");
  expect(turn.status).toContain("No new output: 6 min");
  expect(turn.reply).toBe(
    'Task "Fix the login test" has been running for 23 minutes and is at "checking the build (12/40)"; no new output for 6 minutes.',
  );
  expect(turn.taskCount).toBe(1);
});
