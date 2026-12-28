// Voice room wiring (k-devrecover-1, k-lkpage-1): `run.ts` is wiring-only and near the size limit
// (Z2), so starting the `device` and `page` rooms lives here. `createVoiceRooms()` builds the object
// early and does nothing else, so the stages before the start can name it; `start` reads `upToSeq` once,
// starts both LiveKit sessions (`device` then `page`) and retakes each room's newest pre-restart
// unanswered sentence when its first matching client shares a started session; `stop` stops the
// rooms and disposes `@livekit/rtc-node` once (d-nolater-1).
//
// Callers: `wiring/controller.ts` (create) and `wiring/start.ts` (start). A test passes a temp database.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { dispose as livekitDispose } from "@livekit/rtc-node";
import type { StandbyCause } from "../../coordinator/delivery";
import { recoverUnanswered } from "../../coordinator/recover";
import type { VoiceRoom } from "./home-llm";
import {
  startVoiceRoom,
  STOP_TIMEOUT_MS,
  withTimeout,
  type DeviceVoiceChannel,
  type VoiceRoomDeps,
} from "./session";

export type VoiceRooms = {
  /** Undefined until `start` has opened the rooms. */
  readonly device: DeviceVoiceChannel | undefined;
  readonly page: DeviceVoiceChannel | undefined;
  start(deps: VoiceRoomsStartDeps): Promise<void>;
  stop(): Promise<void>;
};

export type VoiceRoomsStartDeps = Omit<VoiceRoomDeps, "room" | "onStandby" | "onFirstBoard"> & {
  database: SqliteDatabase;
  onStandby?(conv: VoiceRoom, cause: StandbyCause): void;
  startRoom?: typeof startVoiceRoom;
  dispose?: () => Promise<void>;
};

export function createVoiceRooms(): VoiceRooms {
  let device: DeviceVoiceChannel | undefined;
  let page: DeviceVoiceChannel | undefined;
  let shutdown = livekitDispose;
  return {
    get device() { return device; },
    get page() { return page; },
    async start(deps) {
      const { database, onBoard, onMicrophone, ...roomDeps } = deps;
      const openRoom = deps.startRoom ?? startVoiceRoom;
      shutdown = deps.dispose ?? livekitDispose;
      // Read before anything starts: the bound of what an earlier process, not this one, left unanswered.
      const upToSeq = (await database.get<{ max: number }>("SELECT COALESCE(MAX(seq), 0) AS max FROM ha_events"))?.max ?? 0;

      const startRoom = (room: VoiceRoom): DeviceVoiceChannel | undefined => {
        let channel: DeviceVoiceChannel | undefined;
        channel = openRoom({
          ...roomDeps,
          room,
          ...(room === "device" ? { onBoard, onMicrophone } : {}),
          onStandby: (cause) => deps.onStandby?.(room, cause),
          onFirstBoard: () => {
            void (async () => {
              const count = await recoverUnanswered({
                conv: room,
                database,
                upToSeq,
                retake: (seq, text, tag) => channel!.retake(seq, text, tag),
                onStage: deps.onStage,
              });
              deps.onStage(`${room}_retaken`, { count });
            })().catch((error: unknown) =>
              deps.onStage(`${room}_retake_failed`, { message: error instanceof Error ? error.message : String(error) }),
            );
          },
        });
        return channel;
      };

      device = startRoom("device");
      page = startRoom("page");
    },
    async stop() {
      await Promise.all([device?.stop(), page?.stop()]);
      await withTimeout(shutdown(), STOP_TIMEOUT_MS);
    },
  };
}
