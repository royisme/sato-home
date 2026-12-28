// k-execstream-1: the page's read-only view of one task's tool stream, `GET /api/tasks/:id/stream`. It
// answers `{ taskId, state, executor, items, pendingTool? }` from `readTaskStream` (executor/stream-items.ts),
// with every summary scrubbed of the owner's keys, and writes nothing. An unknown task is a 404; every
// answer is uncacheable.
//
// The gateway owns the token, Origin and Host checks, the same as for `/api/conversations`
// (`channels/page/gateway.ts`); `wiring/channels.ts` builds the door. A test passes a real in-memory
// database, its own secret values and a pinned clock.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { readTaskStream } from "../../executor/stream-items";

/** What the route reads: the database, the key values a summary must never show, and the clock. */
export type TaskStreamDoor = {
  database: SqliteDatabase;
  /** Read per request, so a key added while the gateway runs is scrubbed too. */
  envValues(): readonly string[];
  /** Epoch milliseconds; a test pins it. */
  now(): number;
};

/** The route's path; the id is one URL segment and must not match a slash or an empty id. */
const STREAM_PATH = /^\/api\/tasks\/([^/]+)\/stream$/;

/** Every answer of this route is uncacheable: a task's stream changes while it runs. */
const NO_STORE = { "cache-control": "no-store" };

const plain = (text: string, status: number): Response =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", ...NO_STORE } });

/** Whether a path is this route's, so the gateway puts it behind the page's checks. */
export const isTaskStreamPath = (pathname: string): boolean => pathname.startsWith("/api/tasks/");

export async function handleTaskStreamRequest(request: Request, url: URL, door: TaskStreamDoor | undefined): Promise<Response> {
  if (door === undefined) return plain("no task stream door", 404);
  const match = STREAM_PATH.exec(url.pathname);
  if (match === null) return plain("not found", 404);
  if (request.method !== "GET") return plain("method not allowed", 405);
  let taskId: string;
  try {
    taskId = decodeURIComponent(match[1]!);
  } catch {
    return plain("the task id is not URL-encoded", 400);
  }
  const stream = await readTaskStream(door.database, taskId, { envValues: door.envValues(), now: () => door.now() });
  if (stream === undefined) return plain("unknown task", 404);
  return Response.json({
    taskId,
    state: stream.task.state,
    executor: stream.task.executor,
    items: stream.items,
    ...(stream.pendingTool === undefined ? {} : { pendingTool: stream.pendingTool }),
  }, { headers: NO_STORE });
}
