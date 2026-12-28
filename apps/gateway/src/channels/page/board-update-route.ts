// `POST /board/update` on the page server's loopback port (k-otapath-1, docs/arch/channels.md 15.1): the
// lead's flash tool posts a firmware image here and waits for the board's answer. It is the flash tool's
// route and not the device door; `gateway.ts` makes the token and origin checks before it.
//
// Callers: `channels/page/gateway.ts`, `board-update-route.test.ts`.

import type { Server } from "bun";
import type { BoardUpdate } from "../device/board-update";

/** The idle limit in seconds for this request: above the 90 s wait for the board (Bun's default is 10 s). */
const IDLE_TIMEOUT_SECONDS = 120;

export async function handleBoardUpdate(request: Request, server: Pick<Server<Record<string, never>>, "timeout">, update: BoardUpdate | undefined): Promise<Response> {
  if (request.method !== "POST") return new Response("not found", { status: 404 });
  if (update === undefined) return new Response("no device listener", { status: 503 });
  server.timeout(request, IDLE_TIMEOUT_SECONDS);
  const answer = await update.send(new Uint8Array(await request.arrayBuffer()));
  return Response.json(answer.body, { status: answer.status, headers: { "cache-control": "no-store" } });
}
