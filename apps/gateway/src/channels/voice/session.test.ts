// Purpose: seam tests for device voice session: env gating, token claims, bindReports wiring, port readiness, createFirstBoard and retakeOnPort (which drops a failed attempt's text, k-agentloop-1), the end of a connection, d-voicedead-1, and the part of a cut segment the owner heard, d-heardpart-1, without a LiveKit server.

import { describe, expect, it } from "bun:test";
import { initializeLogger, voice } from "@livekit/agents";
import { AudioFrame, RoomEvent } from "@livekit/rtc-node";
import { EventEmitter } from "node:events";
import { openDb } from "../../db/open";
import { createJournal } from "../../coordinator/journal";
import { REPLY_TO_EXTRA } from "./home-llm";
import { MediaOutput, type SpeechFinish } from "./media-output";
import {
  bindReports,
  type BindReportsDeps,
  type ReportRoom,
  type ReportSession,
} from "./room-reports";
import { createDevicePort, createDeviceSound, type VoiceSessionLike } from "./device-port";
import {
  connectionEnd,
  createDeviceToken,
  createFirstBoard,
  createRoomToken,
  retakeOnPort,
  safeInterrupt,
  startDeviceVoice,
  startVoiceRoom,
} from "./session";
import { createVoiceRooms } from "./wire";

initializeLogger({ pretty: false, level: "silent" });

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new Error("invalid JWT");
  const json = Buffer.from(parts[1]!, "base64url").toString("utf8");
  return JSON.parse(json) as Record<string, unknown>;
}

describe("startDeviceVoice", () => {
  it("returns undefined and emits voice_room_off when LiveKit env is incomplete", () => {
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const noopIntake = {
      async *owner() {
        yield "";
      },
      cut: () => {},
      report: () => {},
    };
    const result = startDeviceVoice({
      env: { LIVEKIT_URL: "ws://127.0.0.1:7880", LIVEKIT_API_KEY: "devkey" },
      intake: noopIntake,
      journal: { heard: async () => {} },
      speech: {
        transcribe: async () => ({ text: "" }),
        async *tts() {},
      },
      onStage: (stage, fields) => stages.push({ stage, fields }),
    });

    expect(result).toBeUndefined();
    expect(stages.map((s) => s.stage)).toEqual(["voice_room_off"]);
  });
});

