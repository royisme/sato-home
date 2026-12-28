// The page server's `/input` route (k-input-1, k-taps-1): the loopback door for a program's input to `self`,
// behind the page's token and origin checks, which `gateway.ts` makes as it does for `/device/`. The
// handler holds no rule of its own: it validates the JSON boundary types and reads the door's answer.
// Callers: `gateway.ts`, tests.

import type { InputDoor } from "../../coordinator/input-door";

/** `POST /input` with `{ from: string, text: string, key?: string, settleMs?: number }`; `404` without a door or for other methods, `400` for malformed JSON. */
export async function handleInputRequest(request: Request, door: InputDoor | undefined): Promise<Response> {
  if (door === undefined) return new Response("no input door", { status: 404 });
  if (request.method !== "POST") return new Response("not found", { status: 404 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return new Response("bad request", { status: 400 });
  const { from, text, key, settleMs } = body as { from?: unknown; text?: unknown; key?: unknown; settleMs?: unknown };
  if (typeof from !== "string" || typeof text !== "string") return new Response("bad request", { status: 400 });
  if (key !== undefined && typeof key !== "string") return new Response("bad request", { status: 400 });
  if (settleMs !== undefined && typeof settleMs !== "number") return new Response("bad request", { status: 400 });
  const options = {
    ...(key === undefined ? {} : { key }),
    ...(settleMs === undefined ? {} : { settleMs }),
  };
  const answer = Object.keys(options).length === 0 ? await door.post(from, text) : await door.post(from, text, options);
  return Response.json(answer, { headers: { "cache-control": "no-store" } });
}
