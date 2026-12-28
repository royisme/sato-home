// Purpose: proves the page's text routes (including the send's recipient cap) answer only for the page's token and a loopback origin, list
// the threads, read a thread's lines, stream new ones, send the owner's typed words into a thread with the page's tag,
// stop its turn and read what waits for the owner — and that `page`, `device`, `telegram` and `self` stay out of reach.
// The text they carry is what the owner reads, not the model's facts: the owner's own words of an `owner_said` row and
// a wake's events without the host's instruction, with no stored row changed (d-pagetext-1).
import { afterEach, expect, test } from "bun:test";
import { REPLY_TEXT_CUT, telegramMessageLine, telegramOwnerWords, telegramReplyLine } from "../../channels/telegram/telegram-tags";
import { wakeInput } from "../../controller/context";
import { openDb, type OpenedDb } from "../../db/open";
import { createIntake, type Intake } from "../../coordinator/intake";
import { createJournal, type Conv, type ThreadConv } from "../../coordinator/journal";
import { createThreads } from "../../coordinator/threads";
import { startGateway, tokenInPage, type GatewayState, type TurnLike } from "./gateway";
import { emitAttentionChanged } from "./attention-events";
import { createConversationsDoor, handleConversationsRequest, PAGE_TEXT_TAG, type ConversationsDoor } from "./conversations";

const AT = Date.parse("2026-11-30T10:00:00Z");
const opened: OpenedDb[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});

/** A turn that answers at once in `pieces`, after `onSeq` gives the row's seq; it writes no journal row itself. */
type FakeIntake = Pick<Intake, "owner" | "abort"> & {
  said: { conv: Conv; text: string; tag?: string }[];
  aborted: Conv[];
};

const fakeIntake = (pieces: string[] = ["hello ", "there"], seq = 7): FakeIntake => {
  const said: { conv: Conv; text: string; tag?: string }[] = [];
  const aborted: Conv[] = [];
  return {
    said,
    aborted,
    async *owner(conv, text, options) {
      said.push({ conv, text, ...(options?.tag === undefined ? {} : { tag: options.tag }) });
      options?.onSeq?.(seq);
      for (const piece of pieces) yield piece;
    },
    abort: async (conv) => {
      aborted.push(conv);
    },
  };
};

/** The door over an in-memory database with the migrations, the given intake and a clock the test moves. */
async function fixture(intake: Pick<Intake, "owner" | "abort">, members: string[] = []) {
  const db = await openDb(":memory:");
  opened.push(db);
  const journal = createJournal(db.database, () => AT);
  const threads = createThreads(db.database, () => AT);
  await threads.load();
  const clock = { now: AT };
  const door = createConversationsDoor({ spaces: { personaDir: "/nonexistent", notifier: { enqueue: () => { throw new Error("no rename here"); } }, announce: () => {}, onStage: () => {} }, intake, threads, journal, database: db.database, now: () => clock.now, ownerWords: telegramOwnerWords, members: () => members });
  /** A thread the agent opened, the way `post_note` opens one. */
  const open = async (name: string): Promise<ThreadConv> => {
    const result = await db.database.transaction((tx) => threads.open(name, tx));
    result.apply();
    return result.conv;
  };
  return { db, journal, threads, clock, door, open };
}

/** The door a page's routes are served by, with an intake that answers in pieces. */
async function setup() {
  const intake = fakeIntake();
  return { ...(await fixture(intake)), intake };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

const EMPTY_STATE: GatewayState = {
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-11-30", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
};

/** The gateway with a door, as `wiring/channels.ts` starts it; the page's own token comes from the served page. */
const gatewayWith = (door: ConversationsDoor | undefined) => {
  const gateway = startGateway({
    port: 0,
    ...(door === undefined ? {} : { conversations: door }),
    createTurn: (): TurnLike => ({ onFrame: () => {}, onPlaybackAck: () => {}, onDisconnect: () => {}, stopReply: () => {} }),
    state: async () => EMPTY_STATE,
    onClientState: () => {},
    onNotificationAck: () => {},
  });
  return gateway;
};

const get = (path: string, door: ConversationsDoor) => {
  const url = new URL(`http://127.0.0.1:8787${path}`);
  return handleConversationsRequest(new Request(url), url, door, () => {});
};

const post = (path: string, body: string, door: ConversationsDoor) => {
  const url = new URL(`http://127.0.0.1:8787${path}`);
  return handleConversationsRequest(new Request(url, { method: "POST", body }), url, door, () => {});
};

const convOf = (conv: string): string => encodeURIComponent(conv);

type StreamEvent = { event: string; data: Record<string, unknown> };

/** Reads an SSE answer until `done` says so (a deadline cancels it), and returns the events it carried. */
async function readEvents(response: Response, done: (events: StreamEvent[]) => boolean): Promise<StreamEvent[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: StreamEvent[] = [];
  let buffer = "";
  const deadline = setTimeout(() => void reader.cancel(), 3000);
  try {
    while (!done(events)) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const event = /^event: (.+)$/m.exec(frame)?.[1];
        const data = /^data: (.+)$/m.exec(frame)?.[1];
        if (event !== undefined && data !== undefined) events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
      }
    }
  } finally {
    clearTimeout(deadline);
    await reader.cancel();
  }
  return events;
}

