// Purpose: a widget and a chart written by the GenUI tools reach the page whole through `/api/conversations/lines` and
// `/api/conversations/stream`, with secrets scrubbed, and never through the journal's model history (k-webui-genui-1).
import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { createGenUiTools } from "../../agent/genui-tools";
import { createJournal } from "../../coordinator/journal";
import { createThreads } from "../../coordinator/threads";
import { openDb, type OpenedDb } from "../../db/open";
import { createConversationsDoor, handleConversationsRequest, type ConversationsDoor } from "./conversations";

const AT = Date.parse("2026-12-26T10:00:00Z");
const SECRET = "very-secret-env-value-123456";
const opened: OpenedDb[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});

const get = (path: string, door: ConversationsDoor) => {
  const url = new URL(`http://127.0.0.1:8787${path}`);
  return handleConversationsRequest(new Request(url), url, door, () => {});
};

type StreamEvent = { event: string; data: Record<string, unknown> };

/** Reads an SSE answer until `done` says so (a deadline cancels it). */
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

test("widget and chart rows flow through lines and the stream intact, scrubbed, and stay out of history", async () => {
  const db = await openDb(":memory:");
  opened.push(db);
  const clock = { now: AT };
  const journal = createJournal(db.database, () => AT);
  const threads = createThreads(db.database, () => AT);
  await threads.load();
  const door = createConversationsDoor({ spaces: { personaDir: "/nonexistent", notifier: { enqueue: () => { throw new Error("no rename here"); } }, announce: () => {}, onStage: () => {} },
    intake: { owner: async function* () {}, abort: async () => {} }, threads, journal, database: db.database, now: () => clock.now, ownerWords: (text) => text });
  const [widget, chart] = createGenUiTools({ database: db.database, convOf: () => "chat", envValues: () => [SECRET], now: () => AT });
  const api = { callId: "c1", conversationId: 1 } as unknown as ToolExecutionApi;
  const said = await journal.add({ kind: "owner_said", conv: "chat", payload: { text: "draw it" } });
  // An HTML fragment longer than the read's text budget of a preview row: it travels beside the text, never cut.
  const html = `<div>${"x".repeat(30_000)}</div><p>${SECRET}</p>`;
  await widget.execute({ title: "Big", html }, api, BACKGROUND_CONTEXT);

  const read = await get("/api/conversations/lines?conv=chat", door);
  expect(read.status).toBe(200);
  const answer = (await read.json()) as { lines: { seq: number; kind: string; text: string; missing: number; widget?: Record<string, unknown> }[] };
  const line = answer.lines.find((entry) => entry.kind === "widget")!;
  expect(line.text).toBe("[widget] Big");
  expect(line.missing).toBe(0);
  expect(line.widget).toEqual({ kind: "html", title: "Big", html: `<div>${"x".repeat(30_000)}</div><p>[secret]</p>` });
  expect(JSON.stringify(answer)).not.toContain(SECRET);

  const stream = await get(`/api/conversations/stream?conv=chat&after=${line.seq}`, door);
  await chart.execute({ chart_type: "pie", title: "Split", description: SECRET, data: [{ label: "a", value: 1 }, { label: "b", value: 2 }] }, api, BACKGROUND_CONTEXT);
  clock.now += 2000;
  const events = await readEvents(stream, (seen) => seen.some((event) => event.event === "line"));
  const lineEvents = events.filter((event) => event.event === "line");
  expect(lineEvents).toHaveLength(1);
  expect(lineEvents[0].data.kind).toBe("widget");
  expect(lineEvents[0].data.text).toBe("[chart] Split");
  expect(lineEvents[0].data.widget).toEqual({ kind: "chart", chartType: "pie", title: "Split", description: "[secret]", data: [{ label: "a", value: 1 }, { label: "b", value: 2 }] });

  expect((await journal.history("chat", 100_000)).map((event) => event.seq)).toEqual([said]);
});
