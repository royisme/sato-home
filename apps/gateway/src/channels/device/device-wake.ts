// The wake phrase rule for the room audio board (k-wakephrase-1, k-lkwake-1).
// The agent sets the phrase through `device_set_wake_phrase`; the host keeps it in
// `<home>/device-wake.json`, sends it to the board only through the room RPC (`ha.set_wake_phrase`)
// when the board joins or is in the room, and states the reported phrase on the device card. No
// guard is added; only the phrase's form is checked, and the board decides which phrase it takes.
//
// Callers: `channels/device/device-tools.ts`, `channels/device/device-card.ts`, `channels/device/device-channel.ts`.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createStageLog } from "../../ops/log";

/**
 * Words of lowercase letters separated by single spaces, at most 63 characters.
 * An empty phrase is also accepted (leaves only the button).
 */
const PHRASE_REGEX = /^[a-z]+( [a-z]+)*$/;

export function validPhrase(text: string): boolean {
  if (text === "") return true;
  if (text.length > 63) return false;
  return PHRASE_REGEX.test(text);
}

const RETRY_DELAYS_MS = [1000, 2000] as const;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export type DeviceWakeDeps = {
  home: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type DeviceReport = {
  device: string;
  phrase: string;
  at: number;
};

export type DeviceRefusal = {
  phrase: string;
  at: number;
};

export type WakeBoard = {
  device: string;
  call(phrase: string): Promise<string>;
};

export type DeviceWake = {
  validPhrase(text: string): boolean;
  set(phrase: string): boolean;
  joined(board: WakeBoard | undefined): void;
  report(): DeviceReport | undefined;
  refusal(): DeviceRefusal | undefined;
  kept(): string | undefined;
  connected(): boolean;
};

export function createDeviceWake(deps: DeviceWakeDeps): DeviceWake {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const stage = createStageLog("channels/device/device-wake.ts");
  const filePath = join(deps.home, "device-wake.json");

  let keptPhrase: string | undefined = undefined;
  let lastReport: DeviceReport | undefined = undefined;
  let recordedRefusal: DeviceRefusal | undefined = undefined;
  let roomBoard: WakeBoard | undefined = undefined;

  try {
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === "object" && parsed !== null && "phrase" in parsed && typeof (parsed as { phrase: unknown }).phrase === "string") {
        const phrase = (parsed as { phrase: string }).phrase;
        if (validPhrase(phrase)) {
          keptPhrase = phrase;
        } else {
          stage("wake_file_invalid_phrase", { length: phrase.length });
        }
      } else {
        stage("wake_file_bad_shape");
      }
    }
  } catch {
    // No parser message or file content here: the console line precedes scrubbing (ops/log.ts),
    // and a damaged file's text is not ours to print. The file stays treated as absent.
    stage("wake_file_parse_failed");
  }

  async function sendToBoard(board: WakeBoard, phrase: string): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const answer = await board.call(phrase);
        if (roomBoard !== board || keptPhrase !== phrase) return;
        const at = now();
        lastReport = { device: board.device, phrase: answer, at };
        if (answer === keptPhrase) recordedRefusal = undefined;
        return;
      } catch (error: unknown) {
        if (roomBoard !== board || keptPhrase !== phrase) return;
        const message = error instanceof Error ? error.message : String(error);
        if (message === "refused" || message === "not saved") {
          recordedRefusal = { phrase, at: now() };
          return;
        }
        const delay = RETRY_DELAYS_MS[attempt - 1];
        if (delay === undefined) {
          stage("wake_rpc_failed", { device: board.device, tries: attempt, message });
          return;
        }
        await sleep(delay);
        if (roomBoard !== board || keptPhrase !== phrase) return;
      }
    }
  }

  function joined(board: WakeBoard | undefined): void {
    roomBoard = board;
    if (board !== undefined && keptPhrase !== undefined) {
      void sendToBoard(board, keptPhrase);
    }
  }

  function set(phrase: string): boolean {
    keptPhrase = phrase;
    recordedRefusal = undefined;

    mkdirSync(deps.home, { recursive: true });
    const target = join(deps.home, "device-wake.json");
    const tmp = `${target}.tmp`;
    const entry = { phrase, setAt: new Date(now()).toISOString() };
    writeFileSync(tmp, JSON.stringify(entry, null, 2), { mode: 0o600 });
    renameSync(tmp, target);

    if (roomBoard === undefined) return false;
    void sendToBoard(roomBoard, phrase);
    return true;
  }

  return {
    validPhrase,
    set,
    joined,
    report: () => lastReport,
    refusal: () => recordedRefusal,
    kept: () => keptPhrase,
    connected: () => roomBoard !== undefined,
  };
}
