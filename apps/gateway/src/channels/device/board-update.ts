// The gateway's update of the board's firmware over the link (k-otapath-1, docs/arch/channels.md 15.1,
// "Updates over the air"): it keeps one image in memory while the relay's `update` call runs, and
// serves it to that device only. It decides no content and limits no spend.
//
// Callers: `channels/page/device-server.ts` (builds it, serves `image`), `channels/page/board-update-route.ts`
// (calls `send`), `scripts/board-ota.ts` (reads the image id with `imageId`) and `board-update.test.ts`.

import { RpcError } from "@livekit/rtc-node";
import { createStageLog, type Stage } from "../../ops/log";
import { errMessage } from "../voice/room-reports";
import type { BoardLinkHub } from "./board-link";

/** The relay's own call that makes the board fetch and install an image. */
export const UPDATE_METHOD = "update";
/** How long the gateway waits for the board's answer to `update`. */
export const UPDATE_TIMEOUT_MS = 90_000;
/** The app slot of `apps/esp32/partitions.csv` (k-fwota-1): a larger image cannot be installed. */
export const APP_SLOT_BYTES = 0x400000;

/** Offset and length of the build's ELF SHA-256 in an app image (esptool `--elf-sha256-offset 0xb0`). */
const ELF_SHA_OFFSET = 0xb0;
const ELF_SHA_END = 0xd0;
/** The first byte of an ESP app image and the magic word of its app description (little-endian at 0x20). */
const IMAGE_MAGIC_BYTE = 0xe9;
const APP_DESC_MAGIC = 0xabcd5432;
const APP_DESC_OFFSET = 0x20;

export type UpdateAnswer = {
  status: 200 | 400 | 409 | 504;
  body: { device?: string; image?: string; installed?: true; error?: string };
};

export type BoardUpdate = {
  send(bytes: Uint8Array<ArrayBuffer>): Promise<UpdateAnswer>;
  /** The kept bytes while an update runs for that device with that id, else undefined. */
  image(device: string, id: string): Uint8Array<ArrayBuffer> | undefined;
};

/** The image's id (64 lower-case hex digits of the ELF SHA-256 the build wrote into it), or null when it is not an app image. */
export function imageId(bytes: Uint8Array): string | null {
  if (bytes.length < ELF_SHA_END || bytes[0] !== IMAGE_MAGIC_BYTE) return null;
  const magic = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(APP_DESC_OFFSET, true);
  if (magic !== APP_DESC_MAGIC) return null;
  return Array.from(bytes.subarray(ELF_SHA_OFFSET, ELF_SHA_END), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createBoardUpdate(options: { hub: Pick<BoardLinkHub, "linked" | "call">; onStage?: Stage }): BoardUpdate {
  const { hub } = options;
  const onStage = options.onStage ?? createStageLog("channels/device/board-update.ts");
  let current: { device: string; id: string; bytes: Uint8Array<ArrayBuffer> } | undefined;

  return {
    async send(bytes) {
      const id = imageId(bytes);
      if (id === null) return { status: 400, body: { error: "not an app image" } };
      if (bytes.length > APP_SLOT_BYTES) return { status: 400, body: { error: "larger than an app slot" } };
      if (current !== undefined) return { status: 409, body: { error: "an update is running" } };
      const linked = hub.linked();
      if (linked.length === 0) return { status: 409, body: { error: "no board linked" } };
      if (linked.length > 1) return { status: 409, body: { error: `${linked.length} boards linked` } };
      const device = linked[0]!;
      current = { device, id, bytes };
      onStage("board_update_sent", { device, image: id });
      let answer: UpdateAnswer;
      let error: string | undefined;
      try {
        await hub.call(device, UPDATE_METHOD, JSON.stringify({ image: id }), UPDATE_TIMEOUT_MS);
        answer = { status: 200, body: { device, image: id, installed: true } };
      } catch (caught) {
        if (caught instanceof RpcError && caught.code === RpcError.ErrorCode.APPLICATION_ERROR) {
          error = caught.message;
          answer = { status: 409, body: { device, image: id, error } };
        } else {
          error = `no answer from the board: ${errMessage(caught)}`;
          answer = { status: 504, body: { device, image: id, error } };
        }
      } finally {
        current = undefined;
      }
      onStage("board_update_done", { device, image: id, ok: error === undefined, ...(error === undefined ? {} : { error }) });
      return answer;
    },
    image(device, id) {
      if (current === undefined || current.device !== device || current.id !== id) return undefined;
      onStage("board_image_served", { device, image: id, bytes: current.bytes.length });
      return current.bytes;
    },
  };
}