test("every conversations route asks for the page's token and refuses a foreign origin", async () => {
  // Purpose: prove the new door is behind the checks `/device/` and `/input` use, on every route and method.
  const s: Fixture = await setup();
  const conv = await s.open("法语");
  const gateway = gatewayWith(s.door);
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    const send = JSON.stringify({ conv, text: "hi" });
    const routes: [string, string, string | undefined][] = [
      ["GET", "/api/conversations", undefined],
      ["GET", "/api/conversations/attention", undefined],
      ["GET", `/api/conversations/lines?conv=${convOf(conv)}`, undefined],
      ["GET", `/api/conversations/stream?conv=${convOf(conv)}`, undefined],
      ["POST", "/api/conversations/send", send],
      ["POST", "/api/conversations/stop", JSON.stringify({ conv })],
    ];
    for (const [method, path, body] of routes) {
      const request = { method, ...(body === undefined ? {} : { body }) };
      const noToken = await fetch(`${base}${path}`, request);
      expect(noToken.status).toBe(403);
      expect(await noToken.text()).toBe("token required");
      const foreign = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}token=${token}`, {
        ...request,
        headers: { origin: "http://evil.example" },
      });
      expect(foreign.status).toBe(403);
      expect(await foreign.text()).toBe("origin not allowed");
    }
  } finally {
    await gateway.stop();
  }
});

test("with the token and no door every conversations route is a 404", async () => {
  // Purpose: prove the page's server serves nothing under `/api/conversations` when the wiring passes no door.
  const gateway = gatewayWith(undefined);
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    for (const path of ["/api/conversations", "/api/conversations/attention", "/api/conversations/lines?conv=thread:x"]) {
      const answer = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}token=${token}`);
      expect(answer.status).toBe(404);
      expect(await answer.text()).toBe("no conversations door");
    }
  } finally {
    await gateway.stop();
  }
});

test("the list holds each thread with its name and the seq of its newest line", async () => {
  // Purpose: prove one read gives the page every thread in `threads.list()` order, and 0 for a thread with no line.
  const s = await setup();
  const first = await s.open("法语");
  const second = await s.open("job interview-2");
  const said = await s.journal.add({ kind: "owner_said", conv: first, payload: { text: "一是" } });
  const reply = await s.journal.add({ kind: "agent_said", conv: first, payload: { full: "好的", reply_to: said } });
  const answer = await get("/api/conversations", s.door);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({
    conversations: [
      { conv: first, name: "法语", lastSeq: reply, last: { kind: "agent_said", at: AT, text: "好的" }, members: [] },
      { conv: second, name: "job interview-2", lastSeq: 0, last: null, members: [] },
    ],
  });
});

test("the lines and the stream carry the owner's own words, and a row typed on the page unchanged (d-pagetext-1)", async () => {
  // Purpose: prove both reads strip Telegram's model-facing fact lines from an `owner_said` row and leave the page's own rows as stored.
  const s = await setup();
  const conv = await s.open("系统开发");
  const words = "是不是电视没打开就是这样的情况";
  const telegram = await s.journal.add({ kind: "owner_said", conv, payload: { text: `[message_id 4073]\n${words}` } });
  const withReply = await s.journal.add({
    kind: "owner_said",
    conv,
    payload: { text: `[message_id 4074]\n[reply_to] The owner replied to message 4073 sent in this chat: "原话"\n${words}` },
  });
  const typed = await s.journal.add({ kind: "owner_said", conv, payload: { text: "你好", tag: PAGE_TEXT_TAG } });
  const read = await get(`/api/conversations/lines?conv=${convOf(conv)}`, s.door);
  expect(read.status).toBe(200);
  const answer = (await read.json()) as { lines: { seq: number; text: string }[] };
  expect(answer.lines.map((line) => [line.seq, line.text])).toEqual([
    [telegram, words],
    [withReply, words],
    [typed, "你好"],
  ]);
  // The stream carries the same text as the `lines` route for a row written after it.
  const stream = await get(`/api/conversations/stream?conv=${convOf(conv)}&after=${typed}`, s.door);
  const woken = await s.journal.add({ kind: "owner_said", conv, payload: { text: `[message_id 4075]\n${words}` } });
  s.clock.now += 2000;
  const events = await readEvents(stream, (seen) => seen.some((event) => event.event === "line"));
  expect(events.filter((event) => event.event === "line")).toEqual([
    { event: "line", data: { seq: woken, at: AT, kind: "owner_said", text: words, missing: 0 } },
  ]);
});

