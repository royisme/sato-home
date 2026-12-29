// Seam tests for bindReports across device and page rooms: intake/journal routing, client prefix filtering, ha.standby (the held `agent` relay, k-boardstandby-1), ha.interrupt, speech marks (`on` against `resume`, k-boardstandby-1), and voice_first_word latency.

import { describe, expect, it } from "bun:test";
import { RoomEvent } from "@livekit/rtc-node";
import { EventEmitter } from "node:events";
import { createSendWatch, type SendWatchTimers } from "./agent-standby";
import { createDevicePort, type VoiceSessionLike } from "./device-port";
import { REPLY_TO_EXTRA } from "./home-llm";
import { bindReports, type ReportRoom, type ReportSession, type RoomBoard } from "./room-reports";

const enc = new TextEncoder();

function makeRoom(published?: Array<{ data: string; reliable: boolean; topic: string }>): EventEmitter & ReportRoom {
  return Object.assign(new EventEmitter(), {
    localParticipant: {
      performRpc: async () => "",
      publishData: async (data: Uint8Array, options: { reliable: boolean; topic: string }) => {
        published?.push({ data: new TextDecoder().decode(data), reliable: options.reliable, topic: options.topic });
      },
    },
  }) as unknown as EventEmitter & ReportRoom;
}

