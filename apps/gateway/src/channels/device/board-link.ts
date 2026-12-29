// Board TLS WebSocket link relay into the `device` LiveKit room (k-boardlink-1, docs/arch/channels.md 15.1).
// Owns token minting for `board-<device>`, one-link-per-device replacement ordering, bidirectional 20 ms
// PCM16 forwarding, topic-agnostic data forwarding, room RPC forwarding, and room lifecycle teardown.
//
// Callers: `channels/page/device-server.ts`, tests. Tests inject a fake `BoardLinkRoomFactory` seam and
// optional `now` / `onStage` without starting a LiveKit server.

import {
  AudioFrame,
  RpcError,
  type RpcInvocationData,
} from "@livekit/rtc-node";
import { AccessToken } from "livekit-server-sdk";
import { createStageLog, type Stage } from "../../ops/log";
import { errMessage, WAKE_RPC_METHOD } from "../voice/room-reports";
import { AGENT_IDENTITY, STOP_TIMEOUT_MS, withTimeout } from "../voice/session";
import { createRtcBoardLinkRoom } from "./board-link-room";
import { CALL_RPC, TOOLS_RPC } from "./device-board";
import type { BoardAsk } from "./device-board";
import { isWakeVerifyFrame, parseWakeVerifyFrame, type WakeVerifier } from "./wake-verify";

export { createRtcBoardLinkRoom };

/** LiveKit room name shared by all paired boards and the device agent. */
export const VOICE_ROOM = "device";
/** Lifetime in seconds for a minted board room JWT. */
const VOICE_TOKEN_TTL_SECONDS = 24 * 60 * 60;
/** Board audio format: 16 kHz mono PCM16, 20 ms (320 samples / 640 bytes) per frame. */
const BOARD_SAMPLE_RATE = 16000;
const BOARD_CHANNELS = 1;
const BOARD_FRAME_MS = 20;
const BOARD_FRAME_SAMPLES = (BOARD_SAMPLE_RATE * BOARD_FRAME_MS) / 1000;
const BOARD_FRAME_BYTES = BOARD_FRAME_SAMPLES * 2;
/** Close codes: 1000 replacement, 1001 gateway stopping, 1011 room failure/disconnect/agent leave. */
const CLOSE_NORMAL = 1000;
const CLOSE_GOING_AWAY = 1001;
const CLOSE_UNEXPECTED = 1011;
/** Room RPC methods forwarded from the `device` room to the board over the link. */
const FORWARDED_RPC_METHODS = [TOOLS_RPC, CALL_RPC, WAKE_RPC_METHOD] as const;

const utf8Decode = new TextDecoder();
const utf8Encode = new TextEncoder();

export type BoardLivekitConfig = { livekitUrl?: string; livekitApiKey?: string; livekitApiSecret?: string };
export type BoardLivekitCredentials = { url: string; apiKey: string; apiSecret: string };
export type BoardLinkSocket = { send(data: string | Uint8Array): unknown; close(code?: number, reason?: string): void };
export type BoardLinkAudioSource = { captureFrame(frame: AudioFrame): Promise<void>; close?(): Promise<void> };
export type BoardLinkAudioTrack = {
  openStream(options: { sampleRate: number; numChannels: number; frameSizeMs: number }): ReadableStream<AudioFrame>;
};
export type BoardLinkRoom = {
  connect(url: string, token: string, options: { autoSubscribe: boolean }): Promise<void>;
  disconnect(): Promise<void>;
  publishMicrophone(): Promise<BoardLinkAudioSource>;
  publishData(data: Uint8Array, options: { reliable: boolean; topic: string }): Promise<void>;
  registerRpcMethod(method: string, handler: (data: RpcInvocationData) => Promise<string>): void;
  onTrackSubscribed(listener: (track: BoardLinkAudioTrack, participant: { identity: string }) => void): void;
  onTrackUnsubscribed(listener: (track: BoardLinkAudioTrack, participant: { identity: string }) => void): void;
  onDataReceived(listener: (payload: Uint8Array, participant?: { identity: string }, topic?: string) => void): void;
  onParticipantDisconnected(listener: (participant: { identity: string }) => void): void;
  onDisconnected(listener: () => void): void;
};
export type BoardLinkRoomFactory = () => BoardLinkRoom;
export type BoardLinkHubOptions = {
  credentials: () => BoardLivekitCredentials | null;
  createRoom?: BoardLinkRoomFactory;
  now?: () => number;
  onStage?: Stage;
  /** Told once per link, after it sent ready; ask goes over that link and rejects once it closed (d-toolsready-1). */
  onReady?: (device: string, ask: BoardAsk) => void;
  /** Optional second-stage local wake-word verifier for board `WKV1` binary frames. */
  verifyWake?: WakeVerifier;
};
export type BoardLinkHub = {
  open(socket: BoardLinkSocket, device: string): void;
  message(socket: BoardLinkSocket, message: string | Uint8Array | ArrayBuffer): void;
  close(socket: BoardLinkSocket, code: number, reason: string): void;
  /** The devices whose relay sent `ready`. */
  linked(): string[];
  /** One call of the gateway's own to a linked board (k-otapath-1); rejects when the device has no relay. */
  call(device: string, method: string, payload: string, timeoutMs: number): Promise<string>;
  /** Close every active link with 1001 and await every relay leaving its room (up to 1 s). */
  closeAll(): Promise<void>;
};