test("a wake row reads back without the host's instruction and with its report intact (d-pagetext-1)", async () => {
  // Purpose: prove a wake's text reaches the page as its events, cut at the closing line, with the executor's report verbatim.
  const s = await setup();
  const conv = await s.open("系统开发");
  const report = "## 报告\n\n第一行。\n\n第二行 `code` https://example.org/a file.ts";
  const input = wakeInput(
    conv,
    [{ kind: "completed", taskId: "t-1", title: "找电视并试 adb 连接", at: AT, text: report, files: [], named: [] }],
    "UTC",
  );
  const wake = await s.journal.add({ kind: "wake", conv, payload: { text: input } });
  const read = await get(`/api/conversations/lines?conv=${convOf(conv)}`, s.door);
  expect(read.status).toBe(200);
  const answer = (await read.json()) as { lines: { seq: number; kind: string; text: string }[] };
  expect(answer.lines).toHaveLength(1);
  expect(answer.lines[0]).toMatchObject({ seq: wake, kind: "wake" });
  expect(answer.lines[0]!.text).toBe([
    'Task t-1, "找电视并试 adb 连接", ended: completed, at 10:00. Its report, in the executor\'s own words:',
    report,
  ].join("\n"));
  expect(answer.lines[0]!.text).not.toContain("This turn was started by the host");
});

test("the list carries each thread's newest line as the owner reads it, and nothing for an empty thread (d-pagetext-1)", async () => {
  // Purpose: prove the list's `last` holds the newest row's kind, time and the page's own text, and `lastSeq` is unchanged for both.
  const s = await setup();
  const first = await s.open("系统开发");
  const second = await s.open("法语");
  const words = "是不是电视没打开就是这样的情况";
  const said = await s.journal.add({ kind: "owner_said", conv: first, payload: { text: `[message_id 4073]\n${words}` } });
  const answer = await get("/api/conversations", s.door);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({
    conversations: [
      { conv: first, name: "系统开发", lastSeq: said, last: { kind: "owner_said", at: AT, text: words }, members: [] },
      { conv: second, name: "法语", lastSeq: 0, last: null, members: [] },
    ],
  });
});

test("the list reads a Telegram reply's newest row whole, so a header past 400 characters is stripped, not cut (d-pagetext-1)", async () => {
  // Purpose: prove the list's second read takes the newest row whole: a reply's header alone past the read's budget still leaves the owner's words.
  const s = await setup();
  const conv = await s.open("系统开发");
  const quote = `${'a"\nb'.repeat(60)}${'"'.repeat(60)}`;
  expect(quote).toHaveLength(REPLY_TEXT_CUT);
  const reply = telegramReplyLine({ messageId: 4099, text: quote, byBot: true }, { seq: 12, tasks: [{ id: "t-1", title: "Fix login" }] });
  const header = [telegramMessageLine(4100), reply].join("\n");
  expect(header.length).toBeGreaterThan(400);
  const words = "是不是电视没打开就是这样的情况";
  const said = await s.journal.add({ kind: "owner_said", conv, payload: { text: `${header}\n${words}` } });
  const answer = await get("/api/conversations", s.door);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({
    conversations: [{ conv, name: "系统开发", lastSeq: said, last: { kind: "owner_said", at: AT, text: words }, members: [] }],
  });
});

test("the reads change no stored row: the journal still holds the whole texts (d-pagetext-1)", async () => {
  // Purpose: prove the page's strip is a read-time view only: after every read, each journal row's text is what was written.
  const s = await setup();
  const conv = await s.open("系统开发");
  const words = "是不是电视没打开就是这样的情况";
  const stored = `[message_id 4073]\n[reply_to] The owner replied to message 4072 sent in this chat: "原话"\n${words}`;
  const said = await s.journal.add({ kind: "owner_said", conv, payload: { text: stored } });
  const input = wakeInput(conv, [{ kind: "reminder", at: AT, text: "买牛奶" }], "UTC");
  const wake = await s.journal.add({ kind: "wake", conv, payload: { text: input } });
  await (await get(`/api/conversations/lines?conv=${convOf(conv)}`, s.door)).json();
  await (await get("/api/conversations", s.door)).json();
  const stream = await get(`/api/conversations/stream?conv=${convOf(conv)}&after=0`, s.door);
  await readEvents(stream, (seen) => seen.filter((event) => event.event === "line").length === 2);
  const { rows } = await s.journal.lines(conv, {}, 100_000);
  expect(rows.map((row) => [row.seq, row.kind, row.text])).toEqual([
    [said, "owner_said", stored],
    [wake, "wake", input],
  ]);
});

