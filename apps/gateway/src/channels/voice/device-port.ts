// The delivery port and the sound controls of a voice room (moved from `session.ts` in k-boardstandby-1, behaviour
// unchanged but for the send watch): `createDevicePort` speaks one text on the room's session and reports whether
// the owner cut it, and marks each send on the room's `SendWatch` (k-boardstandby-1); `createDeviceSound` plays sound
// files on the room's output (k-devplay-1).
//
// Callers: `channels/voice/session.ts` and `session.test.ts`.

import type { DeliveryPort } from "../../coordinator/delivery";
import type { SendWatch } from "./agent-standby";
import { heardPart, type SpeechRate } from "./heard-part";
import type { VoiceRoom } from "./home-llm";
import { openAudioFile } from "./media-file";
import type { DeviceSound, MediaOutput, PlayResult, SpeechFinish } from "./media-output";
import { errMessage, type ReportSession } from "./room-reports";

export const ROOM_AUDIO_SAMPLE_RATE = 24000;
const PORT_ABSENT_REASON: Record<VoiceRoom, string> = {
  device: "the board is not in the room",
  page: "the page is not in the room",
};

export type VoiceSessionLike = ReportSession & {
  say(text: string, options?: { allowInterruptions?: boolean; addToChatCtx?: boolean }): { interrupted: boolean; waitForPlayout(): Promise<void> };
};

/** Build the delivery port when both a matching client and an active session are present, else `undefined`. */
export function createDevicePort(options: {
  room?: VoiceRoom;
  hasBoard: () => boolean;
  session: () => VoiceSessionLike | undefined;
  /** What the room measured for the last speech segment, and this room's speaking rate (d-heardpart-1); without it `send` reports only whether the owner cut. */
  heard?: { last: () => SpeechFinish | undefined; rate: SpeechRate };
  /** The room's watch of device sends, shared by every port of the room, so a held `agent` standby waits for the last one (k-boardstandby-1). */
  sends?: Pick<SendWatch, "begin" | "end">;
}): DeliveryPort | undefined {
  const absentReason = PORT_ABSENT_REASON[options.room ?? "device"];
  if (!options.session() || !options.hasBoard()) return undefined;
  return {
    async send(text: string) {
      const active = options.session();
      if (!active || !options.hasBoard()) return { ok: false, reason: absentReason };
      options.sends?.begin();
      try {
        const before = options.heard?.last();
        const handle = active.say(text, { allowInterruptions: true, addToChatCtx: false });
        await handle.waitForPlayout();
        // A finish equal to the one before `say` is an earlier segment's, for example when the owner cut this speech before any audio reached the room (d-heardpart-1).
        const finish = options.heard?.last();
        const fresh = finish === undefined || finish === before ? undefined : finish;
        const rate = options.heard?.rate;
        if (handle.interrupted) {
          return fresh === undefined || rate === undefined ? { ok: true, cut: true } : { ok: true, cut: true, heard: heardPart(text, fresh.played, rate.rate()) };
        }
        if (fresh !== undefined && !fresh.interrupted) rate?.add(text, fresh.played);
        return { ok: true, cut: handle.interrupted };
      } catch (error) {
        return { ok: false, reason: errMessage(error) };
      } finally {
        options.sends?.end();
      }
    },
  };
}

/** Build sound playback controls when a started session and a board share the room, else `undefined`. */
export function createDeviceSound(options: {
  hasBoard: () => boolean;
  started: () => boolean;
  output: () => MediaOutput | undefined;
  openFile?: typeof openAudioFile;
}): DeviceSound | undefined {
  const out = options.output();
  if (!options.started() || !options.hasBoard() || out === undefined) return undefined;
  const open = options.openFile ?? openAudioFile;
  return {
    async play(path: string, name: string): Promise<PlayResult> {
      const opened = await open(path, out.sampleRate ?? ROOM_AUDIO_SAMPLE_RATE);
      if (!opened.ok) return opened;
      if (!options.started() || !options.hasBoard() || options.output() !== out) {
        opened.frames.close();
        return { ok: false, reason: "no board is in the room" };
      }
      const replaced = out.play(opened.frames, name);
      return {
        ok: true,
        ...(opened.pending ? { pending: true } : {}),
        ...(replaced === undefined ? {} : { replaced }),
      };
    },
    stop: () => options.output()?.stop(),
    current: () => options.output()?.current(), // k-devctl-1: the card states what plays now.
  };
}

