// The ui-protocol v1 shapes and the gateway's two new commands (docs/ui-protocol.md): the pure
// mappers from `GatewayState`, and a page on the real gateway that receives snapshots after the old
// `state`, answers one approval once and cancels a task by its id. No provider is reached: the
// conversation, STT and TTS are the harness's fakes, and the controller's launch spawns nothing.

import { expect, test } from "bun:test";
import { Approvals } from "../src/agent/approvals";
import type { History } from "../src/agent/history";
import { MockTaskController } from "../src/agent/mock-tasks";
import type { OpenNotes } from "../src/agent/open-notes";
import { SqliteTaskController } from "../src/agent/tasks";
import type { PendingRequest, TaskView } from "../src/agent/tools";
import { openDb } from "../src/db/open";
import type { TaskHandle } from "../src/executor/types";
import { startVoiceLoop, type VoiceLoop } from "../src/voice-loop";
import type { SttCallbacks } from "../src/voice/stt";
import type { SttTurnLike } from "../src/voice/stt";
import { tokenInPage } from "../src/channels/page/gateway";
import { toSnapshot, type Snapshot } from "../src/channels/page/ui-protocol";
import type { OralApprovalView } from "../src/voice/oral-approval";
import { fakeConversation, fakeStt, fakeTts, FakeClock, openPage, testOwnerTurns, type SimulatedPage } from "./harness";
import { KEYS, NOW, ROOT, QUIET, START, until } from "./m2-fixture";

const view = (change: Partial<TaskView> = {}): TaskView => ({
  taskId: "t-1",
  projectId: "demo",
  state: "running",
  phase: "running",
  revision: 3,
  latestEvidence: "editing src/a.ts",
  latestEvidenceAt: NOW,
  createdAt: NOW - 500,
  ...change,
});

const request = (change: Partial<PendingRequest> = {}): PendingRequest => ({
  requestId: "req-1",
  taskId: "t-1",
  prompt: "Task t-1 needs your approval for Bash with {}. Allow or deny?",
  summary: "bun run deploy",
  revision: 4,
  digest: "abc",
  deadlineAt: NOW + 1000,
  risk: "normal",
  ...change,
});

const HISTORY: History = {
  day: "2026-11-05",
  timeZone: "America/Toronto",
  approvals: [
    {
      id: "r-1",
      taskId: "t-1",
      at: NOW,
      summary: "bun test",
      command: '{"command":"bun test"}',
      risk: "normal",
      decision: "allow",
      via: "voice",
      heardText: "可以",
      answeredAt: NOW + 500,
    },
  ],
  tasks: [
    {
      id: "t-1",
      title: "fix the check",
      agent: "pi",
      status: "running",
      startedAt: NOW - 500,
      durationMs: null,
      verdicts: [],
      costUsd: null,
      summary: "editing src/a.ts",
    },
  ],
};

const NOTES: OpenNotes = { open: ["等 Fish 价格确认"], boundaries: ["不碰 main 分支"], next: [], updatedAt: NOW };

const state = (change: Partial<Parameters<typeof toSnapshot>[0]> = {}) => ({
  voice: "IDLE" as const,
  tasks: [view()],
  requests: [request()],
  notifications: [
    { id: "n-1", taskId: "t-1", revision: 3, kind: "approval_needed" as const, text: "Approve?" },
  ],
  oralApproval: null as OralApprovalView | null,
  history: HISTORY,
  notes: NOTES,
  ...change,
});

const meta = { sessionId: "session-1", seq: 7 };

test("a task maps to its title, agent, status and raw state", () => {
  expect(toSnapshot(state(), meta)).toEqual({
    type: "snapshot",
    version: 1,
    sessionId: "session-1",
    seq: 7,
    voice: "IDLE",
    tasks: [
      {
        id: "t-1",
        agent: "Claude Code",
        title: "t-1",
        status: "running",
        summary: "editing src/a.ts",
        progress: null,
        updatedAt: NOW,
        startedAt: NOW - 500,
        state: "running",
        revision: 3,
        projectId: "demo",
      },
    ],
    approvals: [
      {
        id: "req-1",
        taskId: "t-1",
        command: request().prompt,
        summary: "bun run deploy",
        risk: "normal",
        deadlineAt: NOW + 1000,
        status: "pending",
        revision: 4,
        digest: "abc",
      },
    ],
    notifications: [{ id: "n-1", taskId: "t-1", kind: "approval_needed", text: "Approve?" }],
    oralApproval: null,
    history: HISTORY,
    notes: NOTES,
  });
});