describe("bindReports per-room behavior (k-lkpage-1)", () => {
  it("routes the four reports under page, handles page standby/leave, rejects board- in page and page- in device, and skips speech marks and onBoard in page", async () => {
    // Purpose: verify room parameterization keeps device and page identities, reports, speech marks, and onBoard cleanly separated.
    const pageSession = new EventEmitter();
    const published: Array<{ data: string; reliable: boolean; topic: string }> = [];
    const pageRoom = makeRoom(published);
    const reports: Array<{ conv: string; who: string; value: boolean }> = [];
    const heards: Array<{ conv: string; seq: number; text: string }> = [];
    const standbys: string[] = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    let onBoardCalls = 0;

    const pageState = bindReports(pageSession as unknown as ReportSession, pageRoom, {
      room: "page",
      intake: { report: (conv, who, value) => reports.push({ conv, who, value }) },
      journal: { heard: async (conv, seq, text) => { heards.push({ conv, seq, text }); } },
      onStage: (stage, fields) => stages.push({ stage, fields }),
      onBoard: () => { onBoardCalls += 1; },
      onStandby: (cause) => standbys.push(cause),
    });

    pageSession.emit("user_state_changed", { newState: "speaking" });
    pageSession.emit("user_state_changed", { newState: "listening" });
    pageSession.emit("agent_state_changed", { newState: "speaking" });
    pageSession.emit("agent_state_changed", { newState: "listening" });
    pageSession.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: true, textContent: "cut reply", extra: { [REPLY_TO_EXTRA]: 19 } },
    });
    await Promise.resolve();

    expect(reports).toEqual([
      { conv: "page", who: "owner", value: true },
      { conv: "page", who: "owner", value: false },
      { conv: "page", who: "agent", value: true },
      { conv: "page", who: "agent", value: false },
    ]);
    expect(heards).toEqual([{ conv: "page", seq: 19, text: "cut reply" }]);
    expect(published).toEqual([]);

    // board- is ignored in page; page- is tracked and logs page_joined / page_left.
    pageRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-1" });
    expect(pageState.hasBoard()).toBe(false);
    pageRoom.emit(RoomEvent.ParticipantConnected, { identity: "page-abc" });
    expect(pageState.hasBoard()).toBe(true);
    expect(onBoardCalls).toBe(0);

    pageRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), { identity: "board-1" }, undefined, "ha.standby");
    pageRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), { identity: "page-abc" }, undefined, "ha.standby");
    pageRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "page-abc" });
    expect(standbys).toEqual(["idle", "left"]);
    expect(stages).toEqual([
      { stage: "page_joined", fields: { identity: "page-abc" } },
      { stage: "page_left", fields: { identity: "page-abc" } },
    ]);

    // page- identity is not a client in device.
    const deviceRoom = makeRoom();
    const deviceState = bindReports(new EventEmitter() as unknown as ReportSession, deviceRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
    });
    deviceRoom.emit(RoomEvent.ParticipantConnected, { identity: "page-abc" });
    expect(deviceState.hasBoard()).toBe(false);
  });

  it("calls onInterrupt once for 'stop' from page-* in page and emits interrupt_ignored for other payloads, senders, or device room", () => {
    // Purpose: enforce room, sender prefix, and payload 'stop' gating on ha.interrupt before invoking session interruption.
    const pageStages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const pageRoom = makeRoom();
    let interrupts = 0;
    bindReports(new EventEmitter() as unknown as ReportSession, pageRoom, {
      room: "page",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: (stage, fields) => pageStages.push({ stage, fields }),
      onInterrupt: () => { interrupts += 1; },
    });

    pageRoom.emit(RoomEvent.DataReceived, enc.encode("stop"), { identity: "page-1" }, undefined, "ha.interrupt");
    pageRoom.emit(RoomEvent.DataReceived, enc.encode("pause_extra_long_payload_exceeding_32_chars"), { identity: "page-1" }, undefined, "ha.interrupt");
    pageRoom.emit(RoomEvent.DataReceived, enc.encode("stop"), { identity: "board-1" }, undefined, "ha.interrupt");
    pageRoom.emit(RoomEvent.DataReceived, enc.encode("stop"), undefined, undefined, "ha.interrupt");
    expect(interrupts).toBe(1);
    expect(pageStages).toEqual([
      { stage: "interrupt_ignored", fields: { room: "page", identity: "page-1", payload: "pause_extra_long_payload_exceedi" } },
      { stage: "interrupt_ignored", fields: { room: "page", identity: "board-1", payload: "stop" } },
      { stage: "interrupt_ignored", fields: { room: "page", identity: "unknown", payload: "stop" } },
    ]);

    const deviceStages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const deviceRoom = makeRoom();
    let deviceInterrupts = 0;
    bindReports(new EventEmitter() as unknown as ReportSession, deviceRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: (stage, fields) => deviceStages.push({ stage, fields }),
      onInterrupt: () => { deviceInterrupts += 1; },
    });
    deviceRoom.emit(RoomEvent.DataReceived, enc.encode("stop"), { identity: "board-1" }, undefined, "ha.interrupt");
    expect(deviceInterrupts).toBe(0);
    expect(deviceStages).toEqual([
      { stage: "interrupt_ignored", fields: { room: "device", identity: "board-1", payload: "stop" } },
    ]);
  });

  it("logs voice_first_word once for owner end -> thinking -> speaking, and skips re-spoken, no-thinking wake, or thinking -> listening", () => {
    // Purpose: verify latency tracking logs only true pipeline replies to the owner's speech and ignores wakes or cut turns.
    for (const room of ["device", "page"] as const) {
      let time = 1000;
      const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
      const session = new EventEmitter();
      bindReports(session as unknown as ReportSession, makeRoom(), {
        room,
        intake: { report: () => {} },
        journal: { heard: async () => {} },
        onStage: (stage, fields) => stages.push({ stage, fields }),
        now: () => time,
      });

      // Normal reply: owner stops at 1000, thinking starts, agent speaks at 1420 -> 420 ms once.
      session.emit("user_state_changed", { newState: "speaking" });
      session.emit("user_state_changed", { newState: "listening" });
      time = 1100;
      session.emit("agent_state_changed", { newState: "thinking" });
      time = 1420;
      session.emit("agent_state_changed", { newState: "speaking" });
      time = 1500;
      session.emit("agent_state_changed", { newState: "speaking" });
      session.emit("agent_state_changed", { newState: "listening" });

      // Owner speaks again before agent speaks -> aborted measurement.
      time = 2000;
      session.emit("user_state_changed", { newState: "speaking" });
      session.emit("user_state_changed", { newState: "listening" });
      session.emit("agent_state_changed", { newState: "thinking" });
      time = 2150;
      session.emit("user_state_changed", { newState: "speaking" });
      time = 2250;
      session.emit("agent_state_changed", { newState: "speaking" });
      session.emit("agent_state_changed", { newState: "listening" });

      // Wake via say(): speaking with no thinking -> not logged.
      time = 3000;
      session.emit("agent_state_changed", { newState: "speaking" });
      session.emit("agent_state_changed", { newState: "listening" });

      // Thinking returns to listening without speaking, followed by a wake -> not logged.
      time = 4000;
      session.emit("user_state_changed", { newState: "speaking" });
      session.emit("user_state_changed", { newState: "listening" });
      session.emit("agent_state_changed", { newState: "thinking" });
      session.emit("agent_state_changed", { newState: "listening" });
      time = 4300;
      session.emit("agent_state_changed", { newState: "speaking" });
      session.emit("agent_state_changed", { newState: "listening" });

      expect(stages.filter((s) => s.stage === "voice_first_word")).toEqual([
        { stage: "voice_first_word", fields: { room, ms: 420 } },
      ]);
    }
  });

  it("gives onBoard an rpc helper that calls performRpc with the board identity, method, payload, and responseTimeout (k-boardtools-1)", async () => {
    // Purpose: verify RoomBoard.rpc forwards performRpc arguments with responseTimeout and rejects when localParticipant is absent.
    // T12: performRpc signature matches LocalParticipant.performRpc in node_modules/@livekit/rtc-node/dist/rpc.d.ts.
    const rpcCalls: Array<{ destinationIdentity: string; method: string; payload: string; responseTimeout?: number }> = [];
    const deviceRoom = Object.assign(new EventEmitter(), {
      localParticipant: {
        performRpc: async (params: { destinationIdentity: string; method: string; payload: string; responseTimeout?: number }) => {
          rpcCalls.push(params);
          return "rpc-ok";
        },
        publishData: async () => {},
      },
    }) as unknown as EventEmitter & ReportRoom;

    const boards: Array<RoomBoard | undefined> = [];
    bindReports(new EventEmitter() as unknown as ReportSession, deviceRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      onBoard: (board) => boards.push(board),
    });

    deviceRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-desk" });
    expect(boards).toHaveLength(1);
    const board = boards[0]!;
    expect(board.device).toBe("desk");
    expect(await board.rpc("ha.tools", "", 5000)).toBe("rpc-ok");
    expect(rpcCalls).toEqual([
      { destinationIdentity: "board-desk", method: "ha.tools", payload: "", responseTimeout: 5000 },
    ]);

    const emptyRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    let emptyBoard: RoomBoard | undefined;
    bindReports(new EventEmitter() as unknown as ReportSession, emptyRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      onBoard: (next) => { emptyBoard = next; },
    });
    emptyRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-desk" });
    await expect(emptyBoard!.rpc("ha.call", "{}", 5000)).rejects.toThrow("local participant not connected");
  });

  it("publishes 'cut' on ha.speech in order and sets the mark off in device rooms, and publishes nothing in page (k-boardlink-1, k-boardstandby-1)", async () => {
    // Purpose: verify cutSpeech() publishes ordered `cut` behind queued marks, sets the mark off so no trailing `off` follows (k-boardstandby-1), works when off, and is silent in page.
    let releaseFirst!: () => void;
    const firstPublishGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const devicePublished: Array<{ data: string; reliable: boolean; topic: string }> = [];
    const deviceRoom = Object.assign(new EventEmitter(), {
      localParticipant: {
        performRpc: async () => "",
        publishData: async (data: Uint8Array, options: { reliable: boolean; topic: string }) => {
          const text = new TextDecoder().decode(data);
          if (text === "on") await firstPublishGate;
          devicePublished.push({ data: text, reliable: options.reliable, topic: options.topic });
        },
      },
    }) as unknown as EventEmitter & ReportRoom;

    const deviceSession = new EventEmitter();
    const deviceReports = bindReports(deviceSession as unknown as ReportSession, deviceRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
    });

    deviceSession.emit("agent_state_changed", { newState: "speaking" });
    deviceReports.cutSpeech();
    deviceSession.emit("agent_state_changed", { newState: "listening" });
    releaseFirst();
    await Bun.sleep(10);

    expect(devicePublished).toEqual([
      { data: "on", reliable: true, topic: "ha.speech" },
      { data: "cut", reliable: true, topic: "ha.speech" },
    ]);

    // With speechMark already off, cutSpeech() publishes `cut` and no `off`.
    devicePublished.length = 0;
    deviceReports.cutSpeech();
    await Bun.sleep(10);
    expect(devicePublished).toEqual([
      { data: "cut", reliable: true, topic: "ha.speech" },
    ]);

    const pagePublished: Array<{ data: string; reliable: boolean; topic: string }> = [];
    const pageSession = new EventEmitter();
    const pageReports = bindReports(pageSession as unknown as ReportSession, makeRoom(pagePublished), {
      room: "page",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
    });
    pageSession.emit("agent_state_changed", { newState: "speaking" });
    pageReports.cutSpeech();
    pageSession.emit("agent_state_changed", { newState: "listening" });
    await Bun.sleep(10);
    expect(pagePublished).toEqual([]);
  });

  it("trims an interrupted assistant item with heardPart when the last speech finish was interrupted (d-issues-2, #135)", async () => {
    // Purpose: verify conversation_item_added routes by the item's REPLY_TO_EXTRA stamp, trims on an interrupted finish, keeps full text on a non-interrupted finish, and skips items with no stamp.
    const session = new EventEmitter();
    const heards: Array<{ conv: string; seq: number; text: string }> = [];
    let finish = { played: 1, interrupted: true };
    bindReports(session as unknown as ReportSession, makeRoom(), {
      room: "page",
      intake: { report: () => {} },
      journal: { heard: async (conv, seq, text) => { heards.push({ conv, seq, text }); } },
      onStage: () => {},
      heard: { last: () => finish, rate: { add: () => {}, rate: () => 3.83 } },
    });

    const fullText = "找到了，这个命令叫 voice-notes，在系统里能用。";
    session.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: true, textContent: fullText, extra: { [REPLY_TO_EXTRA]: 7 } },
    });
    finish = { played: 1, interrupted: false };
    session.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: true, textContent: fullText, extra: { [REPLY_TO_EXTRA]: 7 } },
    });
    session.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: true, textContent: fullText },
    });
    await Promise.resolve();

    expect(heards).toEqual([
      { conv: "page", seq: 7, text: "找到了，" },
      { conv: "page", seq: 7, text: fullText },
    ]);
  });

  it("logs voice_sound for a reply with a seq and e2eLatency, and keeps journal.heard only for an interrupted one (k-voiceturn-1)", async () => {
    // Purpose: prove the sound side is written for whole and interrupted replies alike, with interrupted set, and that say or missing latency writes no line.
    const session = new EventEmitter();
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const heards: Array<{ conv: string; seq: number; text: string }> = [];
    bindReports(session as unknown as ReportSession, makeRoom(), {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async (conv, seq, text) => { heards.push({ conv, seq, text }); } },
      onStage: (stage, fields) => stages.push({ stage, fields }),
    });

    session.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: false, textContent: "whole", extra: { [REPLY_TO_EXTRA]: 31 }, metrics: { ttsNodeTtfb: 0.3, e2eLatency: 1.2 } },
    });
    session.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: true, textContent: "cut", extra: { [REPLY_TO_EXTRA]: 32 }, metrics: { ttsNodeTtfb: 0.25, e2eLatency: 0.9 } },
    });
    // A say has no seq, a reply with no e2eLatency has no sound, and one with no ttsNodeTtfb leaves tts_ms out.
    session.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: false, textContent: "say", metrics: { ttsNodeTtfb: 0.1, e2eLatency: 0.5 } },
    });
    session.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: false, textContent: "no latency", extra: { [REPLY_TO_EXTRA]: 33 } },
    });
    session.emit("conversation_item_added", {
      item: { type: "message", role: "assistant", interrupted: false, textContent: "no ttfb", extra: { [REPLY_TO_EXTRA]: 34 }, metrics: { e2eLatency: 0.9 } },
    });
    await Promise.resolve();

    expect(stages.filter((stage) => stage.stage === "voice_sound")).toEqual([
      { stage: "voice_sound", fields: { room: "device", seq: 31, tts_ms: 300, sound_ms: 1200, interrupted: false } },
      { stage: "voice_sound", fields: { room: "device", seq: 32, tts_ms: 250, sound_ms: 900, interrupted: true } },
      { stage: "voice_sound", fields: { room: "device", seq: 34, sound_ms: 900, interrupted: false } },
    ]);
    expect(heards).toEqual([{ conv: "device", seq: 32, text: "cut" }]);
  });

  it("sends resume, not on, when the speech the output paused comes back, in LiveKit's false-interruption order (k-boardstandby-1)", async () => {
    // Purpose: verify the marks of agent_activity.ts:2303-2306 (pause, then listening) and :6016-6017 (speaking, then resume): a resumed speech is `resume`, a new one `on`, and a cut, a finished segment or a pause with the mark off make the next speech `on`.
    const run = async (steps: (session: EventEmitter, reports: ReturnType<typeof bindReports>) => void) => {
      const published: Array<{ data: string; reliable: boolean; topic: string }> = [];
      const session = new EventEmitter();
      const reports = bindReports(session as unknown as ReportSession, makeRoom(published), {
        room: "device",
        intake: { report: () => {} },
        journal: { heard: async () => {} },
        onStage: () => {},
      });
      steps(session, reports);
      await Bun.sleep(10);
      return published.map((p) => p.data);
    };
    const state = (session: EventEmitter, newState: string) => session.emit("agent_state_changed", { newState });

    expect(
      await run((session, reports) => {
        state(session, "speaking");
        reports.pauseSpeech(); // the output's pause
        state(session, "listening");
        state(session, "speaking"); // the paused handle's state comes back, then the output resumes
        state(session, "listening");
        state(session, "speaking"); // a new speech
      }),
    ).toEqual(["on", "off", "resume", "off", "on"]);

    expect(
      await run((session, reports) => {
        state(session, "speaking");
        reports.pauseSpeech();
        reports.cutSpeech();
        state(session, "speaking");
      }),
    ).toEqual(["on", "cut", "on"]);

    expect(
      await run((session, reports) => {
        state(session, "speaking");
        reports.pauseSpeech();
        reports.speechFinished();
        state(session, "listening");
        state(session, "speaking");
      }),
    ).toEqual(["on", "off", "on"]);

    expect(
      await run((session, reports) => {
        state(session, "thinking");
        reports.pauseSpeech(); // a pause while the mark is off
        state(session, "speaking");
      }),
    ).toEqual(["on"]);
  });

  it("relays a board's agent standby as idle only 1 s after the room's last device send returned, and drops it on a listen (k-boardstandby-1)", async () => {
    // Purpose: verify the held `agent` relay against the real send watch and port: no onStandby while a send is in flight, one relay 1,000 ms after it ends, a send in that time restarts the wait, a board `open` cancels it, and with no send it relays after 1,000 ms.
    let now = 0;
    const due = new Map<number, { at: number; fn: () => void }>();
    let nextId = 0;
    const timers: SendWatchTimers = {
      set: (fn, ms) => {
        nextId += 1;
        due.set(nextId, { at: now + ms, fn });
        return nextId;
      },
      clear: (handle) => {
        due.delete(handle as number);
      },
    };
    const advance = (ms: number) => {
      const target = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of due) if (entry[1].at <= target && (next === undefined || entry[1].at < next[1].at)) next = entry;
        if (next === undefined) break;
        due.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
    };

    const setup = () => {
      const sends = createSendWatch(timers);
      const room = makeRoom();
      const session = new EventEmitter();
      const standbys: string[] = [];
      const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
      bindReports(session as unknown as ReportSession, room, {
        room: "device",
        intake: { report: () => {} },
        journal: { heard: async () => {} },
        onStage: (stage, fields) => stages.push({ stage, fields }),
        onStandby: (cause) => standbys.push(cause),
        sends,
      });
      const playouts: Array<() => void> = [];
      const speaking = Object.assign(new EventEmitter(), {
        say: () => ({ interrupted: false, waitForPlayout: () => new Promise<void>((resolve) => playouts.push(resolve)) }),
      }) as unknown as VoiceSessionLike;
      const port = createDevicePort({ room: "device", hasBoard: () => true, session: () => speaking, sends })!;
      const board = (topic: string, text: string) =>
        room.emit(RoomEvent.DataReceived, enc.encode(text), { identity: "board-x" }, undefined, topic);
      return { standbys, stages, port, playouts, board };
    };
    const names = (stages: Array<{ stage: string }>) => stages.map((s) => s.stage);

    // A send in flight holds the relay; 1,000 ms after it returns, one relay as idle.
    const a = setup();
    const sent = a.port.send("好的，我先不听了。");
    a.board("ha.standby", "agent");
    a.board("ha.standby", "agent"); // a second agent while one is held changes nothing
    advance(5000);
    expect(a.standbys).toEqual([]);
    a.playouts.shift()!();
    expect(await sent).toEqual({ ok: true, cut: false });
    advance(999);
    expect(a.standbys).toEqual([]);
    advance(1);
    expect(a.standbys).toEqual(["idle"]);
    expect(names(a.stages)).toEqual(["standby_agent", "standby_agent", "standby_agent_relayed"]);
    expect(a.stages[2]?.fields).toEqual({ identity: "board-x" });
    advance(5000);
    expect(a.standbys).toEqual(["idle"]);

    // A send that begins within the 1,000 ms restarts the wait.
    const b = setup();
    b.board("ha.standby", "agent");
    advance(600);
    const second = b.port.send("还有一句。");
    advance(2000);
    expect(b.standbys).toEqual([]);
    b.playouts.shift()!();
    await second;
    advance(999);
    expect(b.standbys).toEqual([]);
    advance(1);
    expect(b.standbys).toEqual(["idle"]);

    // A board `open` before the relay cancels it.
    const c = setup();
    c.board("ha.standby", "agent");
    advance(500);
    c.board("ha.listen", "open");
    advance(5000);
    expect(c.standbys).toEqual([]);
    expect(c.stages).toEqual([
      { stage: "standby_agent", fields: { identity: "board-x" } },
      { stage: "board_listen", fields: { cause: "unknown" } },
      { stage: "standby_agent_dropped", fields: { identity: "board-x" } },
    ]);

    // With no send in flight it relays after 1,000 ms.
    const d = setup();
    d.board("ha.standby", "agent");
    advance(999);
    expect(d.standbys).toEqual([]);
    advance(1);
    expect(d.standbys).toEqual(["idle"]);
  });
});
