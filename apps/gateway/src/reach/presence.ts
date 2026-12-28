// Whether the owner is there, from the signals phase 1 has (architecture 9): the page visible, its
// audio context running, how long the Mac's input has been idle, and recent speech from the VAD.
// It also keeps the moment the owner last wrote or spoke, which the night rule of s-quiet-1 reads.
// Callers: `reach/contact.ts` (r-b), before it asks the scheduler to speak, and `run.ts` (s-quiet-1).
// A locked screen cannot be told apart from an idle one in phase 1 (open point 6), so idle time
// alone stands for it.

import { execFileSync } from "node:child_process";

/** [proposed] five idle minutes mean the owner is away unless they spoke recently. */
const DEFAULT_IDLE_LIMIT_SECONDS = 300;

/** Speech this recently counts as the owner being around, even with an idle keyboard. */
const RECENT_SPEECH_MS = 120 * 1000;

/** Speech this recently means the owner is speaking; the scheduler waits before an announcement. */
const SPEAKING_MS = 3 * 1000;

/** What `reading` reports: the raw signals, and the two answers the scheduler and r-b ask for. */
export type PresenceReading = {
  pageVisible: boolean;
  audioRunning: boolean;
  /** `undefined` when `ioreg` could not be read. */
  macIdleSeconds: number | undefined;
  /** Speech within the last 120 s. */
  recentSpeech: boolean;
  /** Visible page, running audio, and a Mac that is in use or a voice that just spoke. */
  present: boolean;
  /** Speech within the last 3 s. */
  speaking: boolean;
};

export type PresenceDeps = {
  /** Epoch milliseconds; a test pins the clock. */
  now(): number;
  /** The Mac's HID idle time in seconds, `undefined` when it cannot be read. */
  idleSeconds?(): number | undefined;
  /** Overrides `DEFAULT_IDLE_LIMIT_SECONDS`; a test does not wait five minutes. */
  idleLimitSeconds?: number;
};

/** What the page reports about the owner's screen and the microphone constraints it really got. */
export type ClientState = {
  visible: boolean;
  audioContextState: string;
  aec: { echoCancellation?: boolean; noiseSuppression?: boolean; autoGainControl?: boolean };
};

export type Presence = {
  /** The page's `client_state` message. */
  onClientState(state: ClientState): void;
  /** A VAD speech start, at the timestamp of the frame that confirmed it. */
  onSpeech(atMs: number): void;
  /**
   * The owner wrote or spoke: the moment is kept, so a result the owner is waiting for can go to
   * the phone at night (s-quiet-1). Speech is an owner input too, and records itself here.
   */
  onOwnerInput(atMs: number): void;
  reading(): PresenceReading;
  /** When the owner last wrote or spoke; `undefined` when there was none. */
  lastOwnerInputAt(): number | undefined;
};

/**
 * `ioreg` reports `HIDIdleTime` in nanoseconds. No input device or a failing `ioreg` leaves the
 * idle time unknown, and an unknown idle time never counts as an idle owner.
 */
const readIdleSeconds = (): number | undefined => {
  try {
    const output = execFileSync("ioreg", ["-c", "IOHIDSystem"], { encoding: "utf8", timeout: 2000 });
    const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(output);
    return match === null ? undefined : Number(match[1]) / 1_000_000_000;
  } catch {
    return undefined;
  }
};

export function createPresence(deps: PresenceDeps): Presence {
  const idleSeconds = deps.idleSeconds ?? readIdleSeconds;
  const idleLimit = deps.idleLimitSeconds ?? DEFAULT_IDLE_LIMIT_SECONDS;
  let pageVisible = false;
  let audioRunning = false;
  let lastSpeechAt: number | undefined;
  let lastOwnerInputAt: number | undefined;

  return {
    onClientState(state) {
      pageVisible = state.visible;
      audioRunning = state.audioContextState === "running";
    },
    onSpeech(atMs) {
      lastSpeechAt = atMs;
      // The owner spoke: that is an owner input as well (s-quiet-1).
      lastOwnerInputAt = atMs;
    },
    onOwnerInput(atMs) {
      lastOwnerInputAt = atMs;
    },
    lastOwnerInputAt() {
      return lastOwnerInputAt;
    },
    reading() {
      const at = deps.now();
      const macIdleSeconds = idleSeconds();
      const recentSpeech = lastSpeechAt !== undefined && at - lastSpeechAt <= RECENT_SPEECH_MS;
      const speaking = lastSpeechAt !== undefined && at - lastSpeechAt <= SPEAKING_MS;
      const idle = macIdleSeconds !== undefined && macIdleSeconds < idleLimit;
      return {
        pageVisible,
        audioRunning,
        macIdleSeconds,
        recentSpeech,
        present: pageVisible && audioRunning && (idle || recentSpeech),
        speaking,
      };
    },
  };
}