test("the executor names the agent and the objective's first line is the title", () => {
  const agents = (["pi", "codex", "claude"] as const).map(
    (executor) => toSnapshot(state({ tasks: [view({ executor })] }), meta).tasks[0]!.agent,
  );
  expect(agents).toEqual(["Pi", "Codex", "Claude Code"]);
  const titled = toSnapshot(
    state({ tasks: [view({ objective: "fix the failing check\nand leave the rest alone" })] }),
    meta,
  );
  expect(titled.tasks[0]!.title).toBe("fix the failing check");
});

test("every TaskState maps to a page status, and cancel_requested stays running", () => {
  const statuses = [
    "queued",
    "starting",
    "recovering",
    "running",
    "cancel_requested",
    "waiting_user",
    "needs_attention",
    "completed",
    "failed",
    "cancelled",
  ] as const;
  const mapped = toSnapshot(
    state({ tasks: statuses.map((taskState, index) => view({ taskId: `t-${index}`, state: taskState })) }),
    meta,
  );
  expect(mapped.tasks.map((task) => task.status)).toEqual([
    "running",
    "running",
    "running",
    "running",
    "running",
    "waitingApproval",
    "attention",
    "completed",
    "failed",
    "cancelled",
  ]);
  // The raw state always rides along, so the page can show what the controller really says.
  expect(mapped.tasks.map((task) => task.state)).toEqual([...statuses]);
});

test("an approval carries its digest and revision", () => {
  const snapshot = toSnapshot(
    state({ requests: [request({ risk: "high", deadlineAt: undefined })] }),
    meta,
  );
  expect(snapshot.approvals[0]).toMatchObject({ risk: "high", revision: 4, digest: "abc", status: "pending" });
  expect("deadlineAt" in snapshot.approvals[0]!).toBe(false);
});

test("the snapshot carries the oral approval window as given, and null when there is none", () => {
  const window: OralApprovalView = {
    requestId: "req-1",
    phase: "confirming",
    confirmDeadlineAt: NOW + 20_000,
    confirmMs: 20_000,
  };
  expect(toSnapshot(state({ oralApproval: window }), meta).oralApproval).toEqual(window);
  expect(toSnapshot(state(), meta).oralApproval).toBeNull();
});

test("the snapshot carries the today sheet's history and notes, and null notes pass through", () => {
  const emptyDay: History = { day: "2026-11-05", timeZone: "UTC", approvals: [], tasks: [] };
  const withEmpty = toSnapshot(state({ history: emptyDay, notes: null }), meta);
  expect(withEmpty.history).toEqual(emptyDay);
  expect(withEmpty.notes).toBeNull();
  // The full history and the notes ride along unchanged, and each task starts at its row's birth.
  expect(toSnapshot(state(), meta).history).toEqual(HISTORY);
  expect(toSnapshot(state(), meta).notes).toEqual(NOTES);
  expect(toSnapshot(state(), meta).tasks[0]!.startedAt).toBe(NOW - 500);
});

/** One WebSocket message sent by the page, and the loop's task controller on this database. */
const sendJson = (page: SimulatedPage, message: Record<string, unknown>) =>
  page.ws.send(JSON.stringify(message));

const ofType = (page: SimulatedPage, type: string) =>
  page.received.filter((message) => message.type === type) as Record<string, unknown>[];

const resultsFor = (page: SimulatedPage, commandId: string) =>
  ofType(page, "command_result").filter((message) => message.commandId === commandId);

