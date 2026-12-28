// The owner's commands (`channels/telegram/telegram-commands.ts`, s-tg-5): the parse, the two pure texts with
// fixed inputs, and the run — the counts, the 60-character cut, the approvals resent with their
// own keyboards, the stop answer and the help fallback — over fakes for the send client, the
// controller and the history read. No command answers a request, calls the conversation or
// counts any spend; there is no /approve, /deny or /allow. Caller: `bun test`.

import { expect, test } from "bun:test";
import type { History, HistoryTask } from "../../agent/history";
import type { PendingRequest } from "../../agent/tools";
import {
  createTelegramCommands,
  hhmm,
  helpText,
  parseCommand,
  statusText,
  tasksText,
} from "./telegram-commands";
import { COMMAND_MENU } from "./telegram-commands";
import { cardText } from "./telegram-cards";
import { COMMAND_LINES } from "./telegram-lines";
import { parseCallback } from "./telegram-approval";
import type { Telegram } from "./telegram";
import { tasksAnswer } from "./telegram-task-buttons";
import type { Lang } from "../../voice/host-lines";
import type { CanaryState } from "../../ops/canary-state";
import type { VerifyStateLine } from "../../verify/run";

const ZONE = "America/Toronto";
/** One fixed clock for every answer: 13:00 in Toronto, 30 minutes after the default task. */
const NOW = Date.parse("2026-11-05T18:00:00Z"); // 13:00 in Toronto (EST, -5)

/** A history task with every field filled; a test overrides what it reads. */
const task = (over: Partial<HistoryTask> = {}): HistoryTask => ({
  id: "t-1",
  title: "Fix the login test",
  agent: "pi",
  status: "running",
  startedAt: Date.parse("2026-11-05T17:30:00Z"), // 12:30 in Toronto (EST, -5)
  durationMs: null,
  costUsd: null,
  summary: null,
  verdicts: [],
  ...over,
});

/** The history read the commands ask for: one fixed day. */
const historyOf = (tasks: HistoryTask[]): History => ({
  day: "2026-11-05",
  timeZone: ZONE,
  approvals: [],
  tasks,
});

const fakeTelegram = () => {
  const sends: { text: string; options?: { replyMarkup?: object; replyTo?: number; source?: string } }[] = [];
  const telegram: Telegram = {
    send: async (text, options) => {
      sends.push(options === undefined ? { text } : { text, options });
      return { ok: true, messageIds: [1] };
    },
    sendFile: async () => ({ ok: false, reason: "unused" }),
  };
  return { sends, telegram };
};

const pending = (over: Partial<PendingRequest> = {}): PendingRequest => ({
  requestId: "cap-1",
  taskId: "t-1",
  prompt: "Allow Bash?",
  summary: "Bash",
  revision: 3,
  digest: "0123456789abcdef",
  risk: "normal",
  ...over,
});

const commandsOver = (
  options: {
    requests?: PendingRequest[];
    stopReply?: () => Promise<boolean>;
    tasks?: HistoryTask[];
    pageVisible?: boolean;
    quietUntil?: number;
    canary?: () => CanaryState | undefined;
    verify?: () => VerifyStateLine[];
  } = {},
) => {
  const telegram = fakeTelegram();
  const asked: string[] = [];
  const commands = createTelegramCommands({ nameOf: () => undefined,
    telegram: telegram.telegram,
    controller: {
      requests: async () => {
        asked.push("requests");
        return options.requests ?? [];
      },
    },
    history: async () => historyOf(options.tasks ?? []),
    canary: options.canary,
    verify: options.verify,
    pageVisible: () => options.pageVisible ?? true,
    quietUntil: () => options.quietUntil,
    stopReply: options.stopReply ?? (async () => false),
    now: () => NOW,
    timeZone: ZONE,
    language: () => "en",
    extra: { tasks: async () => tasksAnswer(options.tasks ?? [], new Map(), NOW, ZONE, "en") },
  });
  return { commands, sends: telegram.sends, asked };
};

test("parseCommand answers the first word lowercased, without a @botname suffix", () => {
  expect(parseCommand("/status")).toBe("status");
  expect(parseCommand("/Status@jarvis_bot now")).toBe("status");
  expect(parseCommand("/help extra words")).toBe("help");
  expect(parseCommand("/STOP")).toBe("stop");
});