test("send calls intake.owner with the thread, the trimmed text and the page's tag, answers 202 with the seq, and a stream opened before it gets each partial and one idle", async () => {
  // Purpose: prove the switch: the owner's typed words reach intake as a thread's message, and its reply reaches the page.
  const s = await setup();
  const conv = await s.open("法语");
  const stream = await get(`/api/conversations/stream?conv=${convOf(conv)}`, s.door);
  expect(stream.headers.get("content-type")).toBe("text/event-stream");
  const sending = await post("/api/conversations/send", JSON.stringify({ conv, text: "  你好  " }), s.door);
  expect(sending.status).toBe(202);
  expect(await sending.json()).toEqual({ seq: 7 });
  expect(s.intake.said).toEqual([{ conv, text: "你好", tag: PAGE_TEXT_TAG }]);
  const events = await readEvents(stream, (seen) => seen.some((event) => event.event === "idle"));
  expect(events.filter((event) => event.event === "partial").map((event) => event.data)).toEqual([
    { speaker: "butler", text: "hello " },
    { speaker: "butler", text: "hello there" },
  ]);
  expect(events.filter((event) => event.event === "idle")).toEqual([{ event: "idle", data: { reason: "completed" } }]);
});

test("send to page, device, telegram, self or a thread that does not exist is a 400 that names it and calls nothing", async () => {
  // Purpose: prove the voice conversation and the other doors stay out of reach, and that no turn starts for them.
  const s = await setup();
  for (const conv of ["page", "device", "telegram", "self", "thread:missing"]) {
    const answer = await post("/api/conversations/send", JSON.stringify({ conv, text: "hi" }), s.door);
    expect(answer.status).toBe(400);
    const reason = await answer.text();
    expect(reason).toContain("only a thread can be addressed");
    expect(reason).toContain(conv);
  }
  expect(s.intake.said).toEqual([]);
});

test("stop aborts the thread's turn in intake, and a non-thread is a 400 that calls nothing", async () => {
  // Purpose: prove the stop route reaches `intake.abort` with the conversation, and a non-thread is refused.
  const s = await setup();
  const conv = await s.open("法语");
  const answer = await post("/api/conversations/stop", JSON.stringify({ conv }), s.door);
  expect(answer.status).toBe(204);
  expect(s.intake.aborted).toEqual([conv]);
  for (const refused of ["page", "telegram"]) {
    const refusedAnswer = await post("/api/conversations/stop", JSON.stringify({ conv: refused }), s.door);
    expect(refusedAnswer.status).toBe(400);
    expect(await refusedAnswer.text()).toContain("only a thread can be addressed");
  }
  expect(s.intake.aborted).toEqual([conv]);
});

test("lines returns a thread's lines oldest first, and a stream with after sends a line written after it", async () => {
  // Purpose: prove the read and the live stream carry the journal's own lines, in its order, past the seq the page has.
  const s = await setup();
  const conv = await s.open("法语");
  const first = await s.journal.add({ kind: "owner_said", conv, payload: { text: "一" } });
  const second = await s.journal.add({ kind: "agent_said", conv, payload: { full: "二", reply_to: first } });
  const read = await get(`/api/conversations/lines?conv=${convOf(conv)}`, s.door);
  expect(read.status).toBe(200);
  const answer = (await read.json()) as { lines: { seq: number; text: string; missing: number }[] };
  expect(answer.lines.map((line) => line.text)).toEqual(["一", "二"]);
  expect(answer.lines.map((line) => line.seq)).toEqual([first, second]);
  expect(answer.lines.map((line) => line.missing)).toEqual([0, 0]);
  const stream = await get(`/api/conversations/stream?conv=${convOf(conv)}&after=${second}`, s.door);
  const written = await s.journal.add({ kind: "owner_said", conv, payload: { text: "三" } });
  // The clock moves so the stream's next tick reads at once (it reads the journal at most once a second).
  s.clock.now += 2000;
  const events = await readEvents(stream, (seen) => seen.some((event) => event.event === "line"));
  expect(events.filter((event) => event.event === "line")).toEqual([
    { event: "line", data: { seq: written, at: AT, kind: "owner_said", text: "三", missing: 0 } },
  ]);
});