test("a snapshot follows every state, one approval applies once, and stop cancels a task", async () => {
  const clock = new FakeClock(new Date(NOW).toISOString());
  const db = await openDb(":memory:");
  const llm = fakeConversation();
  const stt = fakeStt();
  const tts = fakeTts(clock);
  const handles = new Map<string, TaskHandle>();
  const answered: string[] = [];
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {
      answered.push("cancel");
    },
    answer: (requestId, decision) => {
      answered.push(`answer ${requestId} ${decision}`);
    },
    sessionId: undefined,
  };
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now(),
    handles,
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
  try {
    // The connect push is the old `state` and then the snapshot, with its own session and seq 1.
    await page.until(() => ofType(page, "snapshot").length === 1, "the connect snapshot");
    expect(page.received[0]?.type).toBe("state");
    const first = ofType(page, "snapshot")[0] as unknown as Snapshot;
    expect(first).toMatchObject({ type: "snapshot", version: 1, seq: 1, voice: "IDLE", tasks: [], approvals: [] });
    expect(first.sessionId).toMatch(/^[0-9a-f-]{36}$/);

    // One task parks one approval: the snapshot names both, with the revision and digest to answer.
    const started = await controller.start({ requestKey: "session-1:call-1", ...START });
    if ("refused" in started) throw new Error(started.refused);
    const event = {
      type: "approval_request" as const,
      requestId: "req-1",
      tool: "Bash",
      input: { command: "bun run deploy" },
    };
    await controller.record(started.taskId, event);
    handles.set(started.taskId, handle);
    const prompt = await approvals.register(started.taskId, event, { handle });
    if (prompt === undefined) throw new Error("expected an owner approval");
    await controller.notify(started.taskId, "approval_needed", prompt, "req-1");
    await page.until(() => {
      const snapshot = ofType(page, "snapshot").at(-1) as unknown as Snapshot | undefined;
      return snapshot?.approvals.length === 1 && snapshot.tasks[0]?.status === "waitingApproval";
    }, "the snapshot with the pending approval");
    const pending = ofType(page, "snapshot").at(-1) as unknown as Snapshot;
    const approval = pending.approvals[0]!;
    expect(approval).toMatchObject({ id: "req-1", taskId: started.taskId, command: prompt, status: "pending" });

    // A digest the owner was not shown approves nothing: the answer is `stale` and the request stays.
    sendJson(page, {
      type: "approval",
      commandId: "c-wrong",
      approvalId: approval.id,
      decision: "approve",
      revision: approval.revision,
      digest: "not-the-digest",
    });
    await page.until(() => resultsFor(page, "c-wrong").length === 1, "the stale result");
    expect(resultsFor(page, "c-wrong")[0]!.result).toBe("stale");
    expect(answered).toEqual([]);

    // The decision the owner was shown, with its digest, applies exactly once.
    sendJson(page, {
      type: "approval",
      commandId: "c-1",
      approvalId: approval.id,
      decision: "approve",
      revision: approval.revision,
      digest: approval.digest,
    });
    await page.until(() => resultsFor(page, "c-1").length === 1, "the applied result");
    expect(resultsFor(page, "c-1")[0]!.result).toBe("applied");
    expect(answered).toEqual(["answer req-1 allow"]);
    await page.until(() => {
      const snapshot = ofType(page, "snapshot").at(-1) as unknown as Snapshot | undefined;
      return snapshot?.approvals.length === 0 && snapshot.tasks[0]?.status === "running";
    }, "the snapshot after the answer");

    // The same commandId twice is the page's retry: `duplicate`, no second answer, no second write.
    const revisionBefore = (ofType(page, "snapshot").at(-1) as unknown as Snapshot).tasks[0]!.revision;
    sendJson(page, {
      type: "approval",
      commandId: "c-1",
      approvalId: approval.id,
      decision: "approve",
      revision: approval.revision,
      digest: approval.digest,
    });
    await page.until(() => resultsFor(page, "c-1").length === 2, "the duplicate result");
    expect(resultsFor(page, "c-1")[1]!.result).toBe("duplicate");
    expect(answered).toEqual(["answer req-1 allow"]);
    expect((ofType(page, "snapshot").at(-1) as unknown as Snapshot).tasks[0]!.revision).toBe(revisionBefore);

    // `stop{taskId}` cancels that task through the controller, and the snapshot says so.
    sendJson(page, { type: "stop", taskId: started.taskId });
    await page.until(() => {
      const snapshot = ofType(page, "snapshot").at(-1) as unknown as Snapshot | undefined;
      return snapshot?.tasks[0]?.state === "cancel_requested";
    }, "the cancelled task in the snapshot");
    expect(answered).toContain("cancel");
    expect((await controller.view(started.taskId))?.state).toBe("cancel_requested");

    // Every snapshot of one session grows by one, in the order the page received them.
    const seqs = ofType(page, "snapshot").map((snapshot) => snapshot.seq as number);
    expect(seqs).toEqual(seqs.map((_seq, index) => index + 1));
  } finally {
    page.close();
    await loop.stop();
    await db.close();
  }
});

