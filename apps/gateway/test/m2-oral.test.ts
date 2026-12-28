// The oral approval end to end (s-oral-3): the host's own ask is announced and acknowledged, and
// the owner's spoken 可以 is applied by code — the `ha_requests` row names the voice and the words,
// and the model only hears the [approval] note. Modelled on the i15 test of m2.test.ts, on the real
// SQLite controller; no executor, no provider. A question (可以吗) is not an answer.

import { expect, test } from "bun:test";
import { Approvals } from "../src/agent/approvals";
import { SqliteTaskController } from "../src/agent/tasks";
import { createTaskTools } from "../src/agent/tools";
import type { TaskHandle } from "../src/executor/types";
import { openDb } from "../src/db/open";
import { startVoiceLoop, type VoiceLoop } from "../src/voice-loop";
import { QUIET_TAIL_MS } from "../src/voice/scheduler";
import { fakeConversation, fakeStt, fakeTts, FakeClock, openPage, testOwnerTurns } from "./harness";
import { KEYS, ROOT, QUIET, START } from "./m2-fixture";

type Rig = {
  clock: FakeClock;
  db: Awaited<ReturnType<typeof openDb>>;
  stt: ReturnType<typeof fakeStt>;
  tts: ReturnType<typeof fakeTts>;
  llm: ReturnType<typeof fakeConversation>;
  controller: SqliteTaskController;
  approvals: Approvals;
  loop: VoiceLoop;
  page: Awaited<ReturnType<typeof openPage>>;
  stop(): Promise<void>;
};

/** The parked executor handle the approvals bridge holds: nothing is ever steered here. */
const handle: TaskHandle = {
  events: (async function* () {})(),
  steer: async () => {},
  cancel: async () => {},
  answer: () => {},
  sessionId: undefined,
};

const rig = async (): Promise<Rig> => {
  const clock = new FakeClock();
  const db = await openDb(":memory:");
  const stt = fakeStt();
  const tts = fakeTts(clock);
  const llm = fakeConversation();
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now(),
    launch: async () => {},
  });
  const approvals = new Approvals({ database: db.database, now: () => clock.now(), quiet: QUIET, approvalMinutes: 120 });
  const loop: VoiceLoop = startVoiceLoop({
    env: KEYS,
    database: db.database,
    conversation: llm.conversation,
    ownerTurns: testOwnerTurns({ conversation: llm.conversation, clock }),
    controller,
    approvals,
    port: 0,
    mockDelayMs: 0,
    clock,
    speech: { stt: stt.create, transcribe: async () => ({ empty: "dropped", spokenMs: 0 }), tts: tts.synthesize },
  });
  const page = await openPage(clock, loop);
  return {
    clock,
    db,
    stt,
    tts,
    llm,
    controller,
    approvals,
    loop,
    page,
    async stop() {
      page.close();
      await loop.stop();
      await db.close();
    },
  };
};

/** One waiting task and its pending request, announced through the controller's own notify. */
const pendingApproval = async (s: Rig) => {
  await s.page.until(() => s.loop.state().voice === "IDLE", "the page's turn");
  const started = await s.controller.start({ requestKey: "session-1:call-1", ...START });
  if ("refused" in started) throw new Error(started.refused);
  const event = {
    type: "approval_request" as const,
    requestId: "req-1",
    tool: "Bash",
    input: { command: "bun test" },
  };
  await s.controller.record(started.taskId, event);
  const prompt = await s.approvals.register(started.taskId, event, { handle });
  if (prompt === undefined) throw new Error("expected an owner approval");
  await s.controller.notify(started.taskId, "approval_needed", prompt, "req-1");
};

/** The ask plays out and the page acknowledges it; the clock then passes the echo guard. */
const acknowledgedAsk = async (s: Rig) => {
  await s.clock.advance(QUIET_TAIL_MS + 100);
  await s.page.until(() => s.tts.texts.some((text) => text.startsWith("需要你批准：")), "the host's approval ask");
  // The page's ticks are clock timers: run them, let the ack reach the scheduler, then pass the guard.
  await s.clock.advance(1200);
  await s.page.until(() => s.page.notificationAcks.length === 1, "the page's ack of the ask");
  await s.clock.advance(1200);
};

const requestRow = (s: Rig) =>
  s.db.database.get<{ status: string; answered_via: string | null; heard_text: string | null }>(
    "SELECT status, answered_via, heard_text FROM ha_requests WHERE id = 'req-1'",
  );

test("the owner's spoken 可以 approves the announced request; the model hears only the note", async () => {
  const s = await rig();
  try {
    await pendingApproval(s);
    await acknowledgedAsk(s);

    s.llm.reply("已批准，继续执行。");
    s.stt.say("可以");
    await s.page.speak();
    await s.page.until(() => s.llm.submits.length === 1, "the approval note's submit");

    // The row names the channel and the words the host heard (i79), written by code alone.
    expect(await requestRow(s)).toMatchObject({
      status: "approved",
      answered_via: "voice",
      heard_text: "可以",
    });
    expect(s.llm.submits[0]!.text.startsWith("[approval]")).toBe(true);
    expect(s.llm.submits[0]!.text).toContain("allowed request req-1");
    // The model has no tool to answer with: the host applied the decision itself (s-oral-3).
    expect(
      createTaskTools(s.controller, "session-1").map((tool) => tool.name),
    ).not.toContain("answer_request");
  } finally {
    await s.stop();
  }
});

test("a spoken question is not an answer: the request stays pending and the words reach the model", async () => {
  const s = await rig();
  try {
    await pendingApproval(s);
    await acknowledgedAsk(s);

    s.stt.say("可以吗");
    await s.page.speak();
    await s.page.until(() => s.llm.submits.length === 1, "the owner's question reaches the model");

    expect(s.llm.submits[0]).toEqual({ text: "可以吗" });
    expect(await requestRow(s)).toMatchObject({
      status: "pending",
      answered_via: null,
      heard_text: null,
    });
  } finally {
    await s.stop();
  }
});