test("a line the journal cut to the read's budget carries how many characters are missing", async () => {
  // Purpose: prove a cut line reaches the page with `missing` > 0, so the page shows that it is not whole.
  const s = await setup();
  const conv = await s.open("法语");
  const long = "a".repeat(20_001);
  await s.journal.add({ kind: "owner_said", conv, payload: { text: long } });
  const read = await get(`/api/conversations/lines?conv=${convOf(conv)}`, s.door);
  expect(read.status).toBe(200);
  const answer = (await read.json()) as { lines: { text: string; missing: number }[] };
  expect(answer.lines.map((line) => [line.text.length, line.missing])).toEqual([[20_000, 1]]);
});

test("attention gives the pending approval with its task's conversation and the one task that needs the owner", async () => {
  // Purpose: prove what waits for the owner reads the rows of this file's own query, and only those.
  const s = await setup();
  const conv = await s.open("法语");
  const db = s.db.database;
  const task = (id: string, state: string, objective: string, createdAt: number) =>
    db.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at, conv)
       VALUES (?, ?, ?, ?, '', '', ?, ?, ?)`,
      id,
      "home",
      `k-${id}`,
      objective,
      state,
      createdAt,
      conv,
    );
  const deadlineAt = Date.now() + 60_000;
  const request = (id: string, of: string, status: string, revision: number, createdAt: number) =>
    db.run(
      `INSERT INTO ha_requests (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt, status, expires_at, created_at)
       VALUES (?, ?, 'approval', ?, 'Bash', '{"command":"rm -rf build"}', 'd1', 'run it?', ?, ?, ?)`,
      id,
      of,
      revision,
      status,
      deadlineAt,
      createdAt,
    );
  await task("t1", "waiting_user", "one", AT);
  await task("t2", "running", "two", AT + 1);
  await task("t3", "needs_attention", "three", AT + 2);
  await request("r1", "t1", "pending", 2, AT);
  await request("r2", "t2", "answered", 1, AT + 1);
  const answer = await get("/api/conversations/attention", s.door);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({
    requests: [
      {
        id: "r1",
        task: "t1",
        conv,
        kind: "approval",
        summary: "rm -rf build",
        revision: 2,
        digest: "d1",
        deadlineAt,
        at: AT,
      },
    ],
    tasks: [{ id: "t3", conv, objective: "three", at: AT + 2 }],
  });
});

test("a conversation that is not a thread is a 404 for the lines and the stream", async () => {
  // Purpose: prove the read and the stream refuse `page`, `telegram` and an unopened thread without reading anything.
  const s = await setup();
  for (const conv of ["page", "telegram", "thread:missing"]) {
    const lines = await get(`/api/conversations/lines?conv=${convOf(conv)}`, s.door);
    expect(lines.status).toBe(404);
    const stream = await get(`/api/conversations/stream?conv=${convOf(conv)}`, s.door);
    expect(stream.status).toBe(404);
    expect(await stream.text()).toContain("only a thread can be addressed");
  }
});

test("keepOpen lifts the server's idle timeout for the stream and for no other route", async () => {
  // Purpose: prove only the stream takes the lift, so no other answer can hold a connection past the idle timeout.
  const s = await setup();
  const conv = await s.open("法语");
  const kept: string[] = [];
  const keepOpen = (request: Request): void => void kept.push(new URL(request.url).pathname);
  const call = (path: string, method: string, body?: string) => {
    const url = new URL(`http://127.0.0.1:8787${path}`);
    return handleConversationsRequest(new Request(url, { method, ...(body === undefined ? {} : { body }) }), url, s.door, keepOpen);
  };
  const stream = await call(`/api/conversations/stream?conv=${convOf(conv)}`, "GET");
  expect(stream.status).toBe(200);
  expect(kept).toEqual(["/api/conversations/stream"]);
  await stream.body?.cancel();
  expect((await call("/api/conversations", "GET")).status).toBe(200);
  expect((await call("/api/conversations/attention", "GET")).status).toBe(200);
  expect((await call(`/api/conversations/lines?conv=${convOf(conv)}`, "GET")).status).toBe(200);
  expect((await call(`/api/conversations/stream?conv=page`, "GET")).status).toBe(404);
  expect((await call("/api/conversations/send", "POST", JSON.stringify({ conv, text: "hi" }))).status).toBe(202);
  expect((await call("/api/conversations/stop", "POST", JSON.stringify({ conv }))).status).toBe(204);
  expect(kept).toEqual(["/api/conversations/stream"]);
});

