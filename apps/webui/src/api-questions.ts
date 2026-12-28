// The page's calls for a task's single-choice question (evo-a2, dev guide 4.2): `POST /api/questions/answer`
// and `GET /api/questions/:id`, kept apart from `api.ts` and from the approval route, because a question's
// answer is an option and never allow or deny (K9). `answerQuestion` returns the status the card has to show
// as a union and rejects only when the gateway cannot be reached. `choiceOf` reads the optional `prompt`,
// `schema` and `options` of an attention row, so `AskingRequest` itself stays as `api.ts` defines it.
//
// Callers: `questionDeck.ts` (the calls) and `RoomCards.tsx` (`choiceOf`). A test passes a fake `fetch`.
import type { AskingRequest, ChatApiDeps } from "./api";
import { type Fields, isNumber, isObject, isString } from "./api-validate";

export type QuestionApiDeps = ChatApiDeps;

export type QuestionVia = "page" | "telegram" | "voice" | "chat";
export type QuestionDelivery = "ready" | "sending" | "recorded" | "uncertain" | "abandoned";

/** An open `choice.v1` question of an attention read: what the card shows and what the answer names. */
export type ChoiceQuestion = {
  id: string;
  conv: string | null;
  revision: number;
  digest: string;
  deadlineAt: number;
  prompt: string;
  options: string[];
};

/** The route's answer to one submit, by the HTTP status and code of the frozen table (dev guide 4.2). */
export type AnswerOutcome =
  | { kind: "answered"; delivery: QuestionDelivery }
  | { kind: "stale" }
  | { kind: "answered_elsewhere"; answeredVia?: QuestionVia }
  | { kind: "invalidated" }
  | { kind: "expired" }
  | { kind: "invalid_value"; message: string }
  | { kind: "unavailable"; message: string }
  | { kind: "refused"; status: number; message: string };

export type QuestionStatus = {
  id: string;
  revision: number;
  deadlineAt: number;
  status: "pending" | "answered" | "expired" | "cancelled" | "closed";
  delivery?: QuestionDelivery;
  answeredVia?: QuestionVia;
  answeredAt?: number;
};

const isVia = (value: unknown): value is QuestionVia =>
  value === "page" || value === "telegram" || value === "voice" || value === "chat";
const isDelivery = (value: unknown): value is QuestionDelivery =>
  value === "ready" || value === "sending" || value === "recorded" || value === "uncertain" || value === "abandoned";
const isStatusName = (value: unknown): value is QuestionStatus["status"] =>
  value === "pending" || value === "answered" || value === "expired" || value === "cancelled" || value === "closed";

/** The attention row as a `choice.v1` question, or undefined for an approval, a form or a row without its options. */
export function choiceOf(request: AskingRequest): ChoiceQuestion | undefined {
  const row: Fields = request;
  if (row.kind !== "question" || row.schema !== "choice.v1" || !isString(row.prompt)) return undefined;
  const options = row.options;
  if (!Array.isArray(options) || options.length === 0 || !options.every(isString)) return undefined;
  return {
    id: request.id,
    conv: request.conv,
    revision: request.revision,
    digest: request.digest,
    deadlineAt: request.deadlineAt,
    prompt: row.prompt,
    options,
  };
}

const url = (path: string, token: string): string => `/api/questions/${path}?token=${encodeURIComponent(token)}`;

/** The body of a refusal: the route's JSON `{ code, message }`, or the plain text of the gateway's own refusal. */
async function refusal(response: Response): Promise<{ code: string; message: string; answeredVia?: QuestionVia }> {
  const text = (await response.text()).trim();
  const fallback = text === "" ? `${response.status} ${response.statusText}`.trim() : text;
  try {
    const body = JSON.parse(text);
    if (!isObject(body) || !isString(body.message)) return { code: "", message: fallback };
    return {
      code: isString(body.code) ? body.code : "",
      message: body.message,
      ...(isVia(body.answeredVia) ? { answeredVia: body.answeredVia } : {}),
    };
  } catch {
    return { code: "", message: fallback };
  }
}

/** Submits one option by its index; rejects only when the gateway is unreachable or answers a body it should not. */
export async function answerQuestion(
  deps: QuestionApiDeps,
  question: Pick<ChoiceQuestion, "id" | "revision" | "digest">,
  optionIndex: number,
): Promise<AnswerOutcome> {
  const response = await deps.fetch(url("answer", deps.token()), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: question.id,
      revision: question.revision,
      digest: question.digest,
      schema: "choice.v1",
      optionIndex,
    }),
  });
  if (response.ok) {
    const body = await response.json();
    if (!isObject(body) || body.status !== "answered" || !isDelivery(body.delivery))
      throw new Error("unexpected answer from /api/questions/answer");
    return { kind: "answered", delivery: body.delivery };
  }
  const { code, message, answeredVia } = await refusal(response);
  if (response.status === 409 && (code === "stale_revision" || code === "digest_mismatch")) return { kind: "stale" };
  if (response.status === 409 && code === "already_answered")
    return { kind: "answered_elsewhere", ...(answeredVia === undefined ? {} : { answeredVia }) };
  if (response.status === 409 && code === "invalidated") return { kind: "invalidated" };
  if (response.status === 410) return { kind: "expired" };
  if (response.status === 422) return { kind: "invalid_value", message };
  if (response.status === 503) return { kind: "unavailable", message };
  return { kind: "refused", status: response.status, message };
}

/** The question's status, or null when the gateway knows no such question; rejects when it cannot be read. */
export async function readQuestionStatus(deps: QuestionApiDeps, id: string): Promise<QuestionStatus | null> {
  const response = await deps.fetch(url(encodeURIComponent(id), deps.token()));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error((await refusal(response)).message);
  const body = await response.json();
  if (
    !isObject(body) ||
    !isString(body.id) ||
    !isNumber(body.revision) ||
    !isNumber(body.deadlineAt) ||
    !isStatusName(body.status) ||
    !(body.delivery === undefined || isDelivery(body.delivery)) ||
    !(body.answeredVia === undefined || isVia(body.answeredVia)) ||
    !(body.answeredAt === undefined || isNumber(body.answeredAt))
  )
    throw new Error("unexpected answer from /api/questions");
  return {
    id: body.id,
    revision: body.revision,
    deadlineAt: body.deadlineAt,
    status: body.status,
    ...(isDelivery(body.delivery) ? { delivery: body.delivery } : {}),
    ...(isVia(body.answeredVia) ? { answeredVia: body.answeredVia } : {}),
    ...(isNumber(body.answeredAt) ? { answeredAt: body.answeredAt } : {}),
  };
}