describe("createDeviceToken", () => {
  it("issues a token for room 'device' with identity 'homeagent'", async () => {
    const jwt = await createDeviceToken("test-api-key", "test-api-secret-at-least-32-chars");
    const payload = decodeJwtPayload(jwt);

    expect(payload.sub).toBe("homeagent");
    expect(payload.video).toMatchObject({
      roomJoin: true,
      room: "device",
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });
  });

  it("issues a token for room 'page' via createRoomToken and returns undefined for unconfigured page room", async () => {
    // Purpose: verify room parameterization issues page room JWTs and emits voice_room_off for page when unconfigured.
    const jwt = await createRoomToken("page", "test-api-key", "test-api-secret-at-least-32-chars");
    const payload = decodeJwtPayload(jwt);
    expect(payload.sub).toBe("homeagent");
    expect(payload.video).toMatchObject({
      roomJoin: true,
      room: "page",
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const res = startVoiceRoom({
      room: "page",
      env: {},
      intake: { async *owner() { yield ""; }, cut: () => {}, report: () => {} },
      journal: { heard: async () => {} },
      speech: { transcribe: async () => ({ text: "" }), async *tts() {} },
      onStage: (stage, fields) => stages.push({ stage, fields }),
    });
    expect(res).toBeUndefined();
    expect(stages).toEqual([{ stage: "voice_room_off", fields: { room: "page" } }]);
  });
});

describe("createFirstBoard", () => {
  it("fires on note(true, true) only, once for every later call, and never before", () => {
    // Purpose: the recovery starts at the first moment both a board is in the room and the connect's
    // session.start has resolved — a retake before that would find no port — and it starts once a
    // process, however the room churns after.
    const fired: number[] = [];
    const first = createFirstBoard(() => fired.push(1));
    first.note(false, true);
    first.note(true, false);
    expect(fired).toEqual([]);
    first.note(true, true);
    expect(fired).toHaveLength(1);
    first.note(true, true);
    first.note(false, true);
    first.note(true, false);
    expect(fired).toHaveLength(1);
  });
});

describe("retakeOnPort", () => {
  const stagesOf = () => {
    const stages: Array<[string, Record<string, unknown> | undefined]> = [];
    return { stages, onStage: (stage: string, fields?: Record<string, unknown>) => stages.push([stage, fields]) };
  };

  it("sends the whole reply through the port", async () => {
    // Purpose: a recovered sentence's turn runs through intake with the row's seq and no onSeq, and
    // its whole reply is spoken in one send.
    const seen: Array<{ conv: string; text: string; seq: number | undefined; onCut: boolean; tag: string | undefined }> = [];
    const sent: string[] = [];
    await retakeOnPort(
      {
        intake: {
          owner: async function* (conv, text, options = {}) {
            seen.push({ conv, text, seq: options.seq, onCut: options.onCut !== undefined, tag: options.tag });
            yield "it is ";
            yield "sunny";
          },
        },
        port: () => ({ send: async (text: string) => { sent.push(text); return { ok: true } } }),
        onStage: () => {},
      },
      7,
      "how is the weather",
      undefined,
    );
    expect(seen).toEqual([{ conv: "device", text: "how is the weather", seq: 7, onCut: true, tag: undefined }]);
    expect(sent).toEqual(["it is sunny"]);
  });

  it("sends only the retry's reply when a failed attempt streamed text first (k-agentloop-1)", async () => {
    // Purpose: intake's discard reaches the recovery buffer, so a failed attempt's text is never spoken.
    const sent: string[] = [];
    await retakeOnPort(
      {
        intake: {
          owner: async function* (_conv, _text, options = {}) {
            yield "junk";
            options.onAttemptFailed?.();
            yield "ok";
          },
        },
        port: () => ({ send: async (text: string) => { sent.push(text); return { ok: true }; } }),
        onStage: () => {},
      },
      8,
      "retry me",
      undefined,
    );
    expect(sent).toEqual(["ok"]);
  });

  it("sends nothing and writes device_retake_cut when the reply was cut", async () => {
    // Purpose: the owner cut the retake's reply — a cut is never spoken again (kernel.md) — so only
    // the stage line is written and the port stays idle.
    const { stages, onStage } = stagesOf();
    const sent: string[] = [];
    await retakeOnPort(
      {
        intake: {
          owner: async function* (_conv, _text, options = {}) {
            yield "a partial ";
            yield "reply";
            options.onCut?.();
          },
        },
        port: () => ({ send: async (text: string) => { sent.push(text); return { ok: true } } }),
        onStage,
      },
      9,
      "cut me short",
      undefined,
    );
    expect(sent).toEqual([]);
    expect(stages).toEqual([["device_retake_cut", { seq: 9 }]]);
  });

  it("writes device_retake_unsent when there is no port to speak on", async () => {
    // Purpose: a board gone or a session down leaves the reply unspoken; one line says which seq.
    const { stages, onStage } = stagesOf();
    await retakeOnPort(
      {
        intake: {
          owner: async function* () {
            yield "a reply";
          },
        },
        port: () => undefined,
        onStage,
      },
      11,
      "nobody home",
      undefined,
    );
    expect(stages).toEqual([["device_retake_unsent", { seq: 11 }]]);
  });

  it("writes device_retake_failed with the reason when the port send fails", async () => {
    // Purpose: a failed send is one observable line; the retake itself still resolves.
    const { stages, onStage } = stagesOf();
    await retakeOnPort(
      {
        intake: {
          owner: async function* () {
            yield "a reply";
          },
        },
        port: () => ({ send: async () => ({ ok: false, reason: "the board is not in the room" }) }),
        onStage,
      },
      12,
      "gone mid-send",
      undefined,
    );
    expect(stages).toEqual([["device_retake_failed", { seq: 12, reason: "the board is not in the room" }]]);
  });

  it("sends nothing and writes no line when the reply is empty or [SILENT]", async () => {
    // Purpose: an empty or [SILENT]-prefixed reply is the model's own choice to say nothing; the host calls neither port.send nor stage logging.
    for (const silent of ["", "   ", "[SILENT]", "  [SILENT] skip"]) {
      const { stages, onStage } = stagesOf();
      const sent: string[] = [];
      await retakeOnPort(
        {
          intake: {
            owner: async function* () {
              if (silent !== "") yield silent;
            },
          },
          port: () => ({ send: async (text: string) => { sent.push(text); return { ok: true }; } }),
          onStage,
        },
        13,
        "say nothing",
        undefined,
      );
      expect(sent).toEqual([]);
      expect(stages).toEqual([]);
    }
  });

  it("passes conv 'page' to intake.owner and logs page_retake_cut when cut", async () => {
    // Purpose: verify retakeOnPort uses the configured conv and stage prefix for room page.
    const { stages, onStage } = stagesOf();
    const convs: string[] = [];
    const sent: string[] = [];
    await retakeOnPort(
      {
        conv: "page",
        intake: {
          owner: async function* (conv, _text, options = {}) {
            convs.push(conv);
            yield "partial";
            options.onCut?.();
          },
        },
        port: () => ({ send: async (text: string) => { sent.push(text); return { ok: true }; } }),
        onStage,
      },
      21,
      "cut page",
      undefined,
    );
    expect(convs).toEqual(["page"]);
    expect(sent).toEqual([]);
    expect(stages).toEqual([["page_retake_cut", { seq: 21 }]]);
  });
});

describe("bindReports and createDevicePort", () => {
  // A session whose `say` reports `interrupted` and runs `afterPlayout` when the segment's playout
  // ends, which is when the room has reported its finish (d-heardpart-1).
  const speakingSession = (interrupted: boolean, afterPlayout: () => void): VoiceSessionLike => ({
    on: () => undefined,
    say: () => ({ interrupted, waitForPlayout: async () => { afterPlayout(); } }),
  });
  it("routes speaking states, interrupted assistant transcripts, and board presence", async () => {
    const fakeSession = new EventEmitter();
    // rtc-node's local participant publishes data (the speech mark below); success is its normal path.
    const fakeRoom = Object.assign(new EventEmitter(), {
      localParticipant: { publishData: async () => {} },
    }) as unknown as EventEmitter & ReportRoom;
    const reports: Array<{ conv: string; who: string; value: boolean }> = [];
    const heards: Array<{ conv: string; replyTo: number; text: string }> = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];

    const state = bindReports(fakeSession as unknown as ReportSession, fakeRoom, {
      intake: {
        report: (conv, who, value) => reports.push({ conv, who, value }),
      },
      journal: {
        heard: async (conv, seq, text) => {
          heards.push({ conv, replyTo: seq, text });
        },
      },
      onStage: (stage, fields) => stages.push({ stage, fields }),
    });

    const sayCalls: Array<{
      text: string;
      allowInterruptions?: boolean;
      addToChatCtx?: boolean;
    }> = [];
    const sessionWithSay = Object.assign(fakeSession, {
      say(text: string, options?: { allowInterruptions?: boolean; addToChatCtx?: boolean }) {
        sayCalls.push({
          text,
          allowInterruptions: options?.allowInterruptions,
          addToChatCtx: options?.addToChatCtx,
        });
        return {
          interrupted: true,
          waitForPlayout: async () => {},
        };
      },
    }) as unknown as VoiceSessionLike;

    const getPort = () =>
      createDevicePort({
        hasBoard: state.hasBoard,
        session: () => sessionWithSay,
      });

    fakeSession.emit("user_state_changed", { newState: "speaking" });
    fakeSession.emit("user_state_changed", { newState: "listening" });
    fakeSession.emit("agent_state_changed", { newState: "speaking" });
    fakeSession.emit("agent_state_changed", { newState: "thinking" });

    expect(reports).toEqual([
      { conv: "device", who: "owner", value: true },
      { conv: "device", who: "owner", value: false },
      { conv: "device", who: "agent", value: true },
      { conv: "device", who: "agent", value: false },
    ]);

    // Interrupted assistant message that names no reply does nothing.
    fakeSession.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: true, textContent: "ignored" },
    });
    fakeSession.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: false, textContent: "full", extra: { [REPLY_TO_EXTRA]: 17 } },
    });
    fakeSession.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: true, textContent: "partial", extra: { [REPLY_TO_EXTRA]: 17 } },
    });
    await Promise.resolve();

    expect(heards).toEqual([{ conv: "device", replyTo: 17, text: "partial" }]);

    // Non-board participant does not enable the port.
    expect(getPort()).toBeUndefined();
    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "observer" });
    expect(getPort()).toBeUndefined();

    // Board participant enables port(); leaving makes it undefined again.
    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-desk" });
    const port = getPort();
    expect(port).toBeDefined();
    expect(await port!.send("task finished")).toEqual({ ok: true, cut: true });
    expect(sayCalls).toEqual([
      { text: "task finished", allowInterruptions: true, addToChatCtx: false },
    ]);

    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "board-desk" });
    expect(getPort()).toBeUndefined();
    expect(await port!.send("too late")).toEqual({
      ok: false,
      reason: "the board is not in the room",
    });
    expect(stages).toEqual([
      { stage: "board_joined", fields: { identity: "board-desk" } },
      { stage: "board_left", fields: { identity: "board-desk" } },
    ]);
  });

  it("counts pre-existing board participants already in remoteParticipants on bind", () => {
    const fakeSession = new EventEmitter();
    const fakeRoom = Object.assign(new EventEmitter(), {
      remoteParticipants: new Map([
        ["board-kitchen", { identity: "board-kitchen" }],
        ["viewer", { identity: "viewer" }],
      ]),
    }) as unknown as ReportRoom;
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];

    const state = bindReports(fakeSession as unknown as ReportSession, fakeRoom, {
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: (stage, fields) => stages.push({ stage, fields }),
    });

    expect(state.hasBoard()).toBe(true);
    expect(Array.from(state.boards)).toEqual(["board-kitchen"]);
    expect(stages).toEqual([{ stage: "board_joined", fields: { identity: "board-kitchen" } }]);
  });

  it("keeps a cut say()-sourced wake out of journal.heard while reporting a cut turn reply", async () => {
    const fakeSession = new EventEmitter();
    const fakeRoom = Object.assign(new EventEmitter(), {
      remoteParticipants: new Map([["board-desk", { identity: "board-desk" }]]),
    }) as unknown as ReportRoom;
    const heards: Array<{ conv: string; replyTo: number; text: string }> = [];

    const state = bindReports(fakeSession as unknown as ReportSession, fakeRoom, {
      intake: { report: () => {} },
      journal: {
        heard: async (conv, seq, text) => {
          heards.push({ conv, replyTo: seq, text });
        },
      },
      onStage: () => {},
    });

    // Mirror LiveKit say() semantics: addToChatCtx !== false emits an interrupted assistant item.
    const sessionWithSay = Object.assign(fakeSession, {
      say(text: string, options?: { allowInterruptions?: boolean; addToChatCtx?: boolean }) {
        const addToChatCtx = options?.addToChatCtx ?? true;
        return {
          interrupted: true,
          waitForPlayout: async () => {
            if (addToChatCtx) {
              fakeSession.emit("conversation_item_added", {
                item: { type: "message", role: "assistant", interrupted: true, textContent: text },
              });
            }
          },
        };
      },
    }) as unknown as VoiceSessionLike;

    const port = createDevicePort({
      hasBoard: state.hasBoard,
      session: () => sessionWithSay,
    });
    expect(port).toBeDefined();

    expect(await port!.send("wake notification")).toEqual({ ok: true, cut: true });
    await Promise.resolve();
    expect(heards).toEqual([]);

    fakeSession.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: true, textContent: "turn partial", extra: { [REPLY_TO_EXTRA]: 23 } },
    });
    await Promise.resolve();
    expect(heards).toEqual([{ conv: "device", replyTo: 23, text: "turn partial" }]);
  });

  // Purpose: verify board-* join/leave calls onBoard with stripped device identity, Room RPC wiring, and undefined on leave.
  it("calls onBoard with device name and ha.set_wake_phrase RPC when board-x joins or exists, and undefined when it leaves", async () => {
    // Purpose: verify board-* join/leave calls onBoard with stripped device identity, Room RPC wiring, and undefined on leave.
    const fakeSession = new EventEmitter();
    const rpcCalls: Array<{ destinationIdentity: string; method: string; payload: string }> = [];
    const fakeRoom = Object.assign(new EventEmitter(), {
      localParticipant: {
        performRpc: async (params: { destinationIdentity: string; method: string; payload: string }) => {
          rpcCalls.push(params);
          return params.payload;
        },
      },
    }) as unknown as EventEmitter & ReportRoom;
    const seen: Array<{ device: string; call(phrase: string): Promise<string> } | undefined> = [];

    bindReports(fakeSession as unknown as ReportSession, fakeRoom, {
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      onBoard: (board) => seen.push(board),
    });

    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "viewer" });
    expect(seen).toEqual([]);

    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-x" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.device).toBe("x");
    expect(await seen[0]!.call("ni hao")).toBe("ni hao");
    expect(rpcCalls).toEqual([
      { destinationIdentity: "board-x", method: "ha.set_wake_phrase", payload: "ni hao" },
    ]);

    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "viewer" });
    expect(seen).toHaveLength(1);

    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "board-x" });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBeUndefined();

    // Pre-existing board-* participant in remoteParticipants at bind time also triggers onBoard.
    const seenPre: Array<{ device: string; call(phrase: string): Promise<string> } | undefined> = [];
    const preRoom = Object.assign(new EventEmitter(), {
      remoteParticipants: new Map([["board-y", { identity: "board-y" }]]),
      localParticipant: {
        performRpc: async (params: { destinationIdentity: string; method: string; payload: string }) => {
          rpcCalls.push(params);
          return "y-phrase";
        },
      },
    }) as unknown as ReportRoom;
    bindReports(new EventEmitter() as unknown as ReportSession, preRoom, {
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      onBoard: (board) => seenPre.push(board),
    });
    expect(seenPre).toHaveLength(1);
    expect(seenPre[0]?.device).toBe("y");
    expect(await seenPre[0]!.call("xiao zhi")).toBe("y-phrase");
    expect(rpcCalls[1]).toEqual({
      destinationIdentity: "board-y",
      method: "ha.set_wake_phrase",
      payload: "xiao zhi",
    });
  });

  it("maps board ha.standby data packets and board disconnects to onStandby and standby_unknown (k-noanswer-1)", () => {
    // Purpose: verify bindReports handles ha.standby packets from boards, logs unknown payloads to 32 chars, and emits left when a board leaves.
    const fakeSession = new EventEmitter();
    const fakeRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    const standbys: string[] = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const enc = new TextEncoder();

    bindReports(fakeSession as unknown as ReportSession, fakeRoom, {
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: (stage, fields) => stages.push({ stage, fields }),
      onStandby: (cause) => standbys.push(cause),
    });

    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), { identity: "board-x" }, undefined, "ha.standby");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("button"), { identity: "board-x" }, undefined, "ha.standby");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), { identity: "homeagent" }, undefined, "ha.standby");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), undefined, undefined, "ha.standby");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), { identity: "board-x" }, undefined, "ha.other");
    expect(standbys).toEqual(["idle", "button"]);

    const longUnknown = "0123456789abcdef0123456789abcdefEXTRA";
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode(longUnknown), { identity: "board-x" }, undefined, "ha.standby");
    expect(standbys).toEqual(["idle", "button"]);
    expect(stages).toEqual([
      { stage: "standby_unknown", fields: { identity: "board-x", payload: "0123456789abcdef0123456789abcdef" } },
    ]);

    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-x" });
    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "viewer" });
    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "board-never" });
    expect(standbys).toEqual(["idle", "button"]);
    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "board-x" });
    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "board-x" });
    expect(standbys).toEqual(["idle", "button", "left"]);
  });

  it("passes a board's ha.standby agent on as idle and logs standby_agent (k-boardstandby-1)", () => {
    // Purpose: verify an agent standby from a board reaches onStandby as the client's idle (at once when no send watch is given) with standby_agent and standby_agent_relayed lines, while idle and button stay as they are and other identities are ignored.
    const fakeSession = new EventEmitter();
    const fakeRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    const standbys: string[] = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const enc = new TextEncoder();

    bindReports(fakeSession as unknown as ReportSession, fakeRoom, {
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: (stage, fields) => stages.push({ stage, fields }),
      onStandby: (cause) => standbys.push(cause),
    });

    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("agent"), { identity: "board-x" }, undefined, "ha.standby");
    expect(standbys).toEqual(["idle"]);
    expect(stages).toEqual([
      { stage: "standby_agent", fields: { identity: "board-x" } },
      { stage: "standby_agent_relayed", fields: { identity: "board-x" } },
    ]);

    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), { identity: "board-x" }, undefined, "ha.standby");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("button"), { identity: "board-x" }, undefined, "ha.standby");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("agent"), { identity: "homeagent" }, undefined, "ha.standby");
    expect(standbys).toEqual(["idle", "idle", "button"]);
    expect(stages).toHaveLength(2);
  });

  it("maps board ha.listen data packets to onListen, board_listen and listen_unknown (d-wakeduck-1, d-listencause-1)", () => {
    // Purpose: verify bindReports calls onListen and logs board_listen with its cause for ha.listen wake, button, speech and open (unknown) from boards, logs any other payload as listen_unknown to 32 chars, and ignores other identities.
    const fakeSession = new EventEmitter();
    const fakeRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    const listens: number[] = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const enc = new TextEncoder();

    bindReports(fakeSession as unknown as ReportSession, fakeRoom, {
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: (stage, fields) => stages.push({ stage, fields }),
      onListen: () => listens.push(1),
    });

    for (const payload of ["wake", "button", "speech", "open"]) {
      fakeRoom.emit(RoomEvent.DataReceived, enc.encode(payload), { identity: "board-x" }, undefined, "ha.listen");
    }
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("open x"), { identity: "board-x" }, undefined, "ha.listen");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("wake"), { identity: "homeagent" }, undefined, "ha.listen");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("open"), { identity: "homeagent" }, undefined, "ha.listen");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("open"), undefined, undefined, "ha.listen");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("open"), { identity: "board-x" }, undefined, "ha.other");
    expect(listens).toHaveLength(4);

    const longUnknown = "0123456789abcdef0123456789abcdefEXTRA";
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode(longUnknown), { identity: "board-x" }, undefined, "ha.listen");
    expect(listens).toHaveLength(4);
    expect(stages).toEqual([
      { stage: "board_listen", fields: { cause: "wake" } },
      { stage: "board_listen", fields: { cause: "button" } },
      { stage: "board_listen", fields: { cause: "speech" } },
      { stage: "board_listen", fields: { cause: "unknown" } },
      { stage: "listen_unknown", fields: { identity: "board-x", payload: "open x" } },
      { stage: "listen_unknown", fields: { identity: "board-x", payload: "0123456789abcdef0123456789abcdef" } },
    ]);
  });

  it("reports the part the owner heard when the room's finish says the segment was cut (d-heardpart-1)", async () => {
    // Purpose: a cut segment's row says what its played seconds cover at the room's rate, so the
    // brain does not read its own answer as one nobody heard.
    const text = "第一句。第二句。第三句。第四句。";
    let finish: SpeechFinish | undefined;
    const added: Array<{ text: string; seconds: number }> = [];
    const port = createDevicePort({
      hasBoard: () => true,
      session: () => speakingSession(true, () => { finish = { played: 2, interrupted: true }; }),
      heard: { last: () => finish, rate: { add: (heard, seconds) => added.push({ text: heard, seconds }), rate: () => 3 } },
    });

    expect(await port!.send(text)).toEqual({ ok: true, cut: true, heard: "第一句。第二句。" });
    expect(added).toEqual([]); // a cut segment is not a measurement of the voice
  });

  it("reports no heard text when the only finish is the one from before the say (d-heardpart-1)", async () => {
    // Purpose: an earlier segment's finish, for example when the owner cut this speech before any of
    // its audio reached the room, says nothing about this text.
    const stale: SpeechFinish = { played: 2, interrupted: true };
    const port = createDevicePort({
      hasBoard: () => true,
      session: () => speakingSession(true, () => {}),
      heard: { last: () => stale, rate: { add: () => {}, rate: () => 3 } },
    });

    expect(await port!.send("第一句。第二句。第三句。第四句。")).toEqual({ ok: true, cut: true });
  });

  it("measures the room's rate on a segment that played whole and reports it as not cut (d-heardpart-1)", async () => {
    // Purpose: only a speech segment that played whole gives this voice's speed, and it is the one
    // measurement a later cut is turned into text with.
    let finish: SpeechFinish | undefined;
    const added: Array<{ text: string; seconds: number }> = [];
    const port = createDevicePort({
      hasBoard: () => true,
      session: () => speakingSession(false, () => { finish = { played: 1.5, interrupted: false }; }),
      heard: { last: () => finish, rate: { add: (heard, seconds) => added.push({ text: heard, seconds }), rate: () => 3 } },
    });

    expect(await port!.send("第一句。第二句。")).toEqual({ ok: true, cut: false });
    expect(added).toEqual([{ text: "第一句。第二句。", seconds: 1.5 }]);
  });
});

