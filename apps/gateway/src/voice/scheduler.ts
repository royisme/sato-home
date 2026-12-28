// Speech arbitration: one place decides when an announcement may be spoken.
// Caller: main.ts for the mock task events; reach/notify.ts for real notifications in m2. The
// scheduler waits while the owner speaks or a reply plays, speaks through the Turn's TTS and
// Playback path (`conversation.announce`, one to three sentences), then opens a 10 s ack window on
// the page. An announcement the owner cut off, or one the page never acknowledged, goes back to
// `returned_pending` so reach can retry it later (docs/phase-1.md sections 2 and 5, S8).

import type { Notification } from "../types";
import type { Clock } from "./turn";

/** The voice states of `SpeechScheduler.state()` (m1-g), carried in the `state` message. */
export type VoiceState = "IDLE" | "USER_SPEAKING" | "REPLY_SPEAKING" | "ANNOUNCEMENT_SPEAKING" | "ACK_WINDOW";

/** How long the page has to acknowledge an announcement before it counts as not delivered. */
export const ACK_WINDOW_MS = 10_000;

/**
 * The quiet tail an announcement waits for after the owner stops speaking or a reply ends; without
 * it the first sentence fights the tail of the reply that just finished (S8, [proposed]).
 */
export const QUIET_TAIL_MS = 1_500;

/** How often the wait looks at the activity again. */
const POLL_MS = 250;

const systemClock: Clock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type SpeechSchedulerOptions = {
  /**
   * The Turn's speech path, `(deltas, ids) => turn.speak(deltas, ids)`; `interrupted` means the
   * owner cut it. The ids are the notifications of an announcement, which the page acks by utterance.
   */
  speak(deltas: AsyncIterable<string>, notificationIds?: string[]): Promise<"played" | "interrupted">;
  /** The spoken summary of a batch, `(batch) => conversation.announce(batch)`. */
  announce(batch: Notification[]): AsyncIterable<string>;
  /** The Turn's activity right now; the scheduler only listens, the Turn never calls back. */
  activity(): "idle" | "user" | "reply";
  /** One diagnostic line by name, the channel stt.ts and turn.ts already use. */
  onStage?(stage: string, fields?: Record<string, unknown>): void;
  /**
   * The moments of an announcement (i79): "speaking" right before it is spoken, then its end —
   * "acknowledged" when the page acked it inside the window, "returned_pending" when the owner
   * cut it off or nobody acked it. A fixed `requestLine` never reports (s-oral-3 listens here).
   */
  onAnnouncement?(batch: Notification[], phase: "speaking" | "acknowledged" | "returned_pending"): void;
  /** Injected so tests do not wait out the quiet tail and the ack window. */
  clock?: Clock;
};

/** The states of `state()`; announcements and the window sit on top of what the Turn reports. */
type Phase = "IDLE" | "ANNOUNCEMENT_SPEAKING" | "ACK_WINDOW";

