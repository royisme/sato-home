// A page send's `to` (k-bot-1) and its refusal (evo-a1): 1 to `TO_NAMES` names, each `butler` or a
// member of the thread, duplicates dropped in order. A refusal that is only about membership is JSON
// for a client that asks for it, so the page can mark the names and keep the draft; every other
// refusal, and every other client, gets the plain line.
//
// Callers: `conversations.ts`, in the send route. Tests reach it through `handleConversationsRequest`.

/** The butler and the 8 bots the page may write on a space's `members:` line (`MEMBERS_MAX` in `bots.ts`, k-everyone-1). */
const TO_NAMES = 9;

/** The one line that says why a `to` is refused; `notMember` holds the names when membership is the only fault. */
export type RefusedNames = { refused: string; notMember?: string[] };

/** A send's picked names, absent being no pick; otherwise the line that names the first bad one. */
export function pickedNames(value: unknown, members: string[]): { to?: string[] } | RefusedNames {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length < 1 || value.length > TO_NAMES) return { refused: `to is a list of 1 to ${TO_NAMES} names` };
  const outside = (name: unknown): boolean => typeof name !== "string" || (name !== "butler" && !members.includes(name));
  const names = value.filter((name): name is string => typeof name === "string");
  const bad = value.find(outside);
  if (bad !== undefined) {
    return {
      refused: `to names ${JSON.stringify(bad)}, which is neither butler nor a member of this thread`,
      // A wrong type in the list is a malformed send, never a membership refusal.
      ...(names.length === value.length ? { notMember: [...new Set(names.filter(outside))] } : {}),
    };
  }
  return { to: [...new Set(names)] };
}

/** True when `Accept` names `application/json` itself: a wildcard or no header asks for the plain line. */
const asksJson = (request: Request): boolean =>
  (request.headers.get("accept") ?? "").split(",").some((range) => range.split(";")[0]?.trim().toLowerCase() === "application/json");

/** The send's `400` for a refused `to`; a membership refusal varies by `Accept`. */
export function refusedNames(request: Request, { refused, notMember }: RefusedNames): Response {
  if (notMember === undefined) return new Response(refused, { status: 400 });
  const init = { status: 400, headers: { vary: "Accept" } };
  if (!asksJson(request)) return new Response(refused, init);
  return Response.json({ code: "not_member", names: notMember, message: refused }, init);
}