describe("bindReports speech marks (k-devspeech-1)", () => {
  const flushAsync = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  // rtc-node 1.2.2 `LocalParticipant.publishData(data, { reliable, topic })` returns Promise<void>
  // and sends to every participant when no destination identities are given
  // (dist/participant.d.ts:28-45, dist/participant.cjs:136-144).
  const makeSpeechRoom = (publishData: (mark: string) => Promise<void>) => {
    const published: Array<{ data: string; reliable: boolean; topic: string }> = [];
    const fakeRoom = Object.assign(new EventEmitter(), {
      localParticipant: {
        publishData: async (data: Uint8Array, options: { reliable: boolean; topic: string }) => {
          const mark = new TextDecoder().decode(data);
          published.push({ data: mark, reliable: options.reliable, topic: options.topic });
          return await publishData(mark);
        },
      },
    }) as unknown as EventEmitter & ReportRoom;
    return { fakeRoom, published };
  };

  const speechDeps = (
    reports: Array<{ conv: string; who: string; value: boolean }>,
    stages: Array<{ stage: string; fields?: Record<string, unknown> }>,
  ): BindReportsDeps => ({
    intake: { report: (conv, who, value) => reports.push({ conv, who, value }) },
    journal: { heard: async () => {} },
    onStage: (stage, fields) => stages.push({ stage, fields }),
  });

  it("publishes on when the agent starts speaking and off when it ends, on ha.speech, reliable", async () => {
    // Purpose: the mark is the fact the board will gate its microphone on (k-fwspeech-1): one
    // reliable data packet per speech edge, payload the bare UTF-8 bytes "on"/"off", to every
    // participant in the room.
    const { fakeRoom, published } = makeSpeechRoom(async () => {});
    const reports: Array<{ conv: string; who: string; value: boolean }> = [];
    const fakeSession = new EventEmitter();
    bindReports(fakeSession as unknown as ReportSession, fakeRoom, speechDeps(reports, []));

    fakeSession.emit("agent_state_changed", { newState: "speaking" });
    fakeSession.emit("agent_state_changed", { newState: "listening" });
    await flushAsync();

    expect(published).toEqual([
      { data: "on", reliable: true, topic: "ha.speech" },
      { data: "off", reliable: true, topic: "ha.speech" },
    ]);
    expect(reports).toEqual([
      { conv: "device", who: "agent", value: true },
      { conv: "device", who: "agent", value: false },
    ]);
  });

  it("publishes nothing between two states that are not speaking, and on once when speaking repeats", async () => {
    // Purpose: the mark is an edge, not a level — the room carries one packet per speech, not one
    // per state change, so a listener can trust each packet it receives.
    const { fakeRoom, published } = makeSpeechRoom(async () => {});
    const fakeSession = new EventEmitter();
    bindReports(fakeSession as unknown as ReportSession, fakeRoom, speechDeps([], []));

    fakeSession.emit("agent_state_changed", { newState: "thinking" });
    fakeSession.emit("agent_state_changed", { newState: "listening" });
    fakeSession.emit("agent_state_changed", { newState: "speaking" });
    fakeSession.emit("agent_state_changed", { newState: "speaking" });
    await flushAsync();

    expect(published).toEqual([{ data: "on", reliable: true, topic: "ha.speech" }]);
  });

  it("sends off only after a slow on has settled, so a later mark never overtakes an earlier one", async () => {
    // Purpose: the board reads the mark as a level; an `off` that overtook a slow `on` would leave
    // the microphone open for the rest of the speech, so each publish waits for the one before it.
    const gates: Array<() => void> = [];
    const { fakeRoom, published } = makeSpeechRoom(
      () => new Promise<void>((resolve) => {
        gates.push(resolve);
      }),
    );
    const fakeSession = new EventEmitter();
    bindReports(fakeSession as unknown as ReportSession, fakeRoom, speechDeps([], []));

    fakeSession.emit("agent_state_changed", { newState: "speaking" });
    fakeSession.emit("agent_state_changed", { newState: "listening" });
    await flushAsync();
    expect(published.map((p) => p.data)).toEqual(["on"]);

    gates[0]!();
    await flushAsync();
    expect(published.map((p) => p.data)).toEqual(["on", "off"]);
  });

  it("writes one speech_mark_failed line when the publish rejects, and the report to intake still happens", async () => {
    // Purpose: the mark is observation of the room, never the main path — a rejected publish costs
    // one stage line, nothing is retried, and the intake report of the same event still went out.
    const { fakeRoom } = makeSpeechRoom(async () => {
      throw new Error("publish refused");
    });
    const reports: Array<{ conv: string; who: string; value: boolean }> = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const fakeSession = new EventEmitter();
    bindReports(fakeSession as unknown as ReportSession, fakeRoom, speechDeps(reports, stages));

    fakeSession.emit("agent_state_changed", { newState: "speaking" });
    expect(reports).toEqual([{ conv: "device", who: "agent", value: true }]);
    await flushAsync();
    expect(stages).toEqual([{ stage: "speech_mark_failed", fields: { mark: "on" } }]);
  });

  it("writes one speech_mark_failed line when the room has no local participant", async () => {
    // Purpose: the mark can only be sent from a connected local participant; without one the
    // failure is the same single line and the session itself is not touched.
    const fakeRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const fakeSession = new EventEmitter();
    bindReports(fakeSession as unknown as ReportSession, fakeRoom, speechDeps([], stages));

    fakeSession.emit("agent_state_changed", { newState: "speaking" });
    await flushAsync();
    expect(stages).toEqual([{ stage: "speech_mark_failed", fields: { mark: "on" } }]);
  });
});

