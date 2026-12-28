// Purpose: seam tests for roomHooks and boardInputGate (k-vadgate-1, k-vadgate-2): join-time status reads and retries (1000/2000/4000 ms), ha.listen and 2 s ha.standby detach gating, board_input_off and board_input_unread stages, and page room no-op, without a LiveKit server.

import { describe, expect, it } from "bun:test";
import { RoomEvent } from "@livekit/rtc-node";
import { EventEmitter } from "node:events";
import { boardInputGate, roomHooks } from "./board-input";
import { bindReports, type ReportRoom, type ReportSession } from "./room-reports";

describe("roomHooks input gate (k-vadgate-1, k-vadgate-2)", () => {
  const flushAsync = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  const makeTimers = () => {
    let nextId = 0;
    const pending = new Map<number, { fn: () => void; ms: number }>();
    return {
      pending,
      timers: {
        set(fn: () => void, ms: number) {
          const id = (nextId += 1);
          pending.set(id, { fn, ms });
          return id;
        },
        clear(handle: unknown) {
          if (typeof handle === "number") pending.delete(handle);
        },
      },
      runAll() {
        const items = Array.from(pending.values());
        pending.clear();
        for (const item of items) item.fn();
      },
      runNext(): number | undefined {
        const first = pending.entries().next();
        if (first.done) return undefined;
        const [id, item] = first.value;
        pending.delete(id);
        item.fn();
        return item.ms;
      },
    };
  };

  it("device with a board present at bind whose rpc answers standby records false, true, false and calls status over ha.call", async () => {
    // Purpose: a board already in the room at bind enables audio on join, reads status over ha.call, and detaches when the board reports standby; also runs boardInputGate's default timers once.
    const defaultCalls: boolean[] = [];
    const defaultGate = boardInputGate({ setAudioEnabled: (e) => defaultCalls.push(e) }, () => {});
    defaultGate.standby();
    defaultGate.listen();
    expect(defaultCalls).toEqual([false, true]);

    const calls: boolean[] = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const { timers } = makeTimers();
    const rpcCalls: Array<{ destinationIdentity: string; method: string; payload: string; responseTimeout?: number }> = [];
    const seenBoards: Array<string | undefined> = [];
    // rtc-node LocalParticipant.performRpc returns Promise<string> (`room-reports.ts:52`).
    const fakeRoom = Object.assign(new EventEmitter(), {
      remoteParticipants: new Map([["board-desk", { identity: "board-desk" }]]),
      localParticipant: {
        performRpc: async (params: { destinationIdentity: string; method: string; payload: string; responseTimeout?: number }) => {
          rpcCalls.push(params);
          return JSON.stringify({ state: "standby" });
        },
      },
    }) as unknown as ReportRoom;

    const hooks = roomHooks("device", {
      input: { setAudioEnabled: (enable) => calls.push(enable) },
      duck: () => {},
      onBoard: (b) => seenBoards.push(b?.device),
      onStage: (stage, fields) => stages.push({ stage, fields }),
      timers,
    });
    expect(calls).toEqual([false]);

    bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      ...hooks,
    });
    expect(calls).toEqual([false, true]);
    expect(seenBoards).toEqual(["desk"]);
    expect(rpcCalls).toEqual([
      {
        destinationIdentity: "board-desk",
        method: "ha.call",
        payload: JSON.stringify({ name: "status", arguments: {} }),
        responseTimeout: 5000,
      },
    ]);

    await flushAsync();
    expect(calls).toEqual([false, true, false]);
    expect(stages).toEqual([{ stage: "board_input_off", fields: { by: "status" } }]);
  });

  it("device leaves input enabled for listening, thinking, speaking, and starts a 1000 ms retry with no stage yet for connecting or a rejected rpc", async () => {
    // Purpose: open-mic LED states keep audio input enabled without a stage line, while connecting or a failed RPC starts a 1000 ms retry and logs nothing yet.
    const runWithRpc = async (impl: () => Promise<string>) => {
      const calls: boolean[] = [];
      const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
      const { pending, timers } = makeTimers();
      const fakeRoom = Object.assign(new EventEmitter(), {
        remoteParticipants: new Map([["board-desk", { identity: "board-desk" }]]),
        localParticipant: { performRpc: impl },
      }) as unknown as ReportRoom;
      bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
        room: "device",
        intake: { report: () => {} },
        journal: { heard: async () => {} },
        onStage: () => {},
        ...roomHooks("device", {
          input: { setAudioEnabled: (enable) => calls.push(enable) },
          duck: () => {},
          onStage: (stage, fields) => stages.push({ stage, fields }),
          timers,
        }),
      });
      await flushAsync();
      return { calls, stages, pendingMs: Array.from(pending.values()).map((p) => p.ms) };
    };

    for (const state of ["listening", "thinking", "speaking"] as const) {
      const { calls, stages, pendingMs } = await runWithRpc(async () => JSON.stringify({ state }));
      expect(calls).toEqual([false, true]);
      expect(stages).toEqual([]);
      expect(pendingMs).toEqual([]);
    }

    const connecting = await runWithRpc(async () => JSON.stringify({ state: "connecting" }));
    expect(connecting.calls).toEqual([false, true]);
    expect(connecting.stages).toEqual([]);
    expect(connecting.pendingMs).toEqual([1000]);

    const rejected = await runWithRpc(async () => {
      throw new Error("rpc timed out");
    });
    expect(rejected.calls).toEqual([false, true]);
    expect(rejected.stages).toEqual([]);
    expect(rejected.pendingMs).toEqual([1000]);
  });

  it("device drops a pending standby status answer when ha.listen open arrives before the rpc settles", async () => {
    // Purpose: a fresher ha.listen open packet overtakes an in-flight join status RPC so a stale standby answer cannot detach an open microphone.
    const calls: boolean[] = [];
    const { timers } = makeTimers();
    let resolveRpc!: (value: string) => void;
    const fakeRoom = Object.assign(new EventEmitter(), {
      remoteParticipants: new Map([["board-desk", { identity: "board-desk" }]]),
      localParticipant: {
        performRpc: () => new Promise<string>((resolve) => { resolveRpc = resolve; }),
      },
    }) as unknown as EventEmitter & ReportRoom;

    bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      ...roomHooks("device", {
        input: { setAudioEnabled: (enable) => calls.push(enable) },
        duck: () => {},
        onStage: () => {},
        timers,
      }),
    });
    expect(calls).toEqual([false, true]);

    const enc = new TextEncoder();
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("open"), { identity: "board-desk" }, undefined, "ha.listen");
    expect(calls).toEqual([false, true, true]);

    resolveRpc(JSON.stringify({ state: "standby" }));
    await flushAsync();
    expect(calls.at(-1)).toBe(true);
    expect(calls).toEqual([false, true, true]);
  });

  it("device enables and ducks on ha.listen open, and unducks at once on ha.standby button while detaching only when the 2 s timer runs", () => {
    // Purpose: a button close mid-sentence keeps audio input attached for 2 s so Silero VAD sees 550 ms of zeroed frames and STT transcribes the cut sentence, while media unducks at once.
    const calls: boolean[] = [];
    const ducks: boolean[] = [];
    const standbys: string[] = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const { pending, timers, runAll } = makeTimers();
    const fakeRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    const enc = new TextEncoder();

    bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      ...roomHooks("device", {
        input: { setAudioEnabled: (enable) => calls.push(enable) },
        duck: (on) => ducks.push(on),
        onStandby: (cause) => standbys.push(cause),
        onStage: (stage, fields) => stages.push({ stage, fields }),
        timers,
      }),
    });
    expect(calls).toEqual([false]);

    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("open"), { identity: "board-desk" }, undefined, "ha.listen");
    expect(calls).toEqual([false, true]);
    expect(ducks).toEqual([true]);

    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("button"), { identity: "board-desk" }, undefined, "ha.standby");
    expect(ducks).toEqual([true, false]);
    expect(standbys).toEqual(["button"]);
    expect(calls).toEqual([false, true]);
    expect(Array.from(pending.values()).map((p) => p.ms)).toEqual([2000]);

    runAll();
    expect(calls).toEqual([false, true, false]);
    expect(stages).toEqual([{ stage: "board_input_off", fields: { by: "standby" } }]);
  });

  it("device clears the pending detach timer when ha.listen open arrives after ha.standby idle", () => {
    // Purpose: a new wake before the 2 s standby timer fires cancels the pending detach so the new utterance is not cut off.
    const calls: boolean[] = [];
    const { pending, timers, runAll } = makeTimers();
    const fakeRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    const enc = new TextEncoder();

    bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      ...roomHooks("device", {
        input: { setAudioEnabled: (enable) => calls.push(enable) },
        duck: () => {},
        onStage: () => {},
        timers,
      }),
    });

    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("open"), { identity: "board-desk" }, undefined, "ha.listen");
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), { identity: "board-desk" }, undefined, "ha.standby");
    expect(pending.size).toBe(1);

    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("open"), { identity: "board-desk" }, undefined, "ha.listen");
    expect(pending.size).toBe(0);
    runAll();
    expect(calls.at(-1)).toBe(true);
    expect(calls).toEqual([false, true, true]);
  });

  it("device cancels the pending detach and sends a second status read when the board leaves and rejoins before the timer runs", async () => {
    // Purpose: a board leave starts the standby detach timer, and a rejoin before it fires cancels that timer, re-enables audio input, and queries status again.
    const calls: boolean[] = [];
    const standbys: string[] = [];
    const rpcCalls: string[] = [];
    const { pending, timers, runAll } = makeTimers();
    const fakeRoom = Object.assign(new EventEmitter(), {
      localParticipant: {
        performRpc: async (params: { method: string }) => {
          rpcCalls.push(params.method);
          return JSON.stringify({ state: "listening" });
        },
      },
    }) as unknown as EventEmitter & ReportRoom;

    bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      ...roomHooks("device", {
        input: { setAudioEnabled: (enable) => calls.push(enable) },
        duck: () => {},
        onStandby: (cause) => standbys.push(cause),
        onStage: () => {},
        timers,
      }),
    });

    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-desk" });
    await flushAsync();
    expect(rpcCalls).toEqual(["ha.call"]);
    expect(calls).toEqual([false, true]);

    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "board-desk" });
    expect(standbys).toEqual(["left"]);
    expect(pending.size).toBe(1);

    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "board-desk" });
    expect(pending.size).toBe(0);
    runAll();
    await flushAsync();
    expect(rpcCalls).toEqual(["ha.call", "ha.call"]);
    expect(calls.at(-1)).toBe(true);
    expect(calls).toEqual([false, true, true]);
  });

  it("page room touches setAudioEnabled never and still forwards onStandby on idle and client leave", () => {
    // Purpose: the page room never creates a boardInputGate or disables audio input, while still forwarding page standby causes.
    const calls: boolean[] = [];
    const ducks: boolean[] = [];
    const standbys: string[] = [];
    const { timers } = makeTimers();
    const fakeRoom = new EventEmitter() as unknown as EventEmitter & ReportRoom;
    const enc = new TextEncoder();

    bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
      room: "page",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      ...roomHooks("page", {
        input: { setAudioEnabled: (enable) => calls.push(enable) },
        duck: (on) => ducks.push(on),
        onStandby: (cause) => standbys.push(cause),
        onStage: () => {},
        timers,
      }),
    });

    fakeRoom.emit(RoomEvent.ParticipantConnected, { identity: "page-1" });
    fakeRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), { identity: "page-1" }, undefined, "ha.standby");
    fakeRoom.emit(RoomEvent.ParticipantDisconnected, { identity: "page-1" });

    expect(calls).toEqual([]);
    expect(ducks).toEqual([]);
    expect(standbys).toEqual(["idle", "left"]);
  });

  it("retries after a connecting answer and detaches with board_input_off by status when the second read answers standby", async () => {
    // Purpose: reproduces the restart log where the first status read answers connecting and the 1000 ms retry answers standby, detaching the input and logging board_input_off { by: "status" }.
    const calls: boolean[] = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const rpcCalls: string[] = [];
    const answers = [JSON.stringify({ state: "connecting" }), JSON.stringify({ state: "standby" })];
    const { pending, timers, runAll } = makeTimers();
    const fakeRoom = Object.assign(new EventEmitter(), {
      remoteParticipants: new Map([["board-desk", { identity: "board-desk" }]]),
      localParticipant: {
        performRpc: async (params: { method: string }) => {
          rpcCalls.push(params.method);
          return answers.shift()!;
        },
      },
    }) as unknown as ReportRoom;

    bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      ...roomHooks("device", {
        input: { setAudioEnabled: (enable) => calls.push(enable) },
        duck: () => {},
        onStage: (stage, fields) => stages.push({ stage, fields }),
        timers,
      }),
    });
    await flushAsync();
    expect(calls).toEqual([false, true]);
    expect(Array.from(pending.values()).map((p) => p.ms)).toEqual([1000]);
    expect(stages).toEqual([]);

    runAll();
    await flushAsync();
    expect(rpcCalls).toEqual(["ha.call", "ha.call"]);
    expect(calls).toEqual([false, true, false]);
    expect(stages).toEqual([{ stage: "board_input_off", fields: { by: "status" } }]);
  });

  it("retries at 1000, 2000 and 4000 ms when status stays connecting and logs one board_input_unread after the fourth read", async () => {
    // Purpose: verifies the three retry delays (1000, 2000, 4000 ms) run in order when status answers connecting forever, leaving input enabled and logging board_input_unread once after the fourth read.
    const calls: boolean[] = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const rpcCalls: string[] = [];
    const { pending, timers, runNext } = makeTimers();
    const fakeRoom = Object.assign(new EventEmitter(), {
      remoteParticipants: new Map([["board-desk", { identity: "board-desk" }]]),
      localParticipant: {
        performRpc: async (params: { method: string }) => {
          rpcCalls.push(params.method);
          return JSON.stringify({ state: "connecting" });
        },
      },
    }) as unknown as ReportRoom;

    bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      ...roomHooks("device", {
        input: { setAudioEnabled: (enable) => calls.push(enable) },
        duck: () => {},
        onStage: (stage, fields) => stages.push({ stage, fields }),
        timers,
      }),
    });
    await flushAsync();

    for (const expectedMs of [1000, 2000, 4000] as const) {
      expect(stages).toEqual([]);
      expect(Array.from(pending.values()).map((p) => p.ms)).toEqual([expectedMs]);
      expect(runNext()).toBe(expectedMs);
      await flushAsync();
    }

    expect(pending.size).toBe(0);
    expect(rpcCalls).toEqual(["ha.call", "ha.call", "ha.call", "ha.call"]);
    expect(calls).toEqual([false, true]);
    expect(stages).toEqual([
      { stage: "board_input_unread", fields: { device: "desk", reason: "connecting" } },
    ]);
  });

  it("logs the fixed reason code once after all retries for rpc_failed, no_state, not_json, error and other_state", async () => {
    // Purpose: each unread answer category retries three times, leaves the input enabled, and logs one board_input_unread line with its fixed reason code (never raw error text).
    const cases: Array<{ impl: () => Promise<string>; reason: string }> = [
      { impl: async () => { throw new Error("secret or detail"); }, reason: "rpc_failed" },
      { impl: async () => JSON.stringify({ ok: true }), reason: "no_state" },
      { impl: async () => "x", reason: "not_json" },
      { impl: async () => JSON.stringify({ state: "error" }), reason: "error" },
      { impl: async () => JSON.stringify({ state: "booting" }), reason: "other_state" },
    ];

    for (const { impl, reason } of cases) {
      const calls: boolean[] = [];
      const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
      const { timers, runNext } = makeTimers();
      const fakeRoom = Object.assign(new EventEmitter(), {
        remoteParticipants: new Map([["board-desk", { identity: "board-desk" }]]),
        localParticipant: { performRpc: impl },
      }) as unknown as ReportRoom;

      bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
        room: "device",
        intake: { report: () => {} },
        journal: { heard: async () => {} },
        onStage: () => {},
        ...roomHooks("device", {
          input: { setAudioEnabled: (enable) => calls.push(enable) },
          duck: () => {},
          onStage: (stage, fields) => stages.push({ stage, fields }),
          timers,
        }),
      });
      await flushAsync();
      while (runNext() !== undefined) await flushAsync();

      expect(calls.at(-1)).toBe(true);
      expect(stages).toEqual([
        { stage: "board_input_unread", fields: { device: "desk", reason } },
      ]);
    }
  });

  it("stops the retry chain when ha.listen open or ha.standby idle arrives during a retry wait", async () => {
    // Purpose: a board report arriving while a status retry timer is waiting bumps seq and ends the retry chain without sending a second status read.
    const enc = new TextEncoder();

    // Case A: ha.listen open during retry wait.
    {
      const calls: boolean[] = [];
      const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
      const rpcCalls: string[] = [];
      const { timers, runAll } = makeTimers();
      const fakeRoom = Object.assign(new EventEmitter(), {
        remoteParticipants: new Map([["board-desk", { identity: "board-desk" }]]),
        localParticipant: {
          performRpc: async (params: { method: string }) => {
            rpcCalls.push(params.method);
            return JSON.stringify({ state: "connecting" });
          },
        },
      }) as unknown as EventEmitter & ReportRoom;

      bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
        room: "device",
        intake: { report: () => {} },
        journal: { heard: async () => {} },
        onStage: () => {},
        ...roomHooks("device", {
          input: { setAudioEnabled: (enable) => calls.push(enable) },
          duck: () => {},
          onStage: (stage, fields) => stages.push({ stage, fields }),
          timers,
        }),
      });
      await flushAsync();
      expect(rpcCalls).toEqual(["ha.call"]);

      fakeRoom.emit(RoomEvent.DataReceived, enc.encode("open"), { identity: "board-desk" }, undefined, "ha.listen");
      runAll();
      await flushAsync();

      expect(rpcCalls).toEqual(["ha.call"]);
      expect(calls.at(-1)).toBe(true);
      expect(stages).toEqual([]);
    }

    // Case B: ha.standby idle during retry wait.
    {
      const calls: boolean[] = [];
      const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
      const rpcCalls: string[] = [];
      const { pending, timers, runNext } = makeTimers();
      const fakeRoom = Object.assign(new EventEmitter(), {
        remoteParticipants: new Map([["board-desk", { identity: "board-desk" }]]),
        localParticipant: {
          performRpc: async (params: { method: string }) => {
            rpcCalls.push(params.method);
            return JSON.stringify({ state: "connecting" });
          },
        },
      }) as unknown as EventEmitter & ReportRoom;

      bindReports(new EventEmitter() as unknown as ReportSession, fakeRoom, {
        room: "device",
        intake: { report: () => {} },
        journal: { heard: async () => {} },
        onStage: () => {},
        ...roomHooks("device", {
          input: { setAudioEnabled: (enable) => calls.push(enable) },
          duck: () => {},
          onStage: (stage, fields) => stages.push({ stage, fields }),
          timers,
        }),
      });
      await flushAsync();
      expect(rpcCalls).toEqual(["ha.call"]);

      fakeRoom.emit(RoomEvent.DataReceived, enc.encode("idle"), { identity: "board-desk" }, undefined, "ha.standby");
      expect(Array.from(pending.values()).map((p) => p.ms)).toEqual([1000, 2000]);

      expect(runNext()).toBe(1000);
      await flushAsync();
      expect(rpcCalls).toEqual(["ha.call"]);
      expect(calls.at(-1)).toBe(true);
      expect(stages).toEqual([]);

      expect(runNext()).toBe(2000);
      await flushAsync();
      expect(rpcCalls).toEqual(["ha.call"]);
      expect(calls.at(-1)).toBe(false);
      expect(stages).toEqual([{ stage: "board_input_off", fields: { by: "standby" } }]);
    }
  });
});