test("parseCommand gives undefined for a plain text, an empty text and 可以", () => {
  expect(parseCommand("status")).toBeUndefined();
  expect(parseCommand("可以")).toBeUndefined();
  expect(parseCommand("")).toBeUndefined();
  expect(parseCommand(" /status")).toBeUndefined();
});

test("statusText counts the tasks and shows each living task as its card", () => {
  const long = "x".repeat(80);
  const text = statusText({
    nowMs: NOW,
    tasks: [
      task({ id: "t-1", status: "running" }),
      task({ id: "t-2", status: "running" }),
      task({ id: "t-3", status: "waiting_user", title: long }),
      task({ id: "t-4", status: "completed", title: "done" }),
    ],
    pending: 2,
    pageVisible: false,
    quietUntil: "08:00",
  }, "en");
  const lines = text.split("\n");
  expect(lines[0]).toBe("Status");
  expect(lines[1]).toBe("Tasks: 2 running, 1 waiting");
  // Every living task is its card text (s-prog-4): the card's first line, then its title cut at 80.
  expect(lines[2]).toBe("▶ running · 30 min");
  expect(lines[3]).toBe("Fix the login test");
  expect(lines[4]).toBe("▶ running · 30 min");
  expect(lines[5]).toBe("Fix the login test");
  expect(lines[6]).toBe("⏸ waiting for approval · 30 min");
  expect(lines[7]).toBe(long);
  expect(lines).toHaveLength(11);
  expect(text).toContain("Approvals: 2 pending -> /approvals");
  expect(text).toContain("Page: closed");
  expect(text).toContain("Quiet hours: until 08:00");
  expect(text).not.toContain("t-4");
  expect(text).not.toContain("Today: $");
});

test("the canary line is followed by one /status line per verify case file, in the owner's language", async () => {
  const h = commandsOver({
    canary: () => ({ ok: true, at: Date.now(), reason: "sandbox executor and bun test passed" }),
    verify: () => [
      { name: "canary", status: "ok" },
      { name: "reclaim", status: "unknown" },
      { name: "log", status: "fail" },
    ],
  });
  await h.commands.run("status", 1);
  const text = h.sends[0]!.text;
  expect(text).toContain("Canary: ok ·");
  expect(text.split("\n")).toEqual(expect.arrayContaining(["Verify canary: ok", "Verify reclaim: unknown", "Verify log: failed"]));
  expect(statusText({ nowMs: NOW, tasks: [], pending: 0, pageVisible: true }, "zh")).not.toContain("校验");
});

test("statusText has no /approvals hint at zero pending and says the quiet hours are off", () => {
  const text = statusText({
    nowMs: NOW,
    tasks: [],
    pending: 0,
    pageVisible: true,
    quietUntil: undefined,
  }, "en");
  expect(text).toContain("Approvals: 0 pending\n");
  expect(text).not.toContain("/approvals");
  expect(text).toContain("Quiet hours: off");
  expect(text).toContain("Page: open");
});

test("/status reads the latest canary verdict, timestamp and reason without a model", async () => {
  let canary: CanaryState = { ok: true, at: Date.now(), reason: "sandbox executor and bun test passed" };
  const h = commandsOver({ canary: () => canary });
  await h.commands.run("status", 31);
  expect(h.sends[0]!.text).toContain(`Canary: ok · ${new Date(canary.at).toISOString()} · ${canary.reason}`);
  canary = { ...canary, ok: false, reason: "sandbox startup failed: EACCES" };
  await h.commands.run("status", 32);
  expect(h.sends[1]!.text).toContain(`Canary: failed · ${new Date(canary.at).toISOString()} · ${canary.reason}`);
  expect(statusText({ nowMs: NOW, tasks: [], pending: 0, pageVisible: false, canary }, "zh")).toContain("自检：失败");
});

test("tasksText is the ten newest in the owner's zone, with minutes and cost when the row has them", () => {
  const tasks = Array.from({ length: 12 }, (_unused, index) =>
    task({
      id: `t-${index}`,
      title: `task ${index}`,
      startedAt: Date.parse("2026-11-05T17:00:00Z") + index * 60_000,
      durationMs: index === 11 ? 12 * 60_000 : null,
      costUsd: index === 11 ? 0.4249 : null,
      status: index === 11 ? "completed" : "running",
    }),
  );
  const lines = tasksText(tasks, NOW, ZONE, "en").split("\n");
  // Newest first, ten entries: t-11 finished at 12:11 Toronto with its duration and cost, then
  // nine living entries, each its two-line card (s-prog-4).
  expect(lines).toHaveLength(19);
  expect(lines[0]).toBe("12:11 completed task 11 (12 min, $0.42)");
  expect(lines[1]).toBe("▶ running · 50 min");
  expect(lines[2]).toBe("task 10");
  expect(lines.at(-2)).toBe("▶ running · 58 min");
  expect(lines.at(-1)).toBe("task 2");
});

