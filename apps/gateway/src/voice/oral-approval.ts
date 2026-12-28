// The oral approval window's caller (s-oral-3, i79 D1): the scheduler's announcement moments and
// the Turn's finals step `approval-window.ts`'s state machine, and only code acts on its actions —
// the model has no `answer_request` tool and never judges a consent. Caller: voice-loop.ts, which wires
// `onAnnouncement`, `onPlaybackEnd` and `interceptFinal`; the tests fake the controller.
//
// s-oral-4: the window owns one timer, re-armed after every step, which drives the confirm timeout
// and the once-per-window reminder; a request gone (answered on the page, or expired) closes the
// window, and the oldest still-pending request is asked next. `view()`/`onChange` publish the phase.

import type { TaskController } from "../agent/tools";
import type { ApprovalVoiceConfig } from "../config";
import type { Notification } from "../types";
import { CLOSED, nextDue, step, type WindowRequest, type WindowState } from "./approval-window";
import { askLine } from "./approval-ask";
import { HOST_LINES, type Lang } from "./host-lines";
import type { Clock } from "./turn";

/** What the page shows of the spoken window (s-ui-c renders it); closed and cut have nothing to show. */
export type OralApprovalView = {
  requestId: string;
  phase: "announcing" | "open" | "confirming";
  /**
   * Only in confirming, once the confirm line has played out (`guardUntil` set): the countdown the
   * page draws starts at that playback end, not at the owner's first word.
   */
  confirmDeadlineAt?: number;
  confirmMs?: number;
};

export type OralApprovalDeps = {
  controller: Pick<TaskController, "answer" | "requests">;
  /** One fixed host line through the scheduler's `requestLine`: the confirm of a high-risk ask. */
  sayLine(text: string): Promise<"spoken" | "returned_pending">;
  /** The language of the host's own lines: what the owner last spoke (host-lines.ts). */
  language(): Lang;
  config: ApprovalVoiceConfig;
  now(): number;
  /** The window's own time and timer: one armed at a time, re-set after every step (s-oral-4). */
  clock: Clock;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
  /** The phase or the request changed: voice-loop.ts pushes a fresh state to the page. */
  onChange?(): void;
};

/** The fields of `PendingRequest` the window needs, filled with the controller's own values. */
const windowRequest = (request: {
  requestId: string;
  taskId: string;
  revision?: number;
  digest?: string;
  risk?: "normal" | "high";
  summary: string;
}): WindowRequest => ({
  requestId: request.requestId,
  taskId: request.taskId,
  revision: request.revision ?? 0,
  digest: request.digest ?? "",
  risk: request.risk ?? "normal",
  summary: request.summary,
});

export class OralApproval {
  private state: WindowState = CLOSED;
  /** Every call runs through this chain, so a slow `requests()` lookup cannot race the next event. */
  private chain: Promise<unknown> = Promise.resolve();
  /** The one armed timer, if any; cleared and re-set after every step. */
  private timer?: unknown;
  /** The next-pending ask was spoken; its playback end opens that request's window. */
  private askPlaying = false;

  constructor(private readonly deps: OralApprovalDeps) {}

  /** The page's view of the spoken window, or null when no ask is live. */
  view(): OralApprovalView | null {
    const state = this.state;
    if (state.phase === "closed" || state.phase === "cut") return null;
    if (state.phase === "confirming" && state.guardUntil !== null) {
      return {
        requestId: state.request.requestId,
        phase: "confirming",
        confirmDeadlineAt: state.deadline,
        confirmMs: this.deps.config.confirmMs,
      };
    }
    return { requestId: state.request.requestId, phase: state.phase };
  }

  /** The scheduler's moments of an announcement batch (s-oral-2's `onAnnouncement`). */
  onAnnouncement(batch: Notification[], phase: "speaking" | "acknowledged" | "returned_pending"): void {
    void this.enqueue(async () => {
      if (phase === "speaking") {
        await this.stepSpeaking(batch);
        return;
      }
      this.stepEnded(batch, phase);
    });
  }