describe("createDeviceSound and last-board stop (k-devplay-1)", () => {
  class StubNextAudio extends voice.AudioOutput {
    cleared = 0;
    constructor() {
      super(24000, undefined, { pause: false });
    }
    override async captureFrame(_f: AudioFrame): Promise<void> {
      await super.captureFrame(_f);
    }
    override flush(): void {
      super.flush();
      this.onPlaybackFinished({ playbackPosition: 0.02, interrupted: false });
    }
    override clearBuffer(): void {
      this.cleared += 1;
      super.flush();
      this.onPlaybackFinished({ playbackPosition: 0.02, interrupted: true });
    }
  }

  it("stops a playing sound when the last board leaves the room", async () => {
    // Purpose: verifies step 3b/3c — sound() requires started session and board, plays via MediaOutput,
    // keeps playing while another board remains, and stops + closes frames when the last board leaves.
    const next = new StubNextAudio();
    const output = new MediaOutput(next);
    const fakeRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    const fakeSession = new EventEmitter() as unknown as ReportSession;

    let started = false;
    const boards = bindReports(fakeSession, fakeRoom, {
      intake: { report() {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      onBoard: (board) => {
        if (board === undefined) output.stop();
      },
    });

    const sound = () =>
      createDeviceSound({
        hasBoard: () => boards.hasBoard(),
        started: () => started,
        output: () => output,
        openFile: async () => ({
          ok: true,
          frames: {
            async next() {
              return new AudioFrame(new Int16Array(480), 24000, 1, 480);
            },
            close() {
              closed = true;
            },
          },
        }),
      });

    let closed = false;
    expect(sound()).toBeUndefined();

    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-1" });
    expect(sound()).toBeUndefined(); // session not started yet

    started = true;
    expect(sound()).toBeDefined();
    const res = await sound()!.play("/Users/alice/rain.mp3", "rain.mp3");
    expect(res).toEqual({ ok: true });
    expect(output.current()).toBe("rain.mp3");

    // Second board joins; leaving the first does NOT stop playback.
    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-2" });
    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "board-1" });
    expect(output.current()).toBe("rain.mp3");
    expect(closed).toBe(false);

    // Last board leaves -> stops sound immediately and sound() returns undefined again.
    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "board-2" });
    expect(output.current()).toBeUndefined();
    expect(closed).toBe(true);
    expect(sound()).toBeUndefined();
  });
});

