import type { ApprovalVoiceConfig } from "../config";
import { classifyAnswer } from "./approval-phrases";

/**
 * The approval a spoken window is asking about: the fields of `PendingRequest` the caller must send
 * back with the decision (agent/tools.ts), plus the one-line summary the announcement reads.
 */
export type WindowRequest = {
  requestId: string;
  taskId: string;
  revision: number;
  digest: string;
  risk: "normal" | "high";
  summary: string;
};

export type WindowState =
  | { phase: "closed" }
  | { phase: "announcing"; request: WindowRequest }
  | { phase: "cut"; request: WindowRequest }
  | { phase: "open"; request: WindowRequest; guardUntil: number; quietSince: number; reminded: boolean }
  | {
      phase: "confirming";
      request: WindowRequest;
      askedAt: number;
      guardUntil: number | null;
      deadline: number;
    };

export type WindowEvent =
  | { type: "announce_started"; request: WindowRequest }
  | { type: "announce_ended"; result: "acknowledged" | "returned_pending"; at: number }
  | { type: "playback_ended"; at: number }
  | { type: "final"; text: string; speechStartMs: number; at: number }
  | { type: "tick"; at: number }
  | { type: "request_gone"; requestId: string };

export type WindowAction =
  | { type: "none" }
  | { type: "pass" }
  | { type: "answer"; decision: "allow" | "deny"; request: WindowRequest; heard: string }
  | { type: "ask_confirm"; request: WindowRequest }
  | { type: "confirm_cancelled"; request: WindowRequest }
  | { type: "remind"; request: WindowRequest };

export const CLOSED: WindowState = { phase: "closed" };

/** Advance the window by one event. Unlisted combinations keep the state with action none (or pass for a final). */
export function step(
  state: WindowState,
  event: WindowEvent,
  cfg: ApprovalVoiceConfig,
): { state: WindowState; action: WindowAction } {
  switch (event.type) {
    case "announce_started": {
      const sameRequest = state.phase !== "closed" && state.request.requestId === event.request.requestId;
      if (state.phase === "closed" || sameRequest) {
        return { state: { phase: "announcing", request: event.request }, action: { type: "none" } };
      }
      // One window at a time: a different request never preempts; the caller logs it.
      return { state, action: { type: "none" } };
    }
    case "announce_ended": {
      if (state.phase !== "announcing") return { state, action: { type: "none" } };
      if (event.result === "acknowledged") {
        return {
          state: {
            phase: "open",
            request: state.request,
            guardUntil: event.at + cfg.echoGuardMs,
            quietSince: event.at,
            reminded: false,
          },
          action: { type: "none" },
        };
      }
      // The ask was cut off; a cut announcement never opens the window.
      return { state: { phase: "cut", request: state.request }, action: { type: "none" } };
    }
    case "playback_ended": {
      if (state.phase === "open") {
        // A later reply or reminder re-arms the guard so its echo cannot approve.
        return {
          state: { ...state, guardUntil: Math.max(state.guardUntil, event.at + cfg.echoGuardMs) },
          action: { type: "none" },
        };
      }
      if (state.phase === "confirming" && state.guardUntil === null && event.at >= state.askedAt) {
        return {
          state: { ...state, guardUntil: event.at + cfg.echoGuardMs, deadline: event.at + cfg.confirmMs },
          action: { type: "none" },
        };
      }
      return { state, action: { type: "none" } };
    }
    case "final": {
      const heard = classifyAnswer(event.text, cfg);
      const answer = (decision: "allow" | "deny", request: WindowRequest) => ({
        state: CLOSED,
        action: { type: "answer" as const, decision, request, heard: event.text },
      });
      switch (state.phase) {
        case "closed":
          return { state, action: { type: "pass" } };
        case "announcing":
          // Only a deny counts while the ask still plays; an allow is never counted.
          if (heard === "deny") return answer("deny", state.request);
          return { state, action: { type: "pass" } };
        case "cut":
          if (heard === "deny") return answer("deny", state.request);
          return { state: CLOSED, action: { type: "pass" } };
        case "open": {
          if (heard === "deny") return answer("deny", state.request);
          if (heard === "allow" && event.speechStartMs >= state.guardUntil) {
            if (state.request.risk === "high") {
              return {
                state: {
                  phase: "confirming",
                  request: state.request,
                  askedAt: event.at,
                  guardUntil: null,
                  deadline: event.at + 2 * cfg.confirmMs,
                },
                action: { type: "ask_confirm", request: state.request },
              };
            }
            return answer("allow", state.request);
          }
          // An allow inside the guard is the announcement's echo; a none keeps the window open.
          return { state: { ...state, quietSince: event.at }, action: { type: "pass" } };
        }
        case "confirming": {
          if (heard === "deny") return answer("deny", state.request);
          // The echo of the confirm line itself never cancels the confirmation.
          if (state.guardUntil === null || event.speechStartMs < state.guardUntil) {
            return { state, action: { type: "pass" } };
          }
          if (heard === "allow" && event.at <= state.deadline) return answer("allow", state.request);
          return {
            state: {
              phase: "open",
              request: state.request,
              guardUntil: event.at,
              quietSince: event.at,
              reminded: false,
            },
            action: { type: "confirm_cancelled", request: state.request },
          };
        }
      }
    }
    case "tick": {
      if (state.phase === "confirming" && event.at > state.deadline) {
        return {
          state: {
            phase: "open",
            request: state.request,
            guardUntil: event.at,
            quietSince: event.at,
            reminded: false,
          },
          action: { type: "confirm_cancelled", request: state.request },
        };
      }
      // One reminder per window; it never repeats.
      if (state.phase === "open" && !state.reminded && event.at - state.quietSince >= cfg.reminderMs) {
        return { state: { ...state, reminded: true }, action: { type: "remind", request: state.request } };
      }
      return { state, action: { type: "none" } };
    }
    case "request_gone": {
      if (state.phase !== "closed" && state.request.requestId === event.requestId) {
        return { state: CLOSED, action: { type: "none" } };
      }
      return { state, action: { type: "none" } };
    }
  }
}

/** When the caller should tick next, or undefined when nothing is due. */
export function nextDue(state: WindowState, cfg: ApprovalVoiceConfig): number | undefined {
  if (state.phase === "confirming") return state.deadline + 1;
  if (state.phase === "open" && !state.reminded) return state.quietSince + cfg.reminderMs;
  return undefined;
}