test("a quiet stream outlives a server's one-second idle timeout", async () => {
  // Purpose: prove a quiet stream stays open past Bun's idle timeout, because the route lifts it for that request.
  const intake = fakeIntake(["嗯"]);
  const s = await fixture(intake);
  const conv = await s.open("法语");
  const server = Bun.serve({
    port: 0,
    idleTimeout: 1,
    fetch(request, bunServer) {
      const url = new URL(request.url);
      return handleConversationsRequest(request, url, s.door, (r) => bunServer.timeout(r, 0));
    },
  });
  try {
    const stream = await fetch(`http://127.0.0.1:${server.port}/api/conversations/stream?conv=${convOf(conv)}`);
    expect(stream.status).toBe(200);
    // Quiet for 4 s: past the timeout with room to spare, because Bun's timer does not close at exactly 1 s
    // here (a server whose route does not lift it drops this stream before the line below).
    await Bun.sleep(4000);
    const written = await s.journal.add({ kind: "owner_said", conv, payload: { text: "还在吗" } });
    s.clock.now += 2000;
    const events = await readEvents(stream, (seen) => seen.some((event) => event.event === "line"));
    expect(events.filter((event) => event.event === "line").map((event) => event.data.seq)).toEqual([written]);
  } finally {
    await server.stop(true);
  }
});

test("a turn that intake reports cut sends one idle with reason aborted and no failed", async () => {
  // Purpose: prove the page can tell a stopped turn from one that ended or failed (k-webuiledger-1).
  const intake: Pick<Intake, "owner" | "abort"> = {
    async *owner(_conv, _text, options) {
      options?.onSeq?.(5);
      yield "half";
      options?.onCut?.();
    },
    abort: async () => {},
  };
  const s = await fixture(intake);
  const conv = await s.open("法语");
  const stream = await get(`/api/conversations/stream?conv=${convOf(conv)}`, s.door);
  const sending = await post("/api/conversations/send", JSON.stringify({ conv, text: "hi" }), s.door);
  expect(sending.status).toBe(202);
  const events = await readEvents(stream, (seen) => seen.some((event) => event.event === "idle"));
  expect(events.filter((event) => event.event === "idle")).toEqual([{ event: "idle", data: { reason: "aborted" } }]);
});

test("a turn that fails after its seq sends one idle with failed, and is read to its end with no stream open", async () => {
  // Purpose: prove a failed turn shows the page that it failed, and that the door drains it either way.
  let drained = false;
  const intake: Pick<Intake, "owner" | "abort"> = {
    async *owner(_conv, _text, options) {
      options?.onSeq?.(9);
      yield "part";
      drained = true;
      throw new Error("the model is unreachable");
    },
    abort: async () => {},
  };
  const s = await fixture(intake);
  const conv = await s.open("法语");
  const stream = await get(`/api/conversations/stream?conv=${convOf(conv)}`, s.door);
  const sending = await post("/api/conversations/send", JSON.stringify({ conv, text: "hi" }), s.door);
  expect(sending.status).toBe(202);
  expect(await sending.json()).toEqual({ seq: 9 });
  const events = await readEvents(stream, (seen) => seen.some((event) => event.event === "idle"));
  expect(events.filter((event) => event.event === "idle")).toEqual([{ event: "idle", data: { failed: true, reason: "failed" } }]);
  expect(events.filter((event) => event.event === "partial").map((event) => event.data)).toEqual([{ speaker: "butler", text: "part" }]);
  // A second turn with no stream open at all: the door still reads it to its end.
  drained = false;
  const bare = await fixture({
    owner: intake.owner,
    abort: async () => {},
  });
  const bareConv = await bare.open("法语");
  expect((await post("/api/conversations/send", JSON.stringify({ conv: bareConv, text: "hi" }), bare.door)).status).toBe(202);
  for (let wait = 0; !drained && wait < 100; wait += 1) await Bun.sleep(5);
  expect(drained).toBe(true);
});

test("send answers 500 with a one-line reason when intake fails before the owner_said row", async () => {
  // Purpose: prove a turn that never got its seq is not a 202, and its reason is one line the page can show.
  const s = await fixture({
    async *owner() {
      throw new Error("intake refused\nthe turn did not start");
    },
    abort: async () => {},
  });
  const conv = await s.open("法语");
  const answer = await post("/api/conversations/send", JSON.stringify({ conv, text: "hi" }), s.door);
  expect(answer.status).toBe(500);
  expect(await answer.text()).toBe("intake refused the turn did not start");
});

