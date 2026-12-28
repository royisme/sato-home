// The host_exec card (s-host-2, docs/host-exec-design.md section 5): the pending request shows the
// owner the exact command, cwd and reason in one fixed line as its `spoken_prompt`, the Telegram
// card carries it unchanged with Allow/Deny, and the voice ask is the fixed host line. Against a
// real SQLite file in a temp dir, with the escalation wired as m2-reach.test.ts wires it and a
// fake Telegram at `fetch`. No executor, no sandbox, no network. Caller: `bun test`.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db/open";
import { taskTitle } from "../src/agent/task-model";
import type { TaskHandle } from "../src/executor/types";
import { createEscalation } from "../src/channels/telegram/telegram-escalate";
import { createNotifier } from "../src/reach/notify";
import { createTelegram } from "../src/channels/telegram/telegram";
import type { QuietHours } from "../src/reach/quiet";
import { Approvals } from "../src/agent/approvals";
import { SqliteTaskController } from "../src/agent/tasks";
import { approvalAskSource, askLine } from "../src/voice/approval-ask";
import { FIXED_LINES } from "../src/voice/fixed-lines";
import { HOST_LINES, type Lang } from "../src/voice/host-lines";

const ROOT = "/tmp";
const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
/** 2026-11-05 19:00Z is 14:00 in Toronto: outside quiet hours. */
const NOW = Date.parse("2026-11-05T19:00:00Z");

/** The call the check normalized (s-host-1): what the executor's approval_request carries. */
const INPUT = {
  command: "mo clean --dry-run",
  argv: ["mo", "clean", "--dry-run"],
  cwd: "/Users/alice",
  reason: "see what mole would clean",
};

// The Telegram wire without a socket, as test/m2-reach-runtime.ts fakes it: the injected `fetch`
// records the text and the keyboard of every sendMessage.
const fakeTelegram = () => {
  const messages: { text: string; replyMarkup?: unknown }[] = [];
  let nextMessageId = 0;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = new URL(String(input)).pathname.split("/").at(-1)!;
    const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
    if (method === "sendMessage")
      messages.push({ text: String(body.text), replyMarkup: body.reply_markup });
    nextMessageId += 1;
    return Response.json({ ok: true, result: { message_id: nextMessageId } });
  };
  return { messages, fetch: Object.assign(fetch, { preconnect: () => {} }) };
};