type ParsedBoardText =
  | { type: "data"; topic: string; payload: string }
  | { type: "rpc_reply"; id: number; payload: string }
  | { type: "rpc_reply"; id: number; error: string };
type PendingRpc = { resolve: (payload: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
type RelayHandle = {
  device: string;
  start(waitForPrevious?: Promise<void>): void;
  call(method: string, payload: string, timeoutMs: number): Promise<string>;
  ready(): boolean;
  onMessage(message: string | Uint8Array | ArrayBuffer): void;
  teardown(code: number, reason: string, closeSocket: boolean): Promise<void>;
};

/** Read trimmed LiveKit credentials or return null when any required field is empty. */
export function readBoardLivekitCredentials(config: BoardLivekitConfig): BoardLivekitCredentials | null {
  const url = config.livekitUrl?.trim() ?? "";
  const apiKey = config.livekitApiKey?.trim() ?? "";
  const apiSecret = config.livekitApiSecret?.trim() ?? "";
  if (url === "" || apiKey === "" || apiSecret === "") return null;
  return { url, apiKey, apiSecret };
}

/** Mint a LiveKit JWT for `board-<deviceName>` with join, publish, and subscribe grants in room `device`. */
export async function mintBoardToken(
  creds: BoardLivekitCredentials,
  deviceName: string,
): Promise<{ url: string; token: string }> {
  const grant = new AccessToken(creds.apiKey, creds.apiSecret, {
    identity: `board-${deviceName}`,
    ttl: VOICE_TOKEN_TTL_SECONDS,
  });
  grant.addGrant({ roomJoin: true, room: VOICE_ROOM, canPublish: true, canSubscribe: true });
  return { url: creds.url, token: await grant.toJwt() };
}

function parseBoardText(raw: string): ParsedBoardText | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.type === "data") {
    return typeof obj.topic === "string" && typeof obj.payload === "string"
      ? { type: "data", topic: obj.topic, payload: obj.payload }
      : null;
  }
  if (obj.type === "rpc_reply" && typeof obj.id === "number" && Number.isInteger(obj.id)) {
    if (typeof obj.payload === "string") return { type: "rpc_reply", id: obj.id, payload: obj.payload };
    if (typeof obj.error === "string") return { type: "rpc_reply", id: obj.id, error: obj.error };
  }
  return null;
}

