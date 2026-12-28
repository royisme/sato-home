// Purpose: proves device channel tools (wake phrase, play/stop audio) register deferred, enforce safe paths, and emit exact receipts and descriptions (recording tools removed by k-vnotes-2).

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelToolsExtension } from "../channel-tools";
import type { DeviceSound, PlayResult } from "../voice/media-output";
import {
  createDeviceTools,
  DEVICE_PLAY_AUDIO_DESCRIPTION,
  DEVICE_SET_WAKE_PHRASE_DESCRIPTION,
  DEVICE_STOP_AUDIO_DESCRIPTION,
  type DeviceAudioDeps,
} from "./device-tools";
import { validPhrase } from "./device-wake";

const tempRoots: string[] = [];
afterEach(() => {
  while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

function makeAudioFixture(): {
  homeRoot: string;
  audioDeps: (soundFn?: () => DeviceSound | undefined) => DeviceAudioDeps;
} {
  const base = mkdtempSync(join(tmpdir(), "ha-device-tools-"));
  tempRoots.push(base);
  const homeRoot = join(base, "home");
  const outside = join(base, "outside");
  mkdirSync(join(homeRoot, "sounds"), { recursive: true });
  mkdirSync(join(homeRoot, "workspace/audio-service/library"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(homeRoot, "sounds/sleep.mp3"), "audio");
  writeFileSync(join(homeRoot, "wake.wav"), "audio");
  writeFileSync(join(homeRoot, "workspace/audio-service/library/sleep.wav"), "audio");
  const outsideFile = join(outside, "secret.mp3");
  writeFileSync(outsideFile, "audio");
  symlinkSync(outsideFile, join(homeRoot, "escape-link.mp3"));
  return {
    homeRoot,
    audioDeps: (soundFn = () => undefined) => ({
      sound: soundFn,
      homeRoot,
    }),
  };
}

// Acceptance 6(g): channels extension lists device tools as deferred when listener is on, not when off
test("channels extension lists device tools as deferred when on, and not when off", () => {
  const fakeWake = {
    validPhrase,
    set: () => false,
  };
  const { audioDeps } = makeAudioFixture();
  const toolsOn = channelToolsExtension([{ ...createDeviceTools(fakeWake, audioDeps()), card: () => ({ name: "Device", state: "ok", notes: [] }) }]);
  // Recording tools were removed by k-vnotes-2 (voice notes moved to their own service).
  for (const name of [
    "device_set_wake_phrase",
    "device_play_audio",
    "device_stop_audio",
  ]) {
    expect(toolsOn.tools?.some((t) => t.name === name && t.deferred === true)).toBe(true);
  }

  const toolsOff = channelToolsExtension([]);
  for (const name of [
    "device_set_wake_phrase",
    "device_play_audio",
    "device_stop_audio",
  ]) {
    expect(toolsOff.tools?.some((t) => t.name === name)).toBe(false);
  }
});

// Acceptance 6(g): the exact return strings of step 3
test("device_set_wake_phrase returns the exact strings of step 3", async () => {
  let sentResult = false;
  let lastSetPhrase = "";
  const fakeWake = {
    validPhrase,
    set: (phrase: string) => {
      lastSetPhrase = phrase;
      return sentResult;
    },
  };
  const { audioDeps } = makeAudioFixture();

  const channelTools = createDeviceTools(fakeWake, audioDeps());
  const tool = channelTools.tools()[0]!;
  type Exec = (input: { phrase: string }) => Promise<{ output: { type: "text"; text: string }[] }>;
  const execute = tool.execute as Exec;

  // 1. Not valid
  const resInvalid = await execute({ phrase: "Invalid_123" });
  expect(resInvalid.output[0]!.text).toBe(
    "Not kept: the phrase must be lowercase letters, words separated by one space, at most 63 characters, or empty.",
  );

  // 2. Kept and sent
  sentResult = true;
  const resSent = await execute({ phrase: "ni hao xiao zhi" });
  expect(lastSetPhrase).toBe("ni hao xiao zhi");
  expect(resSent.output[0]!.text).toBe(
    'Kept "ni hao xiao zhi". A board in the room was sent it; the host card states the phrase the board reports.',
  );

  // 3. Kept, not sent
  sentResult = false;
  const resNotSent = await execute({ phrase: "ni hao xiao zhi" });
  expect(resNotSent.output[0]!.text).toBe(
    'Kept "ni hao xiao zhi". No board is in the room; it gets the phrase when it joins.',
  );

  // Empty phrase: sent
  sentResult = true;
  const resEmptySent = await execute({ phrase: "" });
  expect(resEmptySent.output[0]!.text).toBe(
    "Kept no phrase: only the button wakes the board. A board in the room was sent it; the host card states the phrase the board reports.",
  );

  // Empty phrase: not sent
  sentResult = false;
  const resEmptyNotSent = await execute({ phrase: "" });
  expect(resEmptyNotSent.output[0]!.text).toBe(
    "Kept no phrase: only the button wakes the board. No board is in the room; it gets the phrase when it joins.",
  );
});

// Purpose: verify exact device_play_audio and device_stop_audio receipts and that outside paths never call sound().
test("device_play_audio and device_stop_audio enforce safe paths and return exact receipts", async () => {
  const { audioDeps } = makeAudioFixture();
  const playCalls: Array<{ path: string; name: string }> = [];
  let nextResult: PlayResult = { ok: true };
  let stopResult: string | undefined;
  let currentSound: DeviceSound | undefined = {
    async play(path, name) {
      playCalls.push({ path, name });
      return nextResult;
    },
    stop: () => stopResult,
    current: () => undefined, // k-devctl-1: the card's note, unused by these tools.
  };

  let soundCalls = 0;
  const tools = createDeviceTools({ validPhrase, set: () => false }, audioDeps(() => {
    soundCalls += 1;
    return currentSound;
  })).tools();
  const playTool = tools.find((t) => t.name === "device_play_audio")!;
  const stopTool = tools.find((t) => t.name === "device_stop_audio")!;
  type PlayExec = (input: { path: string }) => Promise<{ output: { type: "text"; text: string }[] }>;
  type StopExec = (input: Record<string, never>) => Promise<{ output: { type: "text"; text: string }[] }>;
  const execPlay = playTool.execute as PlayExec;
  const execStop = stopTool.execute as StopExec;

  // Dangerous / outside-root paths are refused before sound() is read.
  expect((await execPlay({ path: "../outside/secret.mp3" })).output[0]!.text).toBe(
    "Not played: outside your home directory.",
  );
  expect((await execPlay({ path: "escape-link.mp3" })).output[0]!.text).toBe(
    "Not played: outside your home directory.",
  );
  expect((await execPlay({ path: "/etc/passwd" })).output[0]!.text).toBe("Not played: absolute path.");
  expect((await execPlay({ path: "sounds" })).output[0]!.text).toBe("Not played: not a regular file.");
  expect(playCalls).toEqual([]);
  expect(soundCalls).toBe(0);

  // Valid paths resolve against the agent home and keep the existing receipts.
  expect((await execPlay({ path: "sounds/sleep.mp3" })).output[0]!.text).toBe(
    "Playing sleep.mp3 on the board.",
  );
  expect(playCalls[0]!.name).toBe("sleep.mp3");

  nextResult = { ok: true, replaced: "sleep.mp3" };
  expect((await execPlay({ path: "wake.wav" })).output[0]!.text).toBe(
    "Playing wake.wav on the board. It replaced sleep.mp3.",
  );

  nextResult = { ok: true, pending: true };
  expect((await execPlay({ path: "wake.wav" })).output[0]!.text).toBe(
    "Started wake.wav; no audio was decoded in the first 300 ms.",
  );

  nextResult = { ok: false, reason: "Invalid data found when processing input" };
  expect((await execPlay({ path: "sounds/sleep.mp3" })).output[0]!.text).toBe(
    "Not played: Invalid data found when processing input.",
  );

  // 4. device_stop_audio receipts (playing vs nothing playing vs no board)
  stopResult = "wake.wav";
  expect((await execStop({})).output[0]!.text).toBe("Stopped wake.wav.");
  stopResult = undefined;
  expect((await execStop({})).output[0]!.text).toBe("Nothing was playing.");

  currentSound = undefined;
  expect((await execPlay({ path: "sounds/sleep.mp3" })).output[0]!.text).toBe(
    "Not played: no board is in the room.",
  );
  expect((await execStop({})).output[0]!.text).toBe("Nothing was playing.");
});

// Purpose: proves nested home files, including a sparse file over 20 MB, reach sound().play (k-devplay-2).
test("device_play_audio plays nested home files without a size cap", async () => {
  const { homeRoot, audioDeps } = makeAudioFixture();
  const path = "workspace/audio-service/library/sleep.wav";
  const playCalls: Array<{ path: string; name: string }> = [];
  const tools = createDeviceTools({ validPhrase, set: () => false }, audioDeps(() => ({
    async play(path, name) {
      playCalls.push({ path, name });
      return { ok: true };
    },
    stop: () => undefined,
    current: () => undefined,
  }))).tools();
  const playTool = tools.find((tool) => tool.name === "device_play_audio")!;
  type PlayExec = (input: { path: string }) => Promise<{ output: { type: "text"; text: string }[] }>;
  const execPlay = playTool.execute as PlayExec;

  expect((await execPlay({ path })).output[0]!.text).toBe("Playing sleep.wav on the board.");
  truncateSync(join(homeRoot, path), 21 * 1024 * 1024);
  expect((await execPlay({ path })).output[0]!.text).toBe("Playing sleep.wav on the board.");
  expect(playCalls).toEqual([
    { path: realpathSync(join(homeRoot, path)), name: "sleep.wav" },
    { path: realpathSync(join(homeRoot, path)), name: "sleep.wav" },
  ]);
});

// Purpose: verify the exact exported descriptions and single-line single-space formatting on all device tools.
test("device tool descriptions equal their exported constants and are single-line", () => {
  const { audioDeps } = makeAudioFixture();
  const tools = createDeviceTools({ validPhrase, set: () => false }, audioDeps()).tools();
  const byName = new Map(tools.map((t) => [t.name, t.description]));

  // Recording sentence and recording tool checks removed by k-vnotes-2.
  expect(DEVICE_SET_WAKE_PHRASE_DESCRIPTION).toBe(
    "Sets the phrase the room audio board listens for while its microphone is closed. Hearing the phrase opens the microphone, as the board's button does. The board wakes only on the one phrase its trained wake-word model knows, and it compares the phrase you give with that phrase letter for letter: give it exactly as the model spells it, in lowercase letters with words separated by one space, at most 63 characters, and not respelled. An empty phrase leaves only the button. The board refuses any other phrase and keeps the one it holds, because a new phrase needs a newly trained model in the board's firmware. The board reports only the phrase it holds, so while it holds none, nothing it reports names its model's phrase. A board in the room gets the phrase at once, and a board that is not gets it when it joins; the host card states the phrase the board last reported, and a refusal. Any voice that says the phrase wakes the board. While the microphone is open the board sends the room's sound to the host; it closes 15 s after the last speech and the last reply. Returns the phrase that was kept and whether a board in the room was sent it.",
  );
  expect(DEVICE_SET_WAKE_PHRASE_DESCRIPTION).not.toContain("pinyin");
  expect(DEVICE_SET_WAKE_PHRASE_DESCRIPTION).not.toContain("Mandarin");
  expect(byName.get("device_set_wake_phrase")).toBe(DEVICE_SET_WAKE_PHRASE_DESCRIPTION);
  expect(byName.get("device_play_audio")).toBe(DEVICE_PLAY_AUDIO_DESCRIPTION);
  expect(tools.find((tool) => tool.name === "device_play_audio")!.parameters).toEqual({
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  });
  expect(DEVICE_PLAY_AUDIO_DESCRIPTION).toContain("path is relative to your run directory; a path outside it is not played.");
  expect(DEVICE_PLAY_AUDIO_DESCRIPTION).not.toContain("task_id");
  expect(DEVICE_PLAY_AUDIO_DESCRIPTION).not.toContain("features directory");
  expect(byName.get("device_stop_audio")).toBe(DEVICE_STOP_AUDIO_DESCRIPTION);

  for (const text of [
    DEVICE_PLAY_AUDIO_DESCRIPTION,
    DEVICE_STOP_AUDIO_DESCRIPTION,
  ]) {
    expect(text).not.toContain("\n");
    expect(text).not.toContain("  ");
  }
});