test("a spoken turn's STT and reply moments reach the page as voice events", async () => {
  const clock = new FakeClock();
  const db = await openDb(":memory:");
  const llm = fakeConversation();
  const tts = fakeTts(clock);
  // The harness's fake never sends an interim; this one does, so STT_PARTIAL has a real source.
  const stt = (callbacks: SttCallbacks): SttTurnLike => ({
    send: () => {},
    end: async () => {
      callbacks.onInterim("hel");
      callbacks.onInterim("hello");
      return { text: "hello" };
    },
    close: () => {},
  });
  const loop = startVoiceLoop({
    env: KEYS,
    database: db.database,
    conversation: llm.conversation,
    ownerTurns: testOwnerTurns({ conversation: llm.conversation, clock }),
    controller: new MockTaskController(),
    port: 0,
    mockDelayMs: 0,
    clock,
    speech: { stt, transcribe: async () => ({ empty: "dropped", spokenMs: 0 }), tts: tts.synthesize },
  });
  const page = await openPage(clock, loop);
  try {
    llm.reply("Hi there.");
    await page.speak();
    await page.until(
      () => ofType(page, "voice").some((message) => message.event === "STREAM_COMPLETED"),
      "the reply's stream end",
    );
    expect(ofType(page, "voice").map((message) => message.event)).toEqual([
      "STT_PARTIAL",
      "STT_PARTIAL",
      "STT_FINAL",
      "RESPONSE_STARTED",
      "STREAM_COMPLETED",
    ]);
    // One turn id for the whole spoken turn, as the caption panel groups them.
    expect(new Set(ofType(page, "voice").map((message) => message.turnId)).size).toBe(1);
  } finally {
    page.close();
    await loop.stop();
    await db.close();
  }
});

test("the approval command's decision names reach the controller as allow and deny", async () => {
  // A direct unit check of the gateway's mapping, without the loop's task wiring.
  const outcomes: string[] = [];
  const { startGateway } = await import("../src/channels/page/gateway");
  const gateway = startGateway({
    port: 0,
    createTurn: () => ({ onFrame: () => {}, onPlaybackAck: () => {}, onDisconnect: () => {}, stopReply: () => {} }),
    state: async () => ({
      voice: "IDLE",
      tasks: [],
      requests: [],
      notifications: [],
      oralApproval: null,
      history: { day: "2026-11-05", timeZone: "UTC", approvals: [], tasks: [] },
      notes: null,
    }),
    onClientState: () => {},
    onNotificationAck: () => {},
    onApproval: async (_requestId, decision) => {
      outcomes.push(decision);
      return "approved";
    },
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const html = await (await fetch(`${base}/`)).text();
    const token = tokenInPage(html)!;
    const Client = WebSocket as unknown as new (
      url: string,
      options: { headers: Record<string, string> },
    ) => WebSocket;
    const ws = new Client(`ws://127.0.0.1:${gateway.port}/ws?token=${token}`, {
      headers: { origin: base },
    });
    const received: Record<string, unknown>[] = [];
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") received.push(JSON.parse(event.data) as Record<string, unknown>);
    });
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve);
      ws.addEventListener("error", () => reject(new Error("refused")));
    });
    for (const [commandId, decision] of [
      ["c-a", "approve"],
      ["c-r", "reject"],
    ] as const) {
      ws.send(
        JSON.stringify({ type: "approval", commandId, approvalId: "r", decision, revision: 1, digest: "d" }),
      );
    }
    await until(() => received.filter((message) => message.type === "command_result").length === 2);
    expect(received.filter((message) => message.type === "command_result").map((result) => result.result)).toEqual([
      "applied",
      "applied",
    ]);
    expect(outcomes).toEqual(["allow", "deny"]);
    ws.close();
  } finally {
    gateway.stop();
  }
});