const setup = async (options: { language?: Lang; telegram?: { fetch: typeof fetch } } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), "ha-host-card-"));
  const db = await openDb(join(directory, "homeagent.sqlite"));
  const clock = { now: NOW };
  const language = options.language ?? "en";
  const handles = new Map<string, TaskHandle>();
  const calls: string[] = [];
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async (text, mode) => void calls.push(`steer ${mode} ${text}`),
    cancel: async () => void calls.push("cancel"),
    answer: (requestId, decision) => void calls.push(`answer ${requestId} ${decision}`),
    sessionId: undefined,
  };
  const notifier = createNotifier({ database: db.database, now: () => clock.now, quiet: QUIET });
  // As m2-reach.test.ts wires it: the escalation is the phone, built before the announce hook runs.
  let escalation: ReturnType<typeof createEscalation> | undefined;
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now,
    handles,
    launch: async () => {},
    notifier,
    announce: (notification) => {
      if (notification.kind === "approval_needed") void escalation?.escalateApproval(notification);
    },
  });
  escalation = createEscalation({
    notifier,
    telegram: createTelegram({
      token: "telegram-test-token",
      allowedChats: [42],
      ...(options.telegram === undefined ? {} : { fetch: options.telegram.fetch }),
    }),
    requests: controller,
    // As `run.ts` reads it (s-done-1): the task's own name, `null` for a task without one.
    title: (taskId) => taskTitle(db.database, taskId),
    now: () => clock.now,
    language: () => language,
  });
  const approvals = new Approvals({
    database: db.database,
    now: () => clock.now,
    quiet: QUIET,
    approvalMinutes: 120,
    language: () => language,
  });

  /** A running task with one live handle. */
  const startTask = async (requestKey = "session-1:call-1") => {
    const result = await controller.start({
      requestKey,
      objective: "clean the caches",
      constraints: [],
      acceptance: [],
    });
    if ("refused" in result) throw new Error(result.refused);
    await controller.record(result.taskId, { type: "init", sessionId: "session-1" });
    handles.set(result.taskId, handle);
    return result.taskId;
  };

  /** The host_exec request the executor asks for: recorded, then registered with the bridge. */
  const hostRequest = async (taskId: string, requestId = "req-host") => {
    const event = { type: "approval_request" as const, requestId, tool: "host_exec", input: INPUT };
    await controller.record(taskId, event);
    const prompt = await approvals.register(taskId, event, { handle });
    if (prompt === undefined) throw new Error("expected an owner approval");
    return prompt;
  };

  return {
    db,
    directory,
    clock,
    controller,
    approvals,
    calls,
    startTask,
    hostRequest,
    async close() {
      await db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
};

test("a pending host_exec request shows the command, the cwd and the reason in its one fixed line", async () => {
  const s = await setup();
  try {
    const taskId = await s.startTask();

    const prompt = await s.hostRequest(taskId);

    expect(prompt).toBe(
      `Task ${taskId} wants to run on your Mac, outside its sandbox: \`mo clean --dry-run\` in /Users/alice. ` +
        `Reason: see what mole would clean. Allow once or deny?`,
    );
    expect(prompt).not.toContain("\n");
    const [request] = await s.controller.requests();
    expect(request).toMatchObject({
      requestId: "req-host",
      kind: "host_exec",
      risk: "high",
      summary: "mo clean --dry-run",
    });
    expect(request!.prompt).toBe(prompt);
    // The whole input never leaks into the spoken line: the line is the card.
    expect(request!.prompt).not.toContain("argv");
  } finally {
    await s.close();
  }
});

test("the same card in Chinese is the fixed zh line, with the same facts", async () => {
  const s = await setup({ language: "zh" });
  try {
    const taskId = await s.startTask();

    const prompt = await s.hostRequest(taskId);

    expect(prompt).toBe(
      `任务 ${taskId} 想在沙箱外、直接在你的 Mac 上运行：\`mo clean --dry-run\`，目录 /Users/alice。` +
        `理由：see what mole would clean。只允许这一次，还是拒绝？`,
    );
    expect(prompt).not.toContain("\n");
    const [request] = await s.controller.requests();
    expect(request).toMatchObject({
      kind: "host_exec",
      risk: "high",
      summary: "mo clean --dry-run",
    });
    expect(request!.prompt).toBe(prompt);
    expect(FIXED_LINES.zh.hostExecAsk(taskId, INPUT.command, INPUT.cwd, INPUT.reason)).toBe(prompt);
  } finally {
    await s.close();
  }
});

test("the Telegram card carries the line unchanged with Allow and Deny, through the real path", async () => {
  const telegram = fakeTelegram();
  const s = await setup({ telegram });
  try {
    const taskId = await s.startTask();
    const prompt = await s.hostRequest(taskId);

    // As the announce hook reaches it: one row through the notifier, then the escalation's send.
    await s.controller.notify(taskId, "approval_needed", prompt, "req-host");
    await eventually(() => telegram.messages.length === 1, "the approval's text");

    const { text, replyMarkup } = telegram.messages[0]!;
    expect(text).toBe(`${taskId}: ${prompt}\nAnswer with the buttons below, or by voice when you are back.`);
    // The command, the cwd and the reason arrive uncut.
    expect(text).toContain("`mo clean --dry-run`");
    expect(text).toContain("/Users/alice");
    expect(text).toContain("see what mole would clean");
    // The keyboard is Allow/Deny only, bound to the pending request.
    expect(replyMarkup).toEqual({
      inline_keyboard: [
        [
          { text: "Allow", callback_data: expect.stringMatching(/^ap:req-host:\d+:[0-9a-f]+:a$/) },
          { text: "Deny", callback_data: expect.stringMatching(/^ap:req-host:\d+:[0-9a-f]+:d$/) },
        ],
      ],
    });
    expect(JSON.stringify(replyMarkup)).not.toContain("Always");
  } finally {
    await s.close();
  }
});

test("the voice ask for a host_exec request is the fixed host line, in both languages", async () => {
  const en = await setup();
  try {
    const taskId = await en.startTask();
    const prompt = await en.hostRequest(taskId);
    const notification = (await en.controller.notify(taskId, "approval_needed", prompt, "req-host"))!;
    const [request] = await en.controller.requests();

    // The announcement batch's ask (voice/approval-ask.ts) and the oral window's `askNext` line.
    const source = approvalAskSource([notification], { requests: () => [request!], language: () => "en" });
    const spoken: string[] = [];
    for await (const line of source!) spoken.push(line);
    expect(spoken).toEqual([HOST_LINES.en.hostExecAsk("mo clean --dry-run")]);
    expect(spoken[0]).toBe(
      "A task wants to run on your Mac, outside its sandbox: mo clean --dry-run. Say yes, and I will ask once more.",
    );
    expect(askLine(HOST_LINES.en, request!)).toBe(spoken[0]);
  } finally {
    await en.close();
  }

  const zh = await setup({ language: "zh" });
  try {
    const taskId = await zh.startTask();
    const prompt = await zh.hostRequest(taskId);
    const notification = (await zh.controller.notify(taskId, "approval_needed", prompt, "req-host"))!;
    const [request] = await zh.controller.requests();

    const source = approvalAskSource([notification], { requests: () => [request!], language: () => "zh" });
    const spoken: string[] = [];
    for await (const line of source!) spoken.push(line);
    expect(spoken).toEqual([HOST_LINES.zh.hostExecAsk("mo clean --dry-run")]);
    expect(spoken[0]).toBe("有任务想在沙箱外、直接在你的 Mac 上运行：mo clean --dry-run。说「可以」后我会再确认一次。");
    expect(askLine(HOST_LINES.zh, request!)).toBe(spoken[0]);
    // A request of any other kind still takes the approval line its risk picks.
    expect(askLine(HOST_LINES.zh, { summary: "bun test", risk: "high" })).toBe(
      HOST_LINES.zh.approvalAsk("bun test", "high"),
    );
  } finally {
    await zh.close();
  }
});

/** Let the escalation's send land while the test clock stands still (as m2-reach.test.ts waits). */
const eventually = async (reached: () => boolean, label = "the condition") => {
  for (let round = 0; round < 400; round++) {
    if (reached()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
};