export class SpeechScheduler {
  private readonly clock: Clock;
  private phase: Phase = "IDLE";
  /** The ack window that is open now, if any. */
  private window?: { ids: Set<string>; settle(acked: boolean): void };
  /** Announcements run one after another, so two ack windows never overlap. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: SpeechSchedulerOptions) {
    this.clock = options.clock ?? systemClock;
  }

  state(): VoiceState {
    if (this.phase !== "IDLE") return this.phase;
    const activity = this.options.activity();
    if (activity === "user") return "USER_SPEAKING";
    return activity === "reply" ? "REPLY_SPEAKING" : "IDLE";
  }

  /**
   * Speak this batch at the next quiet moment; `returned_pending` means reach must keep it.
   * `onAckWindow` is called with the batch ids when the ack window opens (i51): the rows are
   * waiting for the owner's ack from that moment on.
   */
  requestAnnouncement(
    batch: Notification[],
    onAckWindow?: (ids: string[]) => void,
  ): Promise<"acknowledged" | "returned_pending"> {
    const run = this.tail.then(
      () => this.announce(batch, onAckWindow),
      () => this.announce(batch, onAckWindow),
    );
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Speak one stream at the next quiet moment, without an announcement batch or an ack window:
   * the away turn's model reply (k-away-1) and a fixed line (below) both go through here.
   * `returned_pending` means the speech was cut off; nothing here retries it.
   */
  async requestSpeech(source: () => AsyncIterable<string>): Promise<"spoken" | "returned_pending"> {
    return (await this.say(source)) === "played" ? "spoken" : "returned_pending";
  }

  /**
   * Speak one fixed line verbatim at the next quiet moment,
   * without the model. No ack window, nothing to acknowledge.
   */
  async requestLine(text: string): Promise<"spoken" | "returned_pending"> {
    return this.requestSpeech(() => once(text));
  }

  /** The page's `ack{notificationId}`: only inside the window, only for a notification it heard. */
  onNotificationAck(notificationId: string) {
    const window = this.window;
    if (window === undefined || !window.ids.has(notificationId)) return;
    window.settle(true);
  }

  private async announce(
    batch: Notification[],
    onAckWindow?: (ids: string[]) => void,
  ): Promise<"acknowledged" | "returned_pending"> {
    const ids = batch.map((item) => item.id);
    const speaking = () => this.options.onAnnouncement?.(batch, "speaking");
    if ((await this.say(() => this.options.announce(batch), ids, speaking)) === "interrupted") {
      this.options.onStage?.("announcement_interrupted", { ids });
      this.options.onAnnouncement?.(batch, "returned_pending");
      return "returned_pending";
    }
    this.phase = "ACK_WINDOW";
    // The window is open: the rows wait for the owner's ack (i51).
    onAckWindow?.(ids);
    const acknowledged = await this.waitForAck(batch);
    this.phase = "IDLE";
    this.options.onStage?.(acknowledged ? "announcement_acknowledged" : "announcement_ack_timeout", { ids });
    this.options.onAnnouncement?.(batch, acknowledged ? "acknowledged" : "returned_pending");
    return acknowledged ? "acknowledged" : "returned_pending";
  }

  /**
   * The quiet moment, then the speech; `interrupted` also covers a speak that failed. `onSpeaking`
   * runs between the two, so a listener hears the moment the owner is about to be addressed.
   */
  private async say(
    source: () => AsyncIterable<string>,
    notificationIds?: string[],
    onSpeaking?: () => void,
  ): Promise<"played" | "interrupted"> {
    await this.waitForQuiet();
    onSpeaking?.();
    this.phase = "ANNOUNCEMENT_SPEAKING";
    try {
      return await this.options.speak(source(), notificationIds);
    } catch (error) {
      this.options.onStage?.("announcement_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      return "interrupted";
    } finally {
      this.phase = "IDLE";
    }
  }

  /** Wait while the owner speaks or a reply plays, then for a quiet tail that nothing interrupts. */
  private async waitForQuiet(): Promise<void> {
    while (true) {
      if (this.options.activity() !== "idle") {
        await this.sleep(POLL_MS);
        continue;
      }
      await this.sleep(QUIET_TAIL_MS);
      if (this.options.activity() === "idle") return;
    }
  }

  private waitForAck(batch: Notification[]): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let timer: unknown;
      const settle = (acknowledged: boolean) => {
        this.clock.clearTimer(timer);
        this.window = undefined;
        resolve(acknowledged);
      };
      timer = this.clock.setTimer(() => settle(false), ACK_WINDOW_MS);
      this.window = { ids: new Set(batch.map((item) => item.id)), settle };
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => this.clock.setTimer(resolve, ms));
  }
}

/** One fixed line as a delta stream, the shape `Turn.speak` reads. */
async function* once(text: string): AsyncIterable<string> {
  yield text;
}
