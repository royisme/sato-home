// The page's door for a task's question (evo-a2, dev guide 4.2): `POST /api/questions/answer` claims one
// single-choice question by the option's index, and `GET /api/questions/:id` reads its status so a card that
// left the attention list can show how it ended. It shares no code path with `/api/conversations/approval`
// (page-answers.ts): a question id is never an approval's, and the answer is data, never allow or deny (K9).
//
// The gateway owns the token, Origin and Host checks. This module owns the body bounds, the strict shape and the
// status mapping. `Questions.answer` is the one claim shared with Telegram's buttons; a test passes a real
// database and a real `Questions`.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Questions } from "../../agent/questions";
import { questionOptions, type RequestRow } from "../../agent/task-model";

/** The most bytes of an answer body in phase A; an option index needs a few hundred. */
const MAX_BODY_BYTES = 16 * 1024;

const VIAS = ["page", "telegram", "voice"] as const;

export type QuestionsDoor = {
  database: SqliteDatabase;
  questions: Pick<Questions, "answer" | "canDeliver">;
  /** Epoch milliseconds; a test pins the clock. */
  now(): number;
};

type Via = (typeof VIAS)[number] | "chat";
type Delivery = "ready" | "sending" | "recorded" | "uncertain" | "abandoned";

type QuestionRow = Pick<RequestRow, "id" | "task" | "status" | "task_revision" | "action_digest" | "input_redacted" | "expires_at"> & {
  answered_at: number | null;
  answered_via: string | null;
  ask_delivery: Delivery | null;
};

const SELECT_QUESTION = `SELECT id, task, status, task_revision, action_digest, input_redacted, expires_at,
  answered_at, answered_via, ask_delivery FROM ha_requests WHERE id = ? AND kind = 'question'`;

const reply = (status: number, body: object, headers?: Record<string, string>): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

const fail = (status: number, code: string, message: string, extra: object = {}): Response =>
  reply(status, { code, message, ...extra });

/** What the page may be told of a channel. A conversation key is some chat; `policy` is no channel (it is never shown). */
const viaOf = (via: string | null): Via | undefined =>
  via === null || via === "policy" ? undefined : (VIAS as readonly string[]).includes(via) ? (via as Via) : "chat";

/** The body's text, or undefined when it outgrows the limit: the stream is cut at the limit, never read whole. */
async function readBounded(request: Request): Promise<string | undefined> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return undefined;
  const reader = request.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type Submit = { id: string; revision: number; digest: string; optionIndex: number };

const SUBMIT_KEYS = ["id", "revision", "digest", "schema", "optionIndex"];

/** Exactly the five keys of `choice.v1`: a `decision`, `task`, `via` or `text` field makes the body unknown. */
function parseSubmit(text: string): Submit | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const fields = body as Record<string, unknown>;
  const keys = Object.keys(fields);
  if (keys.length !== SUBMIT_KEYS.length || !SUBMIT_KEYS.every((key) => keys.includes(key))) return undefined;
  const { id, revision, digest, schema, optionIndex } = fields;
  if (typeof id !== "string" || id === "" || typeof digest !== "string" || schema !== "choice.v1") return undefined;
  if (!Number.isInteger(revision) || !Number.isInteger(optionIndex)) return undefined;
  return { id, revision: revision as number, digest, optionIndex: optionIndex as number };
}

const lookup = (door: QuestionsDoor, id: string): Promise<QuestionRow | undefined> =>
  door.database.get<QuestionRow>(SELECT_QUESTION, id);

const unknownQuestion = (): Response => fail(404, "unknown_question", "No question has this id");

/** A row that cannot take an answer any more, as its HTTP refusal; undefined while it is open. */
function closedReason(row: QuestionRow, now: number): Response | undefined {
  if (row.status === "answered") {
    const answeredVia = viaOf(row.answered_via);
    return fail(409, "already_answered", "The question is already answered", answeredVia === undefined ? {} : { answeredVia });
  }
  if (row.status === "invalidated") return fail(409, "invalidated", "The task was cancelled or the question withdrawn");
  if (row.status === "expired" || row.expires_at <= now) return fail(410, "expired", "The question expired");
  return undefined;
}

async function answer(door: QuestionsDoor, request: Request): Promise<Response> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json"))
    return fail(415, "unsupported_media_type", "The body must be application/json");
  const text = await readBounded(request);
  if (text === undefined) return fail(413, "body_too_large", "The body is over 16 KiB");
  const submit = parseSubmit(text);
  if (submit === undefined) return fail(400, "invalid_body", "Expected id, revision, digest, schema choice.v1 and an integer optionIndex");
  const row = await lookup(door, submit.id);
  if (row === undefined) return unknownQuestion();
  const closed = closedReason(row, door.now());
  if (closed !== undefined) return closed;
  if (row.task_revision !== submit.revision) return fail(409, "stale_revision", "The question was updated");
  if (row.action_digest !== submit.digest) return fail(409, "digest_mismatch", "The question was updated");
  const option = questionOptions(row.input_redacted)[submit.optionIndex];
  if (option === undefined) return fail(422, "invalid_value", "optionIndex is outside the question's options");
  // Before the claim: a claim without a live executor handle ends in an uncertain delivery.
  if (!door.questions.canDeliver(row.task)) return fail(503, "executor_unavailable", "The executor is not running this task");
  const result = await door.questions.answer(row.id, option, row.task_revision, row.action_digest, "page");
  const after = await lookup(door, submit.id);
  if (result === "answered")
    return reply(200, { id: row.id, status: "answered", delivery: after?.ask_delivery ?? "ready" });
  if (result.rejected === "unknown" || after === undefined) return unknownQuestion();
  return closedReason(after, door.now()) ?? fail(409, "stale_revision", "The question was updated");
}

/** The status the page shows; it carries no option, answer text or conversation key. */
function statusOf(row: QuestionRow, now: number): object {
  const base = { id: row.id, revision: row.task_revision, deadlineAt: row.expires_at };
  if (row.status === "invalidated") return { ...base, status: "cancelled" };
  if (row.status === "expired" || (row.status === "pending" && row.expires_at <= now)) return { ...base, status: "expired" };
  if (row.status === "pending") return { ...base, status: "pending" };
  if (row.answered_via === "policy") return { ...base, status: "closed" };
  const answeredVia = viaOf(row.answered_via);
  return {
    ...base,
    status: "answered",
    ...(row.ask_delivery === null ? {} : { delivery: row.ask_delivery }),
    ...(answeredVia === undefined ? {} : { answeredVia }),
    ...(row.answered_at === null ? {} : { answeredAt: row.answered_at }),
  };
}

const PREFIX = "/api/questions/";

export async function handleQuestionsRequest(request: Request, url: URL, door: QuestionsDoor | undefined): Promise<Response> {
  const rest = url.pathname.slice(PREFIX.length);
  const wrongMethod = (allow: string): Response =>
    reply(405, { code: "method_not_allowed", message: `Use ${allow}` }, { allow });
  if (rest === "answer" && request.method !== "POST") return wrongMethod("POST");
  if (rest !== "answer" && request.method !== "GET") return wrongMethod("GET");
  if (door === undefined) return fail(503, "executor_unavailable", "Questions are unavailable");
  if (rest === "answer") return answer(door, request);
  let id: string;
  try {
    id = decodeURIComponent(rest);
  } catch {
    return unknownQuestion();
  }
  if (id === "" || id.includes("/")) return unknownQuestion();
  const row = await lookup(door, id);
  return row === undefined ? unknownQuestion() : reply(200, statusOf(row, door.now()));
}
