// The page server's `/device/` routes (k-devctl-1): the loopback door to the device tools, behind
// the page's token and origin checks, which `gateway.ts` makes as it does for `/voice/token`. The
// handler holds no rule of its own: it reads the door's answer. Callers: `gateway.ts`, tests.

import type { DeviceDoor } from "../device/device-door";

/** Any body of `POST /device/call` that is not `{ name: string, input?: object }`. */
const badBody = (body: unknown): boolean => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return true;
  const parsed = body as { name?: unknown; input?: unknown };
  return typeof parsed.name !== "string" || (parsed.input !== undefined && (typeof parsed.input !== "object" || parsed.input === null || Array.isArray(parsed.input)));
};

/**
 * One `/device/...` request, after the token and origin checks: `404` without a door, the list on
 * `GET /device/tools`, one call on `POST /device/call`, `404` for anything else under `/device/`.
 */
export async function handleDeviceRequest(request: Request, door: DeviceDoor | undefined): Promise<Response> {
  if (door === undefined) return new Response("no device channel", { status: 404 });
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/device/tools") {
    return Response.json(door.list(), { headers: { "cache-control": "no-store" } });
  }
  if (request.method === "POST" && url.pathname === "/device/call") {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = undefined; // not JSON: the same answer as every other body that is not the form
    }
    if (badBody(body)) return new Response("bad request", { status: 400 });
    const parsed = body as { name: string; input?: object };
    return Response.json(await door.call(parsed.name, parsed.input ?? {}), { headers: { "cache-control": "no-store" } });
  }
  return new Response("not found", { status: 404 });
}