describe("safeInterrupt and page first-client retake (k-lkpage-1)", () => {
  it("catches AgentSession is not running in safeInterrupt and logs interrupt_ignored", () => {
    // Purpose: verify ha.interrupt before session.start or after session.close never throws and logs interrupt_ignored.
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const fakeRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    const fakeSession = Object.assign(new EventEmitter(), {
      interrupt: () => {
        throw new Error("AgentSession is not running");
      },
    });
    bindReports(fakeSession as unknown as ReportSession, fakeRoom, {
      room: "page",
      intake: { report() {} },
      journal: { heard: async () => {} },
      onStage: (stage, fields) => stages.push({ stage, fields }),
      onInterrupt: () =>
        safeInterrupt(
          fakeSession as unknown as Pick<voice.AgentSession, "interrupt">,
          "page",
          (stage, fields) => stages.push({ stage, fields }),
        ),
    });

    expect(() =>
      fakeRoom.emit(RoomEvent.DataReceived, new TextEncoder().encode("stop"), { identity: "page-1" }, undefined, "ha.interrupt"),
    ).not.toThrow();
    expect(stages).toEqual([
      { stage: "interrupt_ignored", fields: { room: "page", message: "AgentSession is not running" } },
    ]);
  });

  it("logs page_retaken and retakes the pre-restart unanswered page sentence when the first page client joins after session.start", async () => {
    // Purpose: verify step 6/11 — page room uses bindReports onClients instead of device-only onBoard so first page join after start triggers page_retaken.
    const db = await openDb(":memory:");
    try {
      const journal = createJournal(db.database);
      const unansweredSeq = await journal.add({
        kind: "owner_said",
        conv: "page",
        payload: { text: "was the stove left on?" },
      });

      const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
      const retaken: Array<{ seq: number; text: string; tag: string | undefined }> = [];
      const pageRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
      const pageSession = new EventEmitter() as unknown as ReportSession;
      let disposeCalls = 0;

      let resolveRetaken!: () => void;
      const retakenDone = new Promise<void>((resolve) => {
        resolveRetaken = resolve;
      });
      const rooms = createVoiceRooms();
      await rooms.start({
        database: db.database,
        env: {},
        intake: {
          async *owner() {
            yield "";
          },
          cut: () => {},
          report: () => {},
        },
        journal: { heard: async () => {} },
        speech: { transcribe: async () => ({ text: "" }), async *tts() {} },
        onStage: (stage, fields) => {
          stages.push({ stage, fields });
          if (stage === "page_retaken" || stage === "page_retake_failed") resolveRetaken();
        },
        dispose: async () => {
          disposeCalls += 1;
        },
        startRoom: (roomDeps) => {
          if (roomDeps.room === "device") {
            return { port: () => undefined, sound: () => undefined, retake: async () => {}, stop: async () => {} };
          }
          const first = createFirstBoard(() => roomDeps.onFirstBoard?.());
          bindReports(pageSession, pageRoom, {
            room: "page",
            intake: roomDeps.intake,
            journal: roomDeps.journal,
            onStage: roomDeps.onStage,
            onClients: (present) => {
              if (present) first.note(true, true);
            },
          });
          // Simulate session.start completing with no clients yet, then first page client joining.
          first.note(true, false);
          return {
            port: () => undefined,
            sound: () => undefined,
            retake: async (seq, text, tag) => {
              retaken.push({ seq, text, tag });
            },
            stop: async () => {},
          };
        },
      });

      expect(retaken).toEqual([]);
      pageRoom.emit(RoomEvent.ParticipantConnected, { identity: "page-browser-1" });
      await retakenDone;
      await rooms.stop();

      expect(retaken).toEqual([{ seq: unansweredSeq, text: "was the stove left on?", tag: undefined }]);
      expect(stages).toContainEqual({ stage: "page_retaken", fields: { count: 1 } });
      expect(disposeCalls).toBe(1);
    } finally {
      await db.close();
    }
  });
});