function createRelay(
  device: string,
  socket: BoardLinkSocket,
  deps: Required<Pick<BoardLinkHubOptions, "credentials" | "createRoom" | "now" | "onStage" | "onReady">> &
    Pick<BoardLinkHubOptions, "verifyWake">,
  onDetached: (relay: RelayHandle) => void,
): RelayHandle {
  const openedAt = deps.now();
  let room: BoardLinkRoom | undefined;
  let source: BoardLinkAudioSource | undefined;
  let activeTrack: BoardLinkAudioTrack | undefined;
  let deferredTrack: BoardLinkAudioTrack | undefined;
  let activeReader: ReadableStreamDefaultReader<AudioFrame> | undefined;
  let readySent = false;
  let badFrameLogged = false;
  let closed = false;
  let closeLogged = false;
  let rpcSeq = 0;
  let upChain: Promise<void> = Promise.resolve();
  let connectPromise: Promise<void> | undefined;
  let publishPromise: Promise<BoardLinkAudioSource> | undefined;
  let roomConnected = false;
  let leavePromise: Promise<void> | undefined;
  const pendingRpcs = new Map<number, PendingRpc>();

  deps.onStage("board_link_open", { device });

  const safeSend = (data: string | Uint8Array) => {
    if (closed) return;
    try {
      socket.send(data);
    } catch {
      // Closed socket triggers the WebSocket close handler.
    }
  };

  const stopDownlink = () => {
    const reader = activeReader;
    activeReader = undefined;
    activeTrack = undefined;
    if (reader !== undefined) void reader.cancel().catch(() => {});
  };

  const startDownlink = (track: BoardLinkAudioTrack) => {
    stopDownlink();
    activeTrack = track;
    const reader = track
      .openStream({ sampleRate: BOARD_SAMPLE_RATE, numChannels: BOARD_CHANNELS, frameSizeMs: BOARD_FRAME_MS })
      .getReader();
    activeReader = reader;
    void (async () => {
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done || closed || activeTrack !== track) break;
          const d = next.value.data;
          safeSend(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
        }
      } catch {
        // Track teardown or room close ends the stream; teardown handles cleanup.
      } finally {
        if (activeReader === reader) {
          activeReader = undefined;
          activeTrack = undefined;
        }
      }
    })();
  };

  const leaveRoom = (): Promise<void> => {
    if (leavePromise !== undefined) return leavePromise;
    leavePromise = (async () => {
      if (connectPromise !== undefined) {
        try {
          await connectPromise;
        } catch { /* connect failed, nothing in the room to disconnect */ }
        connectPromise = undefined;
      }
      if (publishPromise !== undefined) {
        try {
          source = await publishPromise;
        } catch { /* publish failed, no microphone source to close */ }
        publishPromise = undefined;
      }
      await upChain;
      const activeSource = source;
      const activeRoom = room;
      source = undefined;
      room = undefined;
      try {
        await activeSource?.close?.();
      } catch { /* best-effort source cleanup on room leave */ }
      if (roomConnected && activeRoom !== undefined) {
        roomConnected = false;
        try {
          await activeRoom.disconnect();
        } catch { /* best-effort disconnect when the room already closed */ }
      }
    })();
    return leavePromise;
  };

  const call = (method: string, payload: string, timeoutMs: number): Promise<string> => {
    if (closed) {
      return Promise.reject(new RpcError(RpcError.ErrorCode.RECIPIENT_DISCONNECTED, "board link closed"));
    }
    const id = ++rpcSeq;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingRpcs.delete(id)) reject(new RpcError(RpcError.ErrorCode.RESPONSE_TIMEOUT, "rpc timeout"));
      }, timeoutMs);
      pendingRpcs.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ type: "rpc", id, method, payload }));
      } catch {
        clearTimeout(timer);
        pendingRpcs.delete(id);
        reject(new RpcError(RpcError.ErrorCode.SEND_FAILED, "board link send failed"));
      }
    });
  };

  const relay: RelayHandle = {
    device,
    call,
    ready: () => readySent,
    teardown(code, reason, closeSocket) {
      const wasClosed = closed;
      closed = true;
      if (!closeLogged) {
        closeLogged = true;
        deps.onStage("board_link_closed", { device, code, reason, ms: deps.now() - openedAt });
      }
      for (const pending of pendingRpcs.values()) {
        clearTimeout(pending.timer);
        pending.reject(new RpcError(RpcError.ErrorCode.RECIPIENT_DISCONNECTED, "board link closed"));
      }
      pendingRpcs.clear();
      deferredTrack = undefined;
      stopDownlink();
      onDetached(relay);
      if (closeSocket && !wasClosed) {
        try { socket.close(code, reason); } catch { /* socket may already be closed by peer */ }
      }
      return leaveRoom();
    },
    start(waitForPrevious) {
      void (async () => {
        if (waitForPrevious !== undefined) await waitForPrevious;
        if (closed) return;
        const creds = deps.credentials();
        if (creds === null) {
          deps.onStage("board_link_failed", { device, step: "connect", message: "voice room not configured" });
          await relay.teardown(CLOSE_UNEXPECTED, "not configured", true);
          return;
        }
        const created = deps.createRoom();
        room = created;
        created.onTrackSubscribed((track, participant) => {
          if (closed || participant.identity !== AGENT_IDENTITY) return;
          if (!readySent) { deferredTrack = track; return; }
          startDownlink(track);
        });
        created.onTrackUnsubscribed((track, participant) => {
          if (participant.identity !== AGENT_IDENTITY) return;
          if (track === deferredTrack) deferredTrack = undefined;
          if (track === activeTrack) stopDownlink();
        });
        created.onDataReceived((payload, participant, topic) => {
          if (closed || participant?.identity !== AGENT_IDENTITY) return;
          safeSend(JSON.stringify({ type: "data", topic: topic ?? "", payload: utf8Decode.decode(payload) }));
        });
        created.onParticipantDisconnected((participant) => {
          if (!closed && participant.identity === AGENT_IDENTITY) void relay.teardown(CLOSE_UNEXPECTED, "agent left", true);
        });
        created.onDisconnected(() => {
          if (!closed) void relay.teardown(CLOSE_UNEXPECTED, "room disconnected", true);
        });

        let step: "connect" | "publish" = "connect";
        try {
          const { url, token } = await mintBoardToken(creds, device);
          if (closed) { await leaveRoom(); return; }
          const pendingConnect = created.connect(url, token, { autoSubscribe: true }).then(() => {
            roomConnected = true;
          });
          connectPromise = pendingConnect;
          await pendingConnect;
          connectPromise = undefined;
          if (closed) { await leaveRoom(); return; }
          for (const method of FORWARDED_RPC_METHODS) created.registerRpcMethod(method, (data) => call(method, data.payload, data.responseTimeout));
          step = "publish";
          const pendingPublish = created.publishMicrophone();
          publishPromise = pendingPublish;
          source = await pendingPublish;
          publishPromise = undefined;
          if (closed) { await leaveRoom(); return; }
          readySent = true;
          safeSend(JSON.stringify({ type: "ready" }));
          deps.onStage("board_link_ready", { device, ms: deps.now() - openedAt });
          deps.onReady(device, call);
          if (deferredTrack !== undefined) {
            const track = deferredTrack;
            deferredTrack = undefined;
            startDownlink(track);
          }
        } catch (error) {
          if (closed) { await leaveRoom(); return; }
          deps.onStage("board_link_failed", { device, step, message: errMessage(error) });
          await relay.teardown(CLOSE_UNEXPECTED, `${step} failed`, true);
        }
      })();
    },
    onMessage(message) {
      if (closed) return;
      if (typeof message !== "string") {
        const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
        if (isWakeVerifyFrame(bytes)) {
          const parsed = parseWakeVerifyFrame(bytes);
          if (parsed === null) {
            deps.onStage("wake_verify_bad_frame", { device, bytes: bytes.byteLength });
            return;
          }
          let peak = 0;
          for (let i = 0; i < parsed.pcm.length; i += 1) {
            const abs = Math.abs(parsed.pcm[i]);
            if (abs > peak) peak = abs;
          }
          const result = deps.verifyWake?.verify(parsed.pcm) ?? { accept: true, keyword: "", ms: 0, bypass: true };
          deps.onStage("wake_verify", {
            device,
            id: parsed.id,
            accept: result.accept ? 1 : 0,
            bypass: result.bypass ? 1 : 0,
            ms: result.ms,
            samples: parsed.pcm.length,
            peak,
          });
          safeSend(JSON.stringify({ type: "wake_verify_result", id: parsed.id, accept: result.accept }));
          return;
        }
        if (bytes.byteLength !== BOARD_FRAME_BYTES) {
          if (!badFrameLogged) {
            badFrameLogged = true;
            deps.onStage("board_link_bad_frame", { device, bytes: bytes.byteLength });
          }
          return;
        }
        const copy = new Uint8Array(BOARD_FRAME_BYTES);
        copy.set(bytes);
        const frame = new AudioFrame(new Int16Array(copy.buffer), BOARD_SAMPLE_RATE, BOARD_CHANNELS, BOARD_FRAME_SAMPLES);
        upChain = upChain
          .then(async () => {
            if (!closed && source !== undefined) await source.captureFrame(frame);
          })
          .catch(() => {
            // Capture errors on a closing source are ignored; disconnect ends the link.
          });
        return;
      }
      const parsed = parseBoardText(message);
      if (parsed === null) return;
      if (parsed.type === "data") {
        if (room !== undefined) {
          void room.publishData(utf8Encode.encode(parsed.payload), { reliable: true, topic: parsed.topic }).catch(() => {});
        }
        return;
      }
      const pending = pendingRpcs.get(parsed.id);
      if (pending === undefined) return;
      clearTimeout(pending.timer);
      pendingRpcs.delete(parsed.id);
      if ("payload" in parsed) {
        pending.resolve(parsed.payload);
        return;
      }
      pending.reject(new RpcError(RpcError.ErrorCode.APPLICATION_ERROR, parsed.error));
    },
  };
  return relay;
}

