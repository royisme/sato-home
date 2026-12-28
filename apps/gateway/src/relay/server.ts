// The blind relay: pairs one host and one client per room after a constant-time token check and forwards their
// opaque frames unchanged. It holds no private key and never decrypts anything.
import { createHash, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import type { RelayRole } from "./crypto.ts";

export type InspectedFrame = { room: string; from: RelayRole; data: string | Uint8Array };

export type RelayServerOptions = {
  port?: number;
  host?: string;
  maxFrameBytes?: number;
  /** Pairing token per room id; a room with no token cannot be joined. */
  tokens: Record<string, string>;
  /** Sees every frame the relay forwards (a test hook for the zero-trust proof). */
  onInspect?: (frame: InspectedFrame) => void;
};

export type RelayServer = { port: number; url: string; stop(): Promise<void> };

type SocketData = { room: string; role: RelayRole };
type Room = { host?: ServerWebSocket<SocketData>; client?: ServerWebSocket<SocketData>; reserved: Set<RelayRole> };

const ROOM_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TOO_BIG = 1009;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Compares through fixed-length digests, so neither the content nor the length leaks through timing. */
function tokenMatches(expected: string | undefined, given: string): boolean {
  const ok = timingSafeEqual(digest(expected ?? ""), digest(given));
  return ok && expected !== undefined && expected.length > 0;
}

function frameBytes(data: string | Uint8Array): number {
  return typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
}

export function startRelayServer(options: RelayServerOptions): RelayServer {
  const { port = 0, host = "127.0.0.1", maxFrameBytes = 256 * 1024, tokens, onInspect } = options;
  const rooms = new Map<string, Room>();
  const sockets = new Set<ServerWebSocket<SocketData>>();

  const release = (room: string, role: RelayRole, ws?: ServerWebSocket<SocketData>) => {
    const entry = rooms.get(room);
    if (!entry) return;
    if (!ws || entry[role] === ws) {
      entry[role] = undefined;
      entry.reserved.delete(role);
    }
    if (entry.reserved.size === 0) rooms.delete(room);
  };

  const server = Bun.serve<SocketData>({
    port,
    hostname: host,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname !== "/relay") return new Response("not found", { status: 404 });
      const room = url.searchParams.get("room") ?? "";
      const role = url.searchParams.get("role");
      const token = url.searchParams.get("token") ?? "";
      if (!ROOM_ID.test(room) || (role !== "host" && role !== "client")) {
        return new Response("bad request", { status: 400 });
      }
      if (!tokenMatches(Object.hasOwn(tokens, room) ? tokens[room] : undefined, token)) {
        return new Response("forbidden", { status: 403 });
      }
      const entry = rooms.get(room) ?? { reserved: new Set<RelayRole>() };
      if (entry.reserved.has(role)) return new Response("role taken", { status: 409 });
      entry.reserved.add(role);
      rooms.set(room, entry);
      if (srv.upgrade(req, { data: { room, role } })) return undefined;
      release(room, role);
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      maxPayloadLength: maxFrameBytes,
      open(ws) {
        sockets.add(ws);
        const entry = rooms.get(ws.data.room);
        if (entry) entry[ws.data.role] = ws;
      },
      message(ws, message) {
        const data = typeof message === "string" ? message : new Uint8Array(message);
        if (frameBytes(data) > maxFrameBytes) {
          ws.close(TOO_BIG, "frame too large");
          return;
        }
        const entry = rooms.get(ws.data.room);
        const peer = entry?.[ws.data.role === "host" ? "client" : "host"];
        // No peer yet: the frame is dropped; the peers' handshake repeats its hello when the other side joins.
        if (!peer) return;
        onInspect?.({ room: ws.data.room, from: ws.data.role, data });
        peer.send(data);
      },
      close(ws) {
        sockets.delete(ws);
        release(ws.data.room, ws.data.role, ws);
      },
    },
  });

  const boundPort = server.port ?? port;
  return {
    port: boundPort,
    url: `ws://${host}:${boundPort}/relay`,
    async stop() {
      for (const ws of sockets) ws.close(1001, "relay stopping");
      sockets.clear();
      rooms.clear();
      await server.stop(true);
    },
  };
}