describe("connectionEnd (d-voicedead-1)", () => {
  const fakes = () => {
    const room = new EventEmitter();
    const session = new EventEmitter();
    const stop = new AbortController();
    const closed: Record<string, unknown>[] = [];
    const end = connectionEnd(
      room as unknown as Parameters<typeof connectionEnd>[0],
      session as unknown as Parameters<typeof connectionEnd>[1],
      stop.signal,
      (fields) => closed.push(fields),
    );
    return { room, session, stop, closed, end };
  };

  it("a close by LiveKit ends the wait and logs its reason and error type", async () => {
    const { session, closed, end } = fakes();
    session.emit(voice.AgentSessionEventTypes.Close, { type: "close", reason: "error", error: { type: "tts_error" }, createdAt: 0 });
    await end;
    expect(closed).toEqual([{ reason: "error", error: "tts_error" }]);
  });

  it("a room drop ends the wait without a log, and a later close calls nothing", async () => {
    const { room, session, closed, end } = fakes();
    room.emit(RoomEvent.Disconnected);
    await end;
    session.emit(voice.AgentSessionEventTypes.Close, { type: "close", reason: "user_initiated", error: null, createdAt: 0 });
    expect(closed).toEqual([]);
  });

  it("a stop ends the wait without a log", async () => {
    const { stop, closed, end } = fakes();
    stop.abort();
    await end;
    expect(closed).toEqual([]);
  });

  it("removes its room listener once it resolves", async () => {
    const room = new EventEmitter();
    const session = new EventEmitter();
    const before = room.listenerCount(RoomEvent.Disconnected);
    const end = connectionEnd(
      room as unknown as Parameters<typeof connectionEnd>[0],
      session as unknown as Parameters<typeof connectionEnd>[1],
      new AbortController().signal,
      () => {},
    );
    expect(room.listenerCount(RoomEvent.Disconnected)).toBe(before + 1);
    session.emit(voice.AgentSessionEventTypes.Close, { type: "close", reason: "error", error: null, createdAt: 0 });
    await end;
    expect(room.listenerCount(RoomEvent.Disconnected)).toBe(before);
  });
});
