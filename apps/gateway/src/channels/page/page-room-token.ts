// Page room token minting (k-lkpage-1): issues short-lived LiveKit room tokens for the web
// page (`room: "page"`, `page-<uuid>`). Separate from `device-server.ts` so the page server can
// issue tokens whenever LiveKit env is configured, even with `HOMEAGENT_DEVICE_HOST` unset.
//
// Callers: `channels/page/gateway.ts` (`GET /voice/token`) and `channels/page/gateway.test.ts`.

import { AccessToken } from "livekit-server-sdk";
import { randomUUID } from "node:crypto";

export type LivekitEnv = Partial<
  Record<"LIVEKIT_URL" | "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET", string>
>;

const VOICE_ROOM = "page";
/** Page room tokens expire in one hour (seconds). */
const VOICE_TOKEN_TTL_SECONDS = 60 * 60;

/** Mint `{ url, token }` for room `page`, or return 503 when any LiveKit variable is absent. */
export async function pageRoomToken(env: LivekitEnv): Promise<Response> {
  const url = env.LIVEKIT_URL?.trim() ?? "";
  const apiKey = env.LIVEKIT_API_KEY?.trim() ?? "";
  const apiSecret = env.LIVEKIT_API_SECRET?.trim() ?? "";
  if (url === "" || apiKey === "" || apiSecret === "") {
    return new Response("voice room not configured", { status: 503 });
  }
  const grant = new AccessToken(apiKey, apiSecret, {
    identity: `page-${randomUUID()}`,
    ttl: VOICE_TOKEN_TTL_SECONDS,
  });
  grant.addGrant({
    roomJoin: true,
    room: VOICE_ROOM,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });
  return Response.json(
    { url, token: await grant.toJwt() },
    { headers: { "cache-control": "no-store" } },
  );
}