/** Manage one active board link per device name, serializing replacement across room leave. */
export function createBoardLinkHub(options: BoardLinkHubOptions): BoardLinkHub {
  const deps = {
    credentials: options.credentials,
    createRoom: options.createRoom ?? createRtcBoardLinkRoom,
    now: options.now ?? Date.now,
    onStage: options.onStage ?? createStageLog("channels/device/board-link.ts"),
    onReady: options.onReady ?? (() => {}),
    verifyWake: options.verifyWake,
  };
  const byDevice = new Map<string, RelayHandle>();
  const bySocket = new WeakMap<BoardLinkSocket, RelayHandle>();
  const leaving = new Set<Promise<void>>();
  const trackLeave = (promise: Promise<void>): Promise<void> => {
    leaving.add(promise);
    void promise.finally(() => leaving.delete(promise));
    return promise;
  };
  const detach = (relay: RelayHandle) => {
    if (byDevice.get(relay.device) === relay) byDevice.delete(relay.device);
  };
  return {
    open(socket, device) {
      const previous = byDevice.get(device);
      const waitForPrevious =
        previous === undefined ? undefined : trackLeave(previous.teardown(CLOSE_NORMAL, "replaced", true));
      const relay = createRelay(device, socket, deps, detach);
      byDevice.set(device, relay);
      bySocket.set(socket, relay);
      relay.start(waitForPrevious);
    },
    message(socket, message) {
      bySocket.get(socket)?.onMessage(message);
    },
    close(socket, code, reason) {
      const relay = bySocket.get(socket);
      if (relay === undefined) return;
      bySocket.delete(socket);
      trackLeave(relay.teardown(code, reason, false));
    },
    linked() {
      return Array.from(byDevice.values()).filter((relay) => relay.ready()).map((relay) => relay.device);
    },
    call(device, method, payload, timeoutMs) {
      const relay = byDevice.get(device);
      if (relay === undefined) {
        return Promise.reject(new RpcError(RpcError.ErrorCode.RECIPIENT_DISCONNECTED, "board link closed"));
      }
      return relay.call(method, payload, timeoutMs);
    },
    async closeAll() {
      const closes = Array.from(byDevice.values()).map((relay) =>
        trackLeave(relay.teardown(CLOSE_GOING_AWAY, "gateway stopping", true)),
      );
      await withTimeout(Promise.all([...closes, ...leaving]), STOP_TIMEOUT_MS);
    },
  };
}
