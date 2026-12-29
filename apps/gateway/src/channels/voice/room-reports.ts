// What a LiveKit voice room's session and clients report to the coordinator (k-lkpage-1, split from
// session.ts): speaking state transitions, interrupted assistant transcripts, client presence and wake
// phrase RPC, standby reports (a board's `agent` standby held until the room's sends are quiet, k-boardstandby-1),
// `ha.speech` marks (`on` for new speech, `resume` for speech the output paused and resumed, k-boardstandby-1), and
// `ha.listen`, whose payload says what opened the board's microphone (d-listencause-1).
//
// Callers: `channels/voice/session.ts`. Tests drive `bindReports` directly with fake `ReportSession`
// and `ReportRoom` emitters without a LiveKit server.

import { RoomEvent } from "@livekit/rtc-node";
import type { StandbyCause } from "../../coordinator/delivery";
import type { Intake } from "../../coordinator/intake";
import type { Journal } from "../../coordinator/journal";
import type { Stage } from "../../ops/log";
import type { SendWatch } from "./agent-standby";
import { heardPart, type SpeechRate } from "./heard-part";
import { REPLY_TO_EXTRA, type VoiceRoom } from "./home-llm";
import type { SpeechFinish } from "./media-output";

type RoomSpec = {
  prefix: string;
  joinStage: "board_joined" | "page_joined";
  leaveStage: "board_left" | "page_left";
  boardOnly: boolean;
};

const ROOM_SPECS: Record<VoiceRoom, RoomSpec> = {
  device: { prefix: "board-", joinStage: "board_joined", leaveStage: "board_left", boardOnly: true },
  page: { prefix: "page-", joinStage: "page_joined", leaveStage: "page_left", boardOnly: false },
};
export const WAKE_RPC_METHOD = "ha.set_wake_phrase";
const STANDBY_TOPIC = "ha.standby";
const LISTEN_TOPIC = "ha.listen";
export type ListenCause = "wake" | "button" | "speech" | "unknown";
/** `ha.listen` payloads and the `board_listen` cause each logs: what opened the board's microphone, or `unknown` for the
 * `open` of firmware flashed before d-listencause-1. Any other payload is not a listen. */
const LISTEN_CAUSES: ReadonlyMap<string, ListenCause> = new Map([
  ["wake", "wake"],
  ["button", "button"],
  ["speech", "speech"],
  ["open", "unknown"],
]);
const SPEECH_TOPIC = "ha.speech";
const INTERRUPT_TOPIC = "ha.interrupt";
const INTERRUPT_PAYLOAD = "stop";
const utf8 = new TextDecoder();
const utf8Encode = new TextEncoder();

export type ReportSession = {
  on(event: "user_state_changed" | "agent_state_changed", listener: (ev: { newState: string }) => void): unknown;
  on(
    event: "conversation_item_added",
    listener: (ev: {
      item: {
        type: string;
        role?: string;
        interrupted?: boolean;
        textContent?: string;
        extra?: Record<string, unknown>;
        metrics?: { ttsNodeTtfb?: number; e2eLatency?: number };
      };
    }) => void,
  ): unknown;
};

export type RoomBoard = {
  device: string;
  call(phrase: string): Promise<string>;
  rpc(method: string, payload: string, responseTimeout: number): Promise<string>;
};

export type ReportRoom = {
  remoteParticipants?: ReadonlyMap<string, { identity: string }>;
  localParticipant?: {
    performRpc(params: { destinationIdentity: string; method: string; payload: string; responseTimeout?: number }): Promise<string>;
    publishData(data: Uint8Array, options: { reliable: boolean; topic: string }): Promise<void>;
  };
  on(event: RoomEvent.ParticipantConnected | RoomEvent.ParticipantDisconnected, listener: (participant: { identity: string }) => void): unknown;
  on(event: RoomEvent.DataReceived, listener: (payload: Uint8Array, participant?: { identity: string }, kind?: unknown, topic?: string) => void): unknown;
};

export type BindReportsDeps = {
  room?: VoiceRoom;
  intake: Pick<Intake, "report">;
  journal: Pick<Journal, "heard">;
  onStage: Stage;
  onBoard?(board: RoomBoard | undefined): void;
  onClients?(present: boolean): void;
  onStandby?(cause: StandbyCause): void;
  /** The board reported a closed microphone. The delivery standby can be held (k-heardfacts-2). */
  onBoardStandby?(): void;
  onListen?(cause: ListenCause, at: number): void;
  onInterrupt?(): void;
  now?: () => number;
  /** The room's last speech finish and speaking rate (d-heardpart-1), so a cut reply's heard text is the part that played (d-issues-2). */
  heard?: { last(): SpeechFinish | undefined; rate: SpeechRate };
  /** The room's watch of device sends: a board's `agent` standby is relayed only once they are quiet (k-boardstandby-1); without it, at once. */
  sends?: Pick<SendWatch, "after">;
};