test("a running task's /status line is its card text, in zh and en (s-prog-4)", () => {
  const running = task({
    id: "t-1",
    status: "running",
    summary: "downloading (3/10)",
    live: { tool: "bash", line: "curl chapter-1024", movedAt: Date.parse("2026-11-05T17:55:00Z") },
    startedAt: Date.parse("2026-11-05T17:00:00Z"), // 12:00 in Toronto (EST, -5)
  });
  const answer = (language: Lang) =>
    statusText({ nowMs: NOW, tasks: [running], pending: 0, pageVisible: true }, language);
  for (const language of ["en", "zh"] as const) {
    // The whole running block is the card's text — elapsed minutes, stage, tool class verb,
    // quoted last output line and silence line — so no task id and no raw tool name appears.
    expect(answer(language)).toContain(cardText(running, NOW, language));
    expect(answer(language)).not.toContain("t-1");
    expect(answer(language)).not.toContain("bash");
  }
  // The whole /status answer in English, line by line: header and counts, then the card.
  expect(answer("en").split("\n")).toEqual([
    "Status",
    "Tasks: 1 running, 0 waiting",
    "▶ running · 60 min",
    "Fix the login test",
    "downloading (3/10)",
    "running a command",
    '"curl chapter-1024"',
    "no new output for 5 min",
    "Approvals: 0 pending",
    "Page: open",
    "Quiet hours: off",
  ]);
  // The same block in Chinese: every fixed word from the zh table, the data lines unchanged.
  expect(answer("zh").split("\n")).toEqual([
    "状态",
    "任务：1 运行中，0 等待",
    "▶ 运行中 · 60 分钟",
    "Fix the login test",
    "downloading (3/10)",
    "执行命令",
    "「curl chapter-1024」",
    "已有 5 分钟没有新输出",
    "审批：0 待处理",
    "页面：打开",
    "安静时段：关闭",
  ]);
});

test("a living task's /tasks entry is its card text and a finished row keeps its line (s-prog-4)", () => {
  const running = task({
    id: "t-1",
    status: "running",
    summary: "downloading (3/10)",
    startedAt: Date.parse("2026-11-05T17:00:00Z"), // 12:00 in Toronto (EST, -5)
  });
  // /tasks: the finished row keeps its time, state, title and tail; the living entry is the card.
  const over = task({ id: "t-3", status: "completed", summary: "all done", durationMs: 6 * 60_000 });
  expect(tasksText([running, over], NOW, ZONE, "en").split("\n")).toEqual([
    "12:30 completed Fix the login test (6 min)",
    ...cardText(running, NOW, "en").split("\n"),
  ]);
});

test("tasksText on an empty day says so", () => {
  expect(tasksText([], NOW, ZONE, "en")).toBe("No tasks today.");
  expect(tasksText([], NOW, ZONE, "zh")).toBe("今天还没有任务。");
});

test("hhmm formats an instant in the owner's zone", () => {
  expect(hhmm(Date.parse("2026-11-05T13:05:00Z"), ZONE)).toBe("08:05");
});

test("/status answers with the task counts and the quiet hours end", async () => {
  const h = commandsOver({
    tasks: [task({ id: "t-1", status: "running" })],
    requests: [pending()],
    quietUntil: Date.parse("2026-11-05T13:00:00Z"),
  });
  await h.commands.run("status", 5);
  expect(h.sends).toHaveLength(1);
  expect(h.sends[0]!.options).toEqual({ replyTo: 5, source: "commands" });
  const text = h.sends[0]!.text;
  expect(text).toContain("Tasks: 1 running, 0 waiting");
  expect(text).toContain("Approvals: 1 pending -> /approvals");
  expect(text).toContain("Quiet hours: until 08:00");
  expect(text).not.toContain("Today: $");
});