  /** The Turn's `onPlaybackEnd`: a later reply re-arms the window's echo guard. */
  onPlaybackEnd(atMs: number): void {
    void this.enqueue(async () => {
      // The ask of the next pending request played out: that request's window opens now.
      if (this.askPlaying) {
        this.askPlaying = false;
        this.apply(step(this.state, { type: "announce_ended", result: "acknowledged", at: atMs }, this.deps.config).state);
      }
      this.apply(step(this.state, { type: "playback_ended", at: atMs }, this.deps.config).state);
    });
  }

  /** The Turn's final, before it is submitted; the verdict tells the Turn what to do with it. */
  interceptFinal(final: { text: string; speechStartMs: number }): Promise<"pass" | "consumed" | { note: string }> {
    return this.enqueue(() => this.onFinal(final));
  }

  /**
   * A request the window may be asking about is gone — answered on the page, or expired. Caller:
   * voice-loop.ts, from the page's `approval` command and the 30 s expiry loop.
   */
  requestGone(requestId: string): void {
    void this.enqueue(async () => {
      const wasAsking = this.state.phase !== "closed" && this.state.request.requestId === requestId;
      this.apply(step(this.state, { type: "request_gone", requestId }, this.deps.config).state);
      if (wasAsking) await this.askNext();
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** "speaking": the first approval of the batch, looked up while it is still pending. */
  private async stepSpeaking(batch: Notification[]) {
    const item = batch.find(
      (candidate) => candidate.kind === "approval_needed" && candidate.requestId !== undefined,
    );
    if (item === undefined || item.requestId === undefined) return;
    // A controller without the pending list (none is wired today) has no window to open either.
    const pending = (await this.deps.controller.requests?.()) ?? [];
    const request = pending.find((candidate) => candidate.requestId === item.requestId);
    // Already answered or gone: the owner cannot answer what is no longer asked.
    if (request === undefined) return;
    if (this.state.phase !== "closed" && this.state.request.requestId !== request.requestId) {
      this.deps.onStage?.("oral_window_busy", { request_id: request.requestId });
    }
    const event = { type: "announce_started" as const, request: windowRequest(request) };
    this.apply(step(this.state, event, this.deps.config).state);
  }

  /** "acknowledged"/"returned_pending": the end of the ask, only for the batch this window speaks. */
  private stepEnded(batch: Notification[], result: "acknowledged" | "returned_pending") {
    const requestId = this.state.phase === "closed" ? undefined : this.state.request.requestId;
    if (requestId === undefined) return;
    const holds = batch.some(
      (item) => item.kind === "approval_needed" && item.requestId === requestId,
    );
    if (!holds) return;
    const event = { type: "announce_ended" as const, result, at: this.deps.now() };
    this.apply(step(this.state, event, this.deps.config).state);
  }

  private async onFinal(final: { text: string; speechStartMs: number }): Promise<"pass" | "consumed" | { note: string }> {
    const event = { ...final, type: "final" as const, at: this.deps.now() };
    const { state, action } = step(this.state, event, this.deps.config);
    this.apply(state);
    switch (action.type) {
      case "answer":
        return this.answer(action.decision, action.request, action.heard);
      case "ask_confirm": {
        this.deps.onStage?.("oral_confirm", { request_id: action.request.requestId });
        const line = HOST_LINES[this.deps.language()].confirm(action.request.summary);
        void this.deps.sayLine(line).catch((error) =>
          this.deps.onStage?.("oral_confirm_failed", {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
        return "consumed";
      }
      case "confirm_cancelled":
        this.deps.onStage?.("oral_confirm_cancelled", { request_id: action.request.requestId });
        return "pass";
      default:
        return "pass";
    }
  }

  /** One timer fire: the confirm deadline or the reminder moment the window armed itself for. */
  private async onTick(): Promise<void> {
    const { state, action } = step(this.state, { type: "tick", at: this.deps.now() }, this.deps.config);
    this.apply(state);
    switch (action.type) {
      case "remind": {
        this.deps.onStage?.("oral_reminder", { request_id: action.request.requestId });
        const line = HOST_LINES[this.deps.language()].reminder(action.request.summary);
        await this.deps.sayLine(line);
        return;
      }
      case "confirm_cancelled":
        this.deps.onStage?.("oral_confirm_cancelled", {
          request_id: action.request.requestId,
          reason: "timeout",
        });
        return;
      default:
        return;
    }
  }

  /** Apply the owner's spoken decision and tell the model in a note; the note is code's words. */
  private async answer(
    decision: "allow" | "deny",
    request: WindowRequest,
    heard: string,
  ): Promise<{ note: string }> {
    const result = await this.deps.controller.answer(request.requestId, decision, request.revision, request.digest, {
      via: "voice",
      heardText: heard,
    });
    this.deps.onStage?.("oral_answer", {
      request_id: request.requestId,
      decision,
      result: typeof result === "string" ? result : result.rejected,
    });
    if (typeof result !== "string") {
      return {
        note:
          `[approval] The owner said "${heard}" by voice for request ${request.requestId}, ` +
          `but the host could not apply it: ${result.rejected}. Tell the owner in one short sentence.`,
      };
    }
    // The answer closed this window: the oldest still-pending request, if any, is asked next.
    await this.askNext();
    // A grant the host refuses changes nothing (s-sbx-2): the owner allowed it, the path cannot be
    // granted, and the model must not try it again.
    if (result === "refused") {
      return {
        note:
          `[approval] The owner said "${heard}" by voice for request ${request.requestId}, ` +
          `but the host refused that path: it can never be granted. Tell the owner in one short ` +
          `sentence; do not ask again.`,
      };
    }
    const applied = decision === "allow" ? "allowed" : "denied";
    return {
      note:
        `[approval] The owner said "${heard}" by voice. The host ${applied} request ` +
        `${request.requestId} (${request.summary}). Confirm it in one short sentence in the ` +
        `owner's language; do not ask again.`,
    };
  }

  /**
   * Several pending, oldest first (s-oral-4): a window just closed on an answered or gone request,
   * so the controller's first still-pending request is asked through the host's own line. The list
   * is oldest first, as the SQL orders it; there is no "allow all".
   */
  private async askNext(): Promise<void> {
    const pending = (await this.deps.controller.requests?.()) ?? [];
    const request = pending[0];
    if (request === undefined) return;
    this.apply(step(this.state, { type: "announce_started", request: windowRequest(request) }, this.deps.config).state);
    const line = askLine(HOST_LINES[this.deps.language()], request);
    if ((await this.deps.sayLine(line)) === "spoken") {
      this.askPlaying = true;
      return;
    }
    // The owner cut the ask off: it never opens the window (the ask's cut rule).
    this.apply(
      step(this.state, { type: "announce_ended", result: "returned_pending", at: this.deps.now() }, this.deps.config)
        .state,
    );
  }

  /** Set the new state, re-arm the timer, and tell the page when the phase or the request changed. */
  private apply(state: WindowState): void {
    const before = this.signature(this.state);
    this.state = state;
    this.rearm();
    if (this.signature(state) !== before) this.deps.onChange?.();
  }

  /** What counts as a change for `onChange`: the phase, and which request that phase is on. */
  private signature(state: WindowState): string {
    return state.phase === "closed" ? "closed" : `${state.phase}:${state.request.requestId}`;
  }

  /** One timer at a time: clear the old one, then arm for the next due moment, if any. */
  private rearm(): void {
    if (this.timer !== undefined) this.deps.clock.clearTimer(this.timer);
    this.timer = undefined;
    const due = nextDue(this.state, this.deps.config);
    if (due === undefined) return;
    this.timer = this.deps.clock.setTimer(() => {
      this.timer = undefined;
      void this.enqueue(() => this.onTick());
    }, Math.max(0, due - this.deps.now()));
  }
}