test("a thread's bots are its members in the list, a send may pick only them or the butler, and each partial names its speaker (k-bot-1)", async () => {
  // Purpose: prove the page's door gives the owner the members to pick, refuses a name that is not one, passes the pick to intake, and streams each member's reply under its name.
  const picked: (string[] | undefined)[] = [];
  const intake: Pick<Intake, "owner" | "abort"> = {
    async *owner(_conv, _text, options) {
      picked.push(options?.to);
      options?.onSeq?.(7);
      for (const name of options?.to ?? ["butler"]) {
        options?.onSpeaker?.(name);
        yield `${name}:`;
        yield "hi";
      }
    },
    abort: async () => {},
  };
  const db = await openDb(":memory:");
  opened.push(db);
  const journal = createJournal(db.database, () => AT);
  const threads = createThreads(db.database, () => AT);
  await threads.load();
  const door = createConversationsDoor({ spaces: { personaDir: "/nonexistent", notifier: { enqueue: () => { throw new Error("no rename here"); } }, announce: () => {}, onStage: () => {} },
    intake, threads, journal, database: db.database, now: () => AT, ownerWords: telegramOwnerWords,
    members: (conv) => (conv === "thread:id:1" ? ["a", "b"] : []),
  });
  const result = await db.database.transaction((tx) => threads.open("法语", tx));
  result.apply();
  const conv = result.conv;
  const said = await journal.add({ kind: "owner_said", conv, payload: { text: "早" } });
  const bot = await journal.add({ kind: "agent_said", conv, payload: { full: "salut", reply_to: said, speaker: "a" } });
  const butler = await journal.add({ kind: "agent_said", conv, payload: { full: "bonjour", reply_to: said } });
  const listed = (await (await get("/api/conversations", door)).json()) as { conversations: { members: string[] }[] };
  expect(listed.conversations.map((entry) => entry.members)).toEqual([["a", "b"]]);
  const read = (await (await get(`/api/conversations/lines?conv=${convOf(conv)}`, door)).json()) as { lines: { seq: number; speaker?: string }[] };
  expect(read.lines.map((line) => [line.seq, line.speaker])).toEqual([[said, undefined], [bot, "a"], [butler, "butler"]]);
  // A name that is neither the butler nor a member, and a list out of bounds, are 400s that call nothing.
  const refused = await post("/api/conversations/send", JSON.stringify({ conv, text: "hi", to: ["a", "ghost", "c"] }), door);
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain('"ghost"');
  for (const to of [[], Array.from({ length: 10 }, () => "a"), "a"]) {
    expect((await post("/api/conversations/send", JSON.stringify({ conv, text: "hi", to }), door)).status).toBe(400);
  }
  expect(picked).toEqual([]);
  // Members and the butler pass in order, a duplicate dropped, and each partial is its speaker's text so far.
  const stream = await get(`/api/conversations/stream?conv=${convOf(conv)}&after=${butler}`, door);
  const sending = await post("/api/conversations/send", JSON.stringify({ conv, text: "hi", to: ["b", "butler", "b"] }), door);
  expect(sending.status).toBe(202);
  expect(picked).toEqual([["b", "butler"]]);
  const events = await readEvents(stream, (seen) => seen.some((event) => event.event === "idle"));
  expect(events.filter((event) => event.event === "partial").map((event) => event.data)).toEqual([
    { speaker: "b", text: "b:" },
    { speaker: "b", text: "b:hi" },
    { speaker: "butler", text: "butler:" },
    { speaker: "butler", text: "butler:hi" },
  ]);
});

test("send takes the butler and 8 bots but refuses 10 names (k-everyone-1)", async () => {
  const picked: (string[] | undefined)[] = [];
  const members = Array.from({ length: 9 }, (_, n) => `b${n}`);
  const s = await fixture({
    async *owner(_conv, _text, options) {
      picked.push(options?.to);
      options?.onSeq?.(7);
    },
    abort: async () => {},
  }, members);
  const conv = await s.open("法语");
  const send = (to: string[]) => post("/api/conversations/send", JSON.stringify({ conv, text: "@everyone 早", to }), s.door);
  const refused = await send(["butler", ...members]);
  expect(refused.status).toBe(400);
  expect(await refused.text()).toBe("to is a list of 1 to 9 names");

  const fullSpace = ["butler", ...members.slice(0, 8)];
  const accepted = await send(fullSpace);
  expect(accepted.status).toBe(202);
  expect(await accepted.json()).toEqual({ seq: 7 });
  expect(picked).toEqual([fullSpace]);
});