export type BoundReports = {
  boards: ReadonlySet<string>;
  hasBoard(): boolean;
  /** The output's speech was cut: `cut` to the board, and the next speech sends a new `on`. */
  cutSpeech(): void;
  /** The output was paused (k-boardstandby-1): while the mark is on, that speech comes back as `resume`. */
  pauseSpeech(): void;
  /** The output finished a speech segment (k-boardstandby-1): the next speech is new. */
  speechFinished(): void;
  /** The room closes: a held `agent` standby is dropped (k-boardstandby-1). */
  close(): void;
};

/** Extract a concise string message from an unknown thrown or rejected value. */
export function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Wire the session and room reports (speaking states, heard text, client presence, standby, interrupts, latency). */
export function bindReports(
  session: ReportSession,
  room: ReportRoom,
  deps: BindReportsDeps,
): BoundReports {
  const roomName = deps.room ?? "device";
  const spec = ROOM_SPECS[roomName];
  const now = deps.now ?? Date.now;
  const boards = new Set<string>();
  let agentState = "idle";
  let endAt: number | undefined;
  let armed = false;

  session.on("user_state_changed", (ev) => {
    if (ev.newState === "speaking") {
      endAt = undefined;
      armed = false;
    } else if (ev.newState === "listening") {
      endAt = now();
      armed = agentState === "thinking";
    }
    deps.intake.report(roomName, "owner", ev.newState === "speaking");
  });

  // The agent's speech mark for the board (k-devspeech-1, k-boardlink-1): the board opens its
  // microphone for the agent's speech only while the mark is on, and empties its queue at once on
  // `cut`. Each mark waits for the publish before it to settle, so `off` or `cut` never overtakes
  // `on`; a publish that cannot happen or rejects is one stage line, retried by nothing, and no
  // error reaches the session or intake.
  // k-boardstandby-1: whether the output was paused while the mark was on. LiveKit pauses the output on a sound that may
  // be the owner and, if no owner turn follows, resumes the same speech; that speech is sent as `resume`, which on the
  // board sets the mark but does not end a close's hold. A cut or a finished speech segment clears it.
  let speechMark = false;
  let pausedInSpeech = false;
  let speechSends: Promise<void> = Promise.resolve();
  const sendSpeechMark = (mark: "on" | "resume" | "off" | "cut") => {
    speechSends = speechSends.then(async () => {
      try {
        const local = room.localParticipant;
        if (local === undefined) {
          deps.onStage("speech_mark_failed", { mark });
          return;
        }
        await local.publishData(utf8Encode.encode(mark), { reliable: true, topic: SPEECH_TOPIC });
      } catch {
        deps.onStage("speech_mark_failed", { mark });
      }
    });
  };
  const markSpeech = (speaking: boolean) => {
    if (speaking === speechMark) return;
    speechMark = speaking;
    if (!speaking) {
      sendSpeechMark("off");
      return;
    }
    sendSpeechMark(pausedInSpeech ? "resume" : "on");
    pausedInSpeech = false;
  };

  session.on("agent_state_changed", (ev) => {
    agentState = ev.newState;
    if (ev.newState === "thinking") {
      if (endAt !== undefined) armed = true;
    } else if (ev.newState === "speaking") {
      if (armed && endAt !== undefined) deps.onStage("voice_first_word", { room: roomName, ms: now() - endAt });
      endAt = undefined;
      armed = false;
    } else {
      endAt = undefined;
      armed = false;
    }
    deps.intake.report(roomName, "agent", ev.newState === "speaking");
    if (spec.boardOnly) markSpeech(ev.newState === "speaking");
  });

  session.on("conversation_item_added", (ev) => {
    const { item } = ev;
    if (item.type !== "message" || item.role !== "assistant") return;
    // The reply names its own owner row (d-issues-2, #135); an item with no stamp writes nothing.
    const seq = item.extra?.[REPLY_TO_EXTRA];
    if (typeof seq !== "number") return;
    // k-voiceturn-1: the sound side of the reply, written before the interrupted-only heard path. e2eLatency
    // is the first sound in seconds from the owner's last word; ttsNodeTtfb is the first piece's speech duration.
    const e2eLatency = item.metrics?.e2eLatency;
    if (typeof e2eLatency === "number") {
      const ttsNodeTtfb = item.metrics?.ttsNodeTtfb;
      deps.onStage("voice_sound", {
        room: roomName,
        seq,
        ...(typeof ttsNodeTtfb === "number" ? { tts_ms: Math.round(ttsNodeTtfb * 1000) } : {}),
        sound_ms: Math.round(e2eLatency * 1000),
        interrupted: item.interrupted === true,
      });
    }
    if (item.interrupted !== true) return;
    const text = item.textContent ?? "";
    const finish = deps.heard?.last();
    const heard = finish?.interrupted === true && deps.heard !== undefined ? heardPart(text, finish.played, deps.heard.rate.rate()) : text;
    void deps.journal.heard(roomName, seq, heard).catch((error) => deps.onStage("journal_heard_failed", { message: errMessage(error) }));
  });

  const join = (identity: string) => {
    if (!identity.startsWith(spec.prefix) || boards.has(identity)) return;
    const wasEmpty = boards.size === 0;
    boards.add(identity);
    deps.onStage(spec.joinStage, { identity });
    if (wasEmpty) deps.onClients?.(true);
    if (!spec.boardOnly) return;
    const perform = async (method: string, payload: string, responseTimeout?: number) => {
      const local = room.localParticipant;
      if (!local) throw new Error("local participant not connected");
      return await local.performRpc(
        responseTimeout === undefined
          ? { destinationIdentity: identity, method, payload }
          : { destinationIdentity: identity, method, payload, responseTimeout },
      );
    };
    deps.onBoard?.({
      device: identity.slice(spec.prefix.length),
      call: (payload: string) => perform(WAKE_RPC_METHOD, payload),
      rpc: (method: string, payload: string, responseTimeout: number) => perform(method, payload, responseTimeout),
    });
  };

  const leave = (identity: string) => {
    if (!identity.startsWith(spec.prefix)) return;
    const removed = boards.delete(identity);
    deps.onStage(spec.leaveStage, { identity });
    if (removed && boards.size === 0) {
      deps.onClients?.(false);
      if (spec.boardOnly) deps.onBoard?.(undefined);
    }
    if (removed) deps.onStandby?.("left");
  };

  for (const participant of room.remoteParticipants?.values() ?? []) {
    join(participant.identity);
  }
  room.on(RoomEvent.ParticipantConnected, (participant) => join(participant.identity));
  room.on(RoomEvent.ParticipantDisconnected, (participant) => leave(participant.identity));
  // k-boardstandby-1: the board's `agent` standby while it waits for the room's sends to be quiet.
  let heldAgent: { identity: string; cancel(): void } | undefined;
  room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
    if (topic === STANDBY_TOPIC) {
      if (!participant?.identity.startsWith(spec.prefix)) return;
      const text = utf8.decode(payload);
      if (text === "idle" || text === "button") {
        if (spec.boardOnly) deps.onBoardStandby?.();
        deps.onStandby?.(text);
        return;
      }
      if (text === "agent") {
        if (spec.boardOnly) deps.onBoardStandby?.();
        const identity = participant.identity;
        deps.onStage("standby_agent", { identity });
        if (heldAgent !== undefined) return;
        // The agent is not the owner, so under the K5 standby rule its standby is the client's, as idle is; it is relayed
        // 1 s after the room's last device send returned, so the delivery has read `ended` first (k-boardstandby-1).
        const relay = () => {
          heldAgent = undefined;
          deps.onStage("standby_agent_relayed", { identity });
          deps.onStandby?.("idle");
        };
        if (deps.sends === undefined) {
          relay();
          return;
        }
        heldAgent = { identity, cancel: () => {} };
        const cancel = deps.sends.after(relay);
        if (heldAgent !== undefined) heldAgent.cancel = cancel;
        return;
      }
      deps.onStage("standby_unknown", { identity: participant.identity, payload: text.slice(0, 32) });
      return;
    }
    if (topic === LISTEN_TOPIC) {
      // The board's microphone opened (d-wakeduck-1): boards only, board rooms only. Its cause is logged before anything
      // the open sets off, so false wakes can be counted from the log (d-listencause-1).
      if (!spec.boardOnly || !participant?.identity.startsWith(spec.prefix)) return;
      const text = utf8.decode(payload);
      const cause = LISTEN_CAUSES.get(text);
      if (cause !== undefined) {
        const at = now();
        deps.onStage("board_listen", { cause });
        // k-boardstandby-1: the board listens again before the held `agent` standby was relayed, so it is dropped.
        if (heldAgent !== undefined) {
          heldAgent.cancel();
          deps.onStage("standby_agent_dropped", { identity: heldAgent.identity });
          heldAgent = undefined;
        }
        deps.onListen?.(cause, at);
        return;
      }
      deps.onStage("listen_unknown", { identity: participant.identity, payload: text.slice(0, 32) });
      return;
    }
    if (topic === INTERRUPT_TOPIC) {
      const text = utf8.decode(payload);
      if (roomName === "page" && participant?.identity.startsWith(spec.prefix) && text === INTERRUPT_PAYLOAD) {
        deps.onInterrupt?.();
        return;
      }
      deps.onStage("interrupt_ignored", {
        room: roomName,
        identity: participant?.identity ?? "unknown",
        payload: text.slice(0, 32),
      });
    }
  });

  return {
    boards,
    hasBoard: () => boards.size > 0,
    cutSpeech: () => {
      pausedInSpeech = false;
      speechMark = false;
      if (spec.boardOnly) sendSpeechMark("cut");
    },
    pauseSpeech: () => {
      if (speechMark) pausedInSpeech = true;
    },
    speechFinished: () => {
      pausedInSpeech = false;
    },
    close: () => {
      heldAgent?.cancel();
      heldAgent = undefined;
    },
  };
}
