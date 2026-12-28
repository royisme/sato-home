// Device channel wiring (k-boardtools-1): owns the channel's wake and microphone state, host card,
// device door, channel tools, and board-declared tools bridge under one `createDeviceChannel` factory.
// Holds no decision of its own; splits device construction out of `run.ts` (Z1, Z2).
//
// Callers: `run.ts`, tests (passing temp roots and `createRegistry()`).

import type { Registry } from "@earendil-works/pi-durable";
import { createStageLog } from "../../ops/log";
import type { ChannelTools } from "../channel-tools";
import type { BoardMicrophoneState } from "../voice/board-input";
import type { DeviceSound } from "../voice/media-output";
import type { RoomBoard } from "../voice/room-reports";
import { createDeviceBoard, type BoardAsk } from "./device-board";
import { deviceCard } from "./device-card";
import { createDeviceDoor, type DeviceDoor } from "./device-door";
import { createDeviceTools } from "./device-tools";
import { createDeviceWake } from "./device-wake";

export type DeviceChannelDeps = {
  registry: Registry;
  home: string;
  timeZone(): string;
  sound(): DeviceSound | undefined;
  homeRoot: string;
};

export type DeviceChannel = {
  door: DeviceDoor;
  /** Registered in the tool catalog, which lists its card for the home card (d-nolater-2). */
  tools: ChannelTools;
  joined(board: RoomBoard | undefined): void;
  microphoneReported(state: BoardMicrophoneState): void;
  /** The board's link relay is ready: its tools are asked over that link (d-toolsready-1). */
  linkReady(device: string, ask: BoardAsk): void;
};

export function createDeviceChannel(deps: DeviceChannelDeps): DeviceChannel {
  const wake = createDeviceWake({ home: deps.home });
  const board = createDeviceBoard({ install: (extension) => deps.registry.install(extension) });
  let microphone: BoardMicrophoneState | undefined;
  const card = () => deviceCard(wake, deps.timeZone(), () => deps.sound()?.current(), microphone);
  return {
    door: createDeviceDoor({ registry: deps.registry, card, onStage: createStageLog("channels/device/device-door.ts") }),
    tools: { ...createDeviceTools(wake, { sound: deps.sound, homeRoot: deps.homeRoot }), card },
    joined(next: RoomBoard | undefined) {
      microphone = undefined;
      wake.joined(next);
      board.joined(next);
    },
    microphoneReported(state) {
      if (wake.connected()) microphone = state;
    },
    linkReady(device: string, ask: BoardAsk) {
      board.linkReady(device, ask);
    },
  };
}
