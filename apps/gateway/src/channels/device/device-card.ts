// The device channel's host card (k-wakephrase-1).
// Shows the board's connection, capabilities, wake phrase, and, when it is in its room, the
// microphone's latest reported state (k-heardfacts-2) and the sound file that plays (k-devctl-1).
//
// Callers: `channels/device/device-channel.ts`, tests.

import { localStamp } from "../../ops/wake";
import type { ChannelCard } from "../channel-tools";
import type { BoardMicrophoneState } from "../voice/board-input";
import type { ListenCause } from "../voice/room-reports";
import type { DeviceWake } from "./device-wake";

/** The opener stays unspecified for reports from firmware that sends only `open`. */
const MICROPHONE_OPENERS: Record<ListenCause, string> = {
  speech: "; your speech on the board opened it.",
  wake: "; its wake phrase opened it.",
  button: "; its first button opened it.",
  unknown: ".",
};

export function deviceCard(
  wake: DeviceWake,
  timeZone: string,
  playing: () => string | undefined,
  microphone?: BoardMicrophoneState,
  now = Date.now(),
): ChannelCard {
  const connected = wake.connected();
  const state = connected ? "in its room" : "not in its room (off or no network)";

  // How the microphone stays open and closes, and the board_standby tool k-boardstandby-1 gives it (k-heardfacts-1).
  // The 15 s is the board's own idle close: SAT_MIC_IDLE_CLOSE_MS, apps/esp32/components/sat_core/sat_mic_gate.h:10.
  const note1 =
    "The board has a microphone, a speaker, buttons and a light ring. While it is on it stays in its room; in standby its microphone is closed and no sound of the room reaches you. Its first button, or its wake phrase heard by a recogniser on the board, opens the microphone, and so does your speech on the board, so that the owner can answer it. While the microphone is open, every voice in the room keeps it open, whoever speaks, and what it hears reaches you as words; it closes after 15 s with no voice and none of your speech, on its first button, or when you call board_standby.";

  const report = wake.report();
  let note2: string;
  if (report === undefined) {
    note2 = "The board has reported no wake phrase since the host started.";
  } else if (report.phrase === "") {
    note2 = `Wake phrase the board reported when the board last answered (${localStamp(report.at, timeZone)}): none; only the button wakes it.`;
  } else {
    note2 = `Wake phrase the board reported when the board last answered (${localStamp(report.at, timeZone)}): "${report.phrase}".`;
  }

  const notes = [note1, note2];

  const kept = wake.kept();
  if (kept !== undefined && (report === undefined || kept !== report.phrase)) {
    const refusal = wake.refusal();
    if (refusal !== undefined) {
      notes.push(
        `The board's recogniser refused the phrase you set, "${kept}", at ${localStamp(refusal.at, timeZone)}; the board still holds the phrase above.`,
      );
    } else {
      notes.push(`Phrase you set: "${kept}". The board takes it at its next connection.`);
    }
  }

  if (connected) {
    if (microphone?.open) {
      const seconds = Math.floor((now - microphone.at) / 1000);
      notes.push(`Its microphone has been open for ${seconds} s${MICROPHONE_OPENERS[microphone.cause]}`);
    } else if (microphone !== undefined) {
      notes.push("Its microphone is closed.");
    }

    // k-devctl-1: what the board's speaker plays now.
    const playingName = playing();
    notes.push(playingName === undefined ? "No sound file plays on the board now." : `A sound file plays on the board now: "${playingName}".`);
  }

  return {
    name: "Room audio board",
    state,
    notes,
  };
}