test("/tasks answers with today's list", async () => {
  const h = commandsOver({ tasks: [task({ title: "Fix the login test" })] });
  await h.commands.run("tasks", 6);
  // The living entry is its card text (s-prog-4), the number on its first line.
  expect(h.sends).toEqual([
    { text: "1. ▶ running · 30 min\nFix the login test", options: {
      replyTo: 6,
      source: "commands",
      replyMarkup: { inline_keyboard: [[{ text: "1 Detail", callback_data: "tk:d:t-1" }]] },
    } },
  ]);
});

test("/approvals resends each pending request with its own keyboard", async () => {
  const first = pending({ requestId: "cap-1", taskId: "t-1", revision: 3 });
  const second = pending({ requestId: "cap-2", taskId: "t-2", revision: 7 });
  const h = commandsOver({ requests: [first, second] });
  await h.commands.run("approvals", 9);
  expect(h.sends).toHaveLength(2);
  const [one, two] = h.sends;
  expect(one!.text).toContain("t-1: Allow Bash?");
  expect(two!.text).toContain("t-2: Allow Bash?");
  expect(one!.options?.replyTo).toBe(9);
  // Each keyboard's two buttons parse back to that request's own id and revision.
  for (const [send, request] of [
    [one!, first],
    [two!, second],
  ] as const) {
    const keyboard = send.options?.replyMarkup as { inline_keyboard: { callback_data: string }[][] };
    const datas = keyboard.inline_keyboard[0]!.map((button) => button.callback_data);
    expect(datas).toHaveLength(2);
    for (const data of datas) {
      const parsed = parseCallback(data);
      expect(parsed?.requestId).toBe(request.requestId);
      expect(parsed?.revision).toBe(request.revision!);
    }
  }
});

test("/approvals with nothing pending says so and sends no keyboard", async () => {
  const h = commandsOver({ requests: [] });
  await h.commands.run("approvals", 10);
  expect(h.sends).toEqual([{ text: COMMAND_LINES.en.noPending, options: { replyTo: 10, source: "commands" } }]);
});

test("/stop with a turn in flight says it stopped", async () => {
  let stopped = 0;
  const h = commandsOver({
    stopReply: async () => {
      stopped += 1;
      return true;
    },
  });
  await h.commands.run("stop", 11);
  expect(stopped).toBe(1);
  expect(h.sends).toEqual([{ text: COMMAND_LINES.en.stopped, options: { replyTo: 11, source: "commands" } }]);
});

test("/stop with no turn says nothing is running and still sends no reply", async () => {
  const h = commandsOver({ stopReply: async () => false });
  await h.commands.run("stop", 12);
  expect(h.sends).toEqual([{ text: COMMAND_LINES.en.nothingToStop, options: { replyTo: 12, source: "commands" } }]);
});

test("/help, /start and any other command answer HELP_TEXT, which lists the five commands", async () => {
  const h = commandsOver();
  await h.commands.run("help", 13);
  await h.commands.run("start", 14);
  await h.commands.run("something", 15);
  expect(h.sends.map((send) => send.text)).toEqual([helpText("en"), helpText("en"), helpText("en")]);
  for (const entry of COMMAND_MENU) expect(helpText("en")).toContain(`/${entry.command} `);
  expect(helpText("en")).toContain("Approvals only by their buttons.");
  // No history read and no controller call: the fallback costs nothing.
  expect(h.asked).toEqual([]);
});

test("no command is /approve, /deny or /allow: each gets HELP_TEXT and the controller is never asked", async () => {
  const controllerAnswers: string[] = [];
  const telegram = fakeTelegram();
  const commands = createTelegramCommands({ nameOf: () => undefined,
    telegram: telegram.telegram,
    controller: {
      requests: async () => [],
      answer: async (...args: string[]) => {
        controllerAnswers.push(args.join(" "));
        return "approved" as const;
      },
    } as never,
    history: async () => historyOf([]),
    pageVisible: () => true,
    quietUntil: () => undefined,
    stopReply: async () => false,
    now: () => Date.parse("2026-11-05T14:00:00Z"),
    timeZone: ZONE,
    language: () => "en",
  });
  for (const [index, command] of ["approve", "deny", "allow cap-1"].entries()) {
    // The first word is the command; the rest is ignored by the parser and by the answer.
    const name = parseCommand(`/${command}`)!;
    await commands.run(name, 20 + index);
  }
  expect(telegram.sends.map((send) => send.text)).toEqual([helpText("en"), helpText("en"), helpText("en")]);
  expect(controllerAnswers).toEqual([]);
});
