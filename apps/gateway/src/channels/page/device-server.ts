// The LAN device listener (s-dev-1, k-boardlink-1, k-boardlink-2, k-otapath-1): a second Bun.serve beside the
// page's that serves only `GET /device/link` (the board's TLS WebSocket bridged into room `device`) and
// `GET /device/image/<id>` (the firmware image of a running update, docs/arch/channels.md 15.1).
//
// Callers: `channels/page/gateway.ts`, tests. Tests may inject `createBoardRoom`, `now`, and `onStage`.

import type { Stage } from "../../ops/log";
import { createFailureLimiter } from "../../voice/failure-limiter";
import { createBoardUpdate, type BoardUpdate } from "../device/board-update";
import type { BoardAsk } from "../device/device-board";
import {
  createBoardLinkHub,
  readBoardLivekitCredentials,
  type BoardLinkRoomFactory,
} from "../device/board-link";
import type { WakeVerifier } from "../device/wake-verify";

export type DeviceOptions = {
  host: string;
  port: number;
  tls?: { cert: string; key: string };
  /** The name of the paired device the token belongs to, or null. */
  authenticate(token: string): string | null;
  livekitUrl?: string;
  livekitApiKey?: string;
  livekitApiSecret?: string;
  /** The failed-auth limiter's clock; the tests pass a fake. */
  now?: () => number;
  /** Seam for tests to replace `@livekit/rtc-node` rooms behind `/device/link`. */
  createBoardRoom?: BoardLinkRoomFactory;
  /** Stage logger seam for tests. */
  onStage?: Stage;
  /** Told once per board link after it sent ready; `ask` goes over that link (d-toolsready-1). */
  onLinkReady?(device: string, ask: BoardAsk): void;
  /** Optional local second-stage wake verifier for board `WKV1` pre-roll frames. */
  verifyWake?: WakeVerifier;
};

type DeviceSocketData = { device: string };

/** Idle timeout in seconds before the gateway closes a quiet board link (channels.md 15.1). */
const LINK_IDLE_TIMEOUT_SECONDS = 15;

/** Backpressure limit in bytes (~8 s of 16 kHz mono PCM16) before closing a stalled board link. */
const LINK_BACKPRESSURE_LIMIT_BYTES = 262144;

/** Maximum WebSocket frame payload length accepted on `/device/link` (covers 2-3 s PCM16 wake-verify frames). */
const LINK_MAX_PAYLOAD_BYTES = 131072;

export type DeviceServer = {
  port: number;
  /** The update of the board's firmware: `send` for the loopback route, `image` for `/device/image/<id>`. */
  update: BoardUpdate;
  stop(closeActiveConnections?: boolean): Promise<void>;
};

/** `GET /device/image/<id>`: the id is 64 lower-case hex digits. */
const IMAGE_PATH = /^\/device\/image\/([0-9a-f]{64})$/;

/**
 * The device listener: `GET /device/link` and `GET /device/image/<id>` only (every other path,
 * including `/device`, is a 404, so no page, no config, no health). A refusal is the same `401`
 * whichever part failed; a limited address gets `429`.
 */
export function startDeviceServer(device: DeviceOptions): DeviceServer {
  const limiter = createFailureLimiter(device.now);
  const hub = createBoardLinkHub({
    credentials: () => readBoardLivekitCredentials(device),
    createRoom: device.createBoardRoom,
    now: device.now,
    onStage: device.onStage,
    onReady: device.onLinkReady,
    verifyWake: device.verifyWake,
  });
  const update = createBoardUpdate({ hub, onStage: device.onStage });

  const server = Bun.serve<DeviceSocketData>({
    port: device.port,
    hostname: device.host,
    ...(device.tls === undefined ? {} : { tls: device.tls }),
    async fetch(request, serve) {
      const path = new URL(request.url).pathname;
      const imageId = IMAGE_PATH.exec(path)?.[1];
      if (request.method !== "GET" || (path !== "/device/link" && imageId === undefined)) {
        return new Response("not found", { status: 404 });
      }
      const address = serve.requestIP(request)?.address ?? "unknown";
      if (limiter.blocked(address)) return new Response("too many attempts", { status: 429 });
      const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
      const name = token === undefined ? null : device.authenticate(token);
      if (name === null) {
        limiter.fail(address);
        return new Response("unauthorized", { status: 401 });
      }
      if (imageId !== undefined) {
        const bytes = update.image(name, imageId);
        if (bytes === undefined) return new Response("not found", { status: 404 });
        return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
      }
      if (readBoardLivekitCredentials(device) === null) {
        return new Response("voice room not configured", { status: 503 });
      }
      if (serve.upgrade(request, { data: { device: name } })) return undefined;
      return new Response("websocket upgrade required", { status: 400 });
    },
    websocket: {
      idleTimeout: LINK_IDLE_TIMEOUT_SECONDS,
      backpressureLimit: LINK_BACKPRESSURE_LIMIT_BYTES,
      closeOnBackpressureLimit: true,
      maxPayloadLength: LINK_MAX_PAYLOAD_BYTES,
      open(ws) {
        hub.open(ws, ws.data.device);
      },
      message(ws, message) {
        hub.message(ws, message);
      },
      close(ws, code, reason) {
        hub.close(ws, code, reason);
      },
    },
  });

  return {
    port: server.port!,
    update,
    async stop(closeActiveConnections?: boolean) {
      await hub.closeAll();
      await server.stop(closeActiveConnections);
    },
  };
}
