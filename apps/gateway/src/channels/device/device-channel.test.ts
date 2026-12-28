// Purpose: proves createDeviceChannel wires wake, card, door and tools on one registry, and roomHooks feeds microphone reports to its card.

import { expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRegistry } from "@earendil-works/pi-durable";
import { RoomEvent } from "@livekit/rtc-node";
import { channelToolsExtension } from "../channel-tools";
import { roomHooks } from "../voice/board-input";
import { bindReports } from "../voice/room-reports";
import { createDeviceChannel } from "./device-channel";

const BOARD_TOOLS_RAW = readFileSync(
  resolve(import.meta.dir, "../../../../../packages/protocol/fixtures/board-tools.json"),
  "utf8",
);
const FIRST_FIXTURE_TOOL = (
  JSON.parse(BOARD_TOOLS_RAW) as { tools: Array<{ name: string }> }
).tools[0]!.name;

const flushMicrotasks = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

it("exposes fixture board_* tools alongside device_* tools via door and returns not-in-room error after leave", async () => {
  const root = mkdtempSync(join(tmpdir(), "ha-device-channel-"));
  const home = join(root, "home");
  const homeRoot = join(root, "agent-home");
  try {
    const registry = createRegistry();
    const channel = createDeviceChannel({
      registry,
      home,
      timeZone: () => "UTC",
      sound: () => undefined,
      homeRoot,
    });
    registry.install(channelToolsExtension([channel.tools]));

    expect(channel.tools.tools().some((tool) => tool.name.startsWith("device_"))).toBe(true);

    channel.joined({
      device: "desk",
      call: async (phrase) => phrase,
      rpc: async (method) => {
        if (method === "ha.tools") return BOARD_TOOLS_RAW;
        throw new Error(`unexpected rpc ${method}`);
      },
    });
    channel.linkReady("desk", async (method) => {
      if (method === "ha.tools") return BOARD_TOOLS_RAW;
      throw new Error(`unexpected ask ${method}`);
    });
    await flushMicrotasks();

    const expectedName = `board_${FIRST_FIXTURE_TOOL}`;
    expect(channel.door.list().tools.some((tool) => tool.name === expectedName)).toBe(true);
    expect(channel.tools.tools().some((tool) => tool.name.startsWith("device_"))).toBe(true);

    channel.joined(undefined);
    expect(await channel.door.call(expectedName, {})).toEqual({
      ok: false,
      text: "The board is not in its room now (off or no network), so nothing was sent.",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("reports the microphone through roomHooks for the current board connection", async () => {
  const root = mkdtempSync(join(tmpdir(), "ha-device-channel-"));
  try {
    const channel = createDeviceChannel({
      registry: createRegistry(),
      home: join(root, "home"),
      timeZone: () => "UTC",
      sound: () => undefined,
      homeRoot: join(root, "agent-home"),
    });
    const board = { identity: "board-desk" };
    const room = Object.assign(new EventEmitter(), {
      localParticipant: {
        // LiveKit's performRpc resolves to a string, which carries the board's JSON status.
        performRpc: async () => '{"state":"standby"}',
        publishData: async () => {},
      },
    });
    const delivered: string[] = [];
    const reports = bindReports(new EventEmitter(), room, {
      room: "device",
      intake: { report: () => {} },
      journal: { heard: async () => {} },
      onStage: () => {},
      sends: { after: () => () => {} },
      ...roomHooks("device", {
        input: { setAudioEnabled: () => {} },
        duck: () => {},
        onBoard: channel.joined,
        onMicrophone: channel.microphoneReported,
        onStandby: (cause) => delivered.push(cause),
        onStage: () => {},
        timers: { set: () => undefined, clear: () => {} },
      }),
    });
    const data = (topic: string, text: string) =>
      room.emit(RoomEvent.DataReceived, new TextEncoder().encode(text), board, undefined, topic);
    const microphoneLine = () => channel.tools.card().notes.find((note) => note.startsWith("Its microphone"));

    room.emit(RoomEvent.ParticipantConnected, board);
    await flushMicrotasks();
    expect(microphoneLine()).toBeUndefined();
    data("ha.listen", "speech");
    expect(microphoneLine()).toMatch(/^Its microphone has been open for \d+ s; your speech on the board opened it\.$/);
    data("ha.standby", "button");
    expect(microphoneLine()).toBe("Its microphone is closed.");
    expect(delivered).toEqual(["button"]);

    data("ha.listen", "speech");
    data("ha.standby", "agent");
    expect(microphoneLine()).toBe("Its microphone is closed.");
    expect(delivered).toEqual(["button"]);

    data("ha.listen", "open");
    expect(microphoneLine()).toMatch(/^Its microphone has been open for \d+ s\.$/);
    room.emit(RoomEvent.ParticipantDisconnected, board);
    expect(microphoneLine()).toBeUndefined();
    room.emit(RoomEvent.ParticipantConnected, board);
    await flushMicrotasks();
    expect(microphoneLine()).toBeUndefined();
    reports.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
