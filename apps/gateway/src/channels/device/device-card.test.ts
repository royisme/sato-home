// Proves device card notes for wake phrases, refusals, the microphone's reported state, and playing sound.

import { expect, test } from "bun:test";
import { localStamp } from "../../ops/wake";
import type { BoardMicrophoneState } from "../voice/board-input";
import { deviceCard } from "./device-card";
import type { DeviceWake, DeviceReport, DeviceRefusal } from "./device-wake";

// Updated for k-vnotes-2: recording moved to the standalone voice-notes service, so the gateway card carries no recording line.
const NOTE_1 =
  "The board has a microphone, a speaker, buttons and a light ring. While it is on it stays in its room; in standby its microphone is closed and no sound of the room reaches you. Its first button, or its wake phrase heard by a recogniser on the board, opens the microphone, and so does your speech on the board, so that the owner can answer it. While the microphone is open, every voice in the room keeps it open, whoever speaks, and what it hears reaches you as words; it closes after 15 s with no voice and none of your speech, on its first button, or when you call board_standby.";

const NO_SOUND = "No sound file plays on the board now.";

const TZ = "America/Toronto";

function fakeWake(options: {
  connected?: boolean;
  kept?: string;
  report?: DeviceReport;
  refusal?: DeviceRefusal;
}): DeviceWake {
  return {
    validPhrase: () => true,
    set: () => false,
    joined: () => {},
    report: () => options.report,
    refusal: () => options.refusal,
    kept: () => options.kept,
    connected: () => options.connected ?? false,
  };
}

// Acceptance 6(f): no report
test("device card notes for no report", () => {
  const wake = fakeWake({});
  const card = deviceCard(wake, TZ, () => "a.wav");
  expect(card.name).toBe("Room audio board");
  expect(card.state).toBe("not in its room (off or no network)");
  expect(card.notes).toEqual([
    NOTE_1,
    "The board has reported no wake phrase since the host started.",
  ]);
});

// Acceptance 6(f): report of none
test("device card notes for a report of none", () => {
  const at = 1762956000000;
  const wake = fakeWake({
    connected: true,
    report: { device: "sat-1", phrase: "", at },
  });
  const card = deviceCard(wake, TZ, () => undefined);
  expect(card.state).toBe("in its room");
  expect(card.notes).toEqual([
    NOTE_1,
    `Wake phrase the board reported when the board last answered (${localStamp(at, TZ)}): none; only the button wakes it.`,
    NO_SOUND,
  ]);
});

// Acceptance 6(f): report equal to kept phrase
test("device card notes for a report equal to the kept phrase", () => {
  const at = 1762956000000;
  const wake = fakeWake({
    connected: true,
    kept: "xiao an",
    report: { device: "sat-1", phrase: "xiao an", at },
  });
  const card = deviceCard(wake, TZ, () => undefined);
  expect(card.notes).toEqual([
    NOTE_1,
    `Wake phrase the board reported when the board last answered (${localStamp(at, TZ)}): "xiao an".`,
    NO_SOUND,
  ]);
});

// Acceptance 6(f): kept phrase not yet taken
test("device card notes for a kept phrase not yet taken", () => {
  const at = 1762956000000;
  const wake = fakeWake({
    connected: true,
    kept: "xiao an",
    report: { device: "sat-1", phrase: "", at },
  });
  const card = deviceCard(wake, TZ, () => undefined);
  expect(card.notes).toEqual([
    NOTE_1,
    `Wake phrase the board reported when the board last answered (${localStamp(at, TZ)}): none; only the button wakes it.`,
    'Phrase you set: "xiao an". The board takes it at its next connection.',
    NO_SOUND,
  ]);
});

// Acceptance 6(f): refusal
test("device card notes for a refusal", () => {
  const atReport = 1762956000000;
  const atRefusal = 1762956060000;
  const wake = fakeWake({
    connected: true,
    kept: "xiao an",
    report: { device: "sat-1", phrase: "", at: atReport },
    refusal: { phrase: "xiao an", at: atRefusal },
  });
  const card = deviceCard(wake, TZ, () => undefined);
  expect(card.notes).toEqual([
    NOTE_1,
    `Wake phrase the board reported when the board last answered (${localStamp(atReport, TZ)}): none; only the button wakes it.`,
    `The board's recogniser refused the phrase you set, "xiao an", at ${localStamp(atRefusal, TZ)}; the board still holds the phrase above.`,
    NO_SOUND,
  ]);
});

// k-heardfacts-2: the microphone line follows all wake-phrase notes.
test("renders each reported microphone state with whole elapsed seconds", () => {
  const at = 1762956000000;
  const wake = fakeWake({ connected: true, kept: "xiao an" });
  const cases: Array<[BoardMicrophoneState, string]> = [
    [{ open: true, cause: "speech", at }, "Its microphone has been open for 2 s; your speech on the board opened it."],
    [{ open: true, cause: "wake", at }, "Its microphone has been open for 2 s; its wake phrase opened it."],
    [{ open: true, cause: "button", at }, "Its microphone has been open for 2 s; its first button opened it."],
    [{ open: true, cause: "unknown", at }, "Its microphone has been open for 2 s."],
    [{ open: false }, "Its microphone is closed."],
  ];
  for (const [microphone, line] of cases) {
    expect(deviceCard(wake, TZ, () => undefined, microphone, at + 2999).notes).toEqual([
      NOTE_1,
      "The board has reported no wake phrase since the host started.",
      'Phrase you set: "xiao an". The board takes it at its next connection.',
      line,
      NO_SOUND,
    ]);
  }
});

test("omits the microphone line when the board is absent or has no report", () => {
  const wake = fakeWake({ connected: true });
  const wakeNote = "The board has reported no wake phrase since the host started.";
  expect(deviceCard(wake, TZ, () => undefined, undefined).notes).toEqual([NOTE_1, wakeNote, NO_SOUND]);
  expect(deviceCard(fakeWake({}), TZ, () => undefined, { open: false }).notes).toEqual([NOTE_1, wakeNote]);
});

// k-devctl-1: playing sound line appears only while the board is in its room (recording line removed by k-vnotes-2).
test("sound line renders when connected, and not when disconnected", () => {
  const at = 1762956000000;
  const wake = fakeWake({ connected: true, report: { device: "sat-1", phrase: "xiao an", at } });
  const cardPlaying = deviceCard(wake, TZ, () => "rain.wav");
  expect(cardPlaying.notes.at(-1)).toBe('A sound file plays on the board now: "rain.wav".');

  const cardIdle = deviceCard(wake, TZ, () => undefined);
  expect(cardIdle.notes.at(-1)).toBe(NO_SOUND);

  const cardDisconnected = deviceCard(fakeWake({ connected: false }), TZ, () => "rain.wav");
  expect(cardDisconnected.notes.at(-1)).toBe("The board has reported no wake phrase since the host started.");
});