test("a member_unavailable line reaches the lines route, the stream and the list with its facts (evo-0a)", async () => {
  // Purpose: what the owner could not reach is on the page, after a queued pick left the space.
  const conv: ThreadConv = "thread:id:1";
  const members = new Set(["a"]);
  const db = await openDb(":memory:");
  opened.push(db);
  const journal = createJournal(db.database, () => AT);
  const threads = createThreads(db.database, () => AT);
  await threads.load();
  const made = await db.database.transaction((tx) => threads.open("法语", tx));
  made.apply();
  expect(made.conv).toBe(conv);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const intake = createIntake({
    journal,
    isMember: (_conv, name) => members.has(name),
    talk: async function* (input) {
      if (input.text === "first") await held;
      yield "ok";
      await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: "ok", interrupted: false } });
    },
  });
  const clock = { now: AT };
  const door = createConversationsDoor({ spaces: { personaDir: "/nonexistent", notifier: { enqueue: () => { throw new Error("no rename here"); } }, announce: () => {}, onStage: () => {} }, intake, threads, journal, database: db.database, now: () => clock.now, ownerWords: telegramOwnerWords, members: () => [...members] });
  await door.send(conv, "first");
  const seq = await door.send(conv, "second", ["a"]);
  members.delete("a");
  const stream = await get(`/api/conversations/stream?conv=${convOf(conv)}&after=${seq}`, door);
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  clock.now += 2000;
  const events = await readEvents(stream, (seen) => seen.some((event) => event.event === "line" && (event.data as { kind: string }).kind === "member_unavailable"));
  const line = { at: AT, kind: "member_unavailable", text: "a", missing: 0, replyTo: seq, names: ["a"], reason: "not_member", fallbackButler: true };
  expect(events.map((event) => event.data as { kind?: string }).find((data) => data.kind === "member_unavailable")).toMatchObject(line);
  const read = (await (await get(`/api/conversations/lines?conv=${convOf(conv)}`, door)).json()) as { lines: { kind: string }[] };
  expect(read.lines.find((entry) => entry.kind === "member_unavailable")).toMatchObject(line);
  // It is the newest line until a reply follows it: the list shows it then.
  await journal.add({ kind: "member_unavailable", conv, payload: { text: "a", replyTo: seq, names: ["a"], reason: "not_member", fallbackButler: false } });
  const list = (await (await get("/api/conversations", door)).json()) as { conversations: { last: unknown }[] };
  expect(list.conversations[0]!.last).toEqual({ kind: "member_unavailable", at: AT, text: "a" });
});

test("a send to a non-member is a JSON not_member only for a client that asks for JSON; a malformed `to` is never one (evo-a1)", async () => {
  // Purpose: the page marks the refused names and keeps the draft, and older clients keep the plain line.
  const intake = fakeIntake();
  const { door, open } = await fixture(intake, ["a"]);
  const conv = await open("系统开发");
  const send = (to: unknown, accept?: string) => {
    const url = new URL("http://127.0.0.1:8787/api/conversations/send");
    const init = { method: "POST", body: JSON.stringify({ conv, text: "hi", to }), ...(accept === undefined ? {} : { headers: { accept } }) };
    return handleConversationsRequest(new Request(url, init), url, door, () => {});
  };
  const line = 'to names "ghost", which is neither butler nor a member of this thread';

  for (const accept of ["application/json", "text/plain, Application/JSON; q=0.9"]) {
    const answer = await send(["ghost", "a", "离开的", "ghost", "butler"], accept);
    expect(answer.status).toBe(400);
    expect(answer.headers.get("vary")).toBe("Accept");
    expect(await answer.json()).toEqual({ code: "not_member", names: ["ghost", "离开的"], message: line });
  }
  for (const accept of [undefined, "*/*", "application/*", "text/plain"]) {
    const answer = await send(["ghost"], accept);
    expect(answer.status).toBe(400);
    expect(answer.headers.get("vary")).toBe("Accept");
    expect(await answer.text()).toBe(line);
  }
  for (const to of ["ghost", [], ["ghost", 5]]) {
    const answer = await send(to, "application/json");
    expect(answer.status).toBe(400);
    expect(answer.headers.get("vary")).toBeNull();
    expect(answer.headers.get("content-type") ?? "").not.toContain("json");
  }
  expect(intake.said).toEqual([]);
});

test("open conversation streams emit attention_changed frames and unsubscribe on abort (evo-a2)", async () => {
  // Purpose: verifies global attention_changed broadcasts reach any open chat stream with `{}` and detach cleanly on close.
  const { door, open } = await fixture(fakeIntake());
  const conv = await open("系统开发");
  const abort = new AbortController();
  const response = door.stream(conv, 0, abort.signal);
  const reader = response.body!.getReader();
  const decode = new TextDecoder();
  const first = decode.decode((await reader.read()).value);
  expect(first).toContain(": open\n\n");

  emitAttentionChanged();
  const next = decode.decode((await reader.read()).value);
  expect(next).toBe("event: attention_changed\ndata: {}\n\n");

  abort.abort();
  await reader.cancel();
  // Emitting after abort must not throw or touch the closed stream.
  expect(() => emitAttentionChanged()).not.toThrow();
});
