// The device room hears only while the board's microphone is open (k-vadgate-1 and k-vadgate-2):
// gates `AgentSession.input` on the board's `ha.listen` / `ha.standby` reports (with a 2 s detach
// delay on standby so cut utterances still reach Silero VAD and STT) and on the board's own `status`
// answer over `ha.call` when a board joins (retrying while the board is still `connecting`).
//
// Callers: `channels/voice/session.ts` and tests (`board-input.test.ts`). Tests inject fake `input`
// and `timers` seams.

import type { StandbyCause } from "../../coordinator/delivery";
import type { Stage } from "../../ops/log";
import type { VoiceRoom } from "./home-llm";
import type { BindReportsDeps, ListenCause, RoomBoard } from "./room-reports";

/** The latest microphone report in the board's current room connection (k-heardfacts-2). */
export type BoardMicrophoneState = { open: true; cause: ListenCause; at: number } | { open: false };

/** Delay before detaching audio input after standby (k-vadgate-1). */
const STANDBY_DETACH_MS = 2000;
/** Timeout for the join-time board `status` RPC over `ha.call` (`device-board.ts:205`, k-vadgate-1). */
const BOARD_STATUS_TIMEOUT_MS = 5000;
/** Retry delays for the join-time `status` read (`k-vadgate-2`): the board answers `connecting`
 * until its own room connection is up, 1.3 to 3.4 s after it starts (22 serial logs,
 * `k-vadgate-2.evidence.md`), and the gateway sees the join inside that window; the last read
 * comes at least 7 s after the join. */
const STATUS_RETRY_MS = [1000, 2000, 4000] as const;

export type BoardInputTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const DEFAULT_TIMERS: BoardInputTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The device room hears only while the board's microphone is open (k-vadgate-1, k-vadgate-2); the
 * board reports every open as `ha.listen`, every close as `ha.standby` (`mic_ctrl.c:70-76`), and
 * answers `status` over `ha.call` on join (`sat_led.c:6-14`, `sat_tools.c:15-25`). */
export function boardInputGate(
  input: { setAudioEnabled(enable: boolean): void },
  onStage: Stage,
  timers: BoardInputTimers = DEFAULT_TIMERS,
): { board(b: RoomBoard | undefined): void; listen(): void; standby(): void } {
  input.setAudioEnabled(false);
  let pending: unknown;
  let seq = 0;
  const clearPending = () => {
    if (pending === undefined) return;
    timers.clear(pending);
    pending = undefined;
  };
  return {
    listen() {
      seq += 1;
      clearPending();
      input.setAudioEnabled(true);
    },
    standby() {
      seq += 1;
      clearPending();
      // The board keeps sending zeroed frames after it closes (`aec_src.c:491-497`); Silero ends a
      // speech segment only after 550 ms of them (`vad.js:14`) and the STT adapter recognizes only on
      // that end (`stream_adapter.js:82-86`), so a sentence cut by the button is heard only if the
      // input stays attached past that; 2 s leaves margin for frame arrival.
      pending = timers.set(() => {
        pending = undefined;
        input.setAudioEnabled(false);
        onStage("board_input_off", { by: "standby" });
      }, STANDBY_DETACH_MS);
    },
    board(b) {
      if (b === undefined) return;
      const at = (seq += 1);
      clearPending();
      input.setAudioEnabled(true);
      const readStatus = (attempt: number) => {
        const retryOrUnread = (reason: string) => {
          const delay = STATUS_RETRY_MS[attempt];
          if (delay !== undefined) {
            timers.set(() => {
              if (at === seq) readStatus(attempt + 1);
            }, delay);
            return;
          }
          onStage("board_input_unread", { device: b.device, reason });
        };
        void b
          .rpc("ha.call", JSON.stringify({ name: "status", arguments: {} }), BOARD_STATUS_TIMEOUT_MS)
          .then(
            (raw) => {
              if (at !== seq) return;
              let parsed: unknown;
              try {
                parsed = JSON.parse(raw);
              } catch {
                retryOrUnread("not_json");
                return;
              }
              const state =
                typeof parsed === "object" && parsed !== null && "state" in parsed && typeof parsed.state === "string"
                  ? parsed.state
                  : undefined;
              if (state === undefined) {
                retryOrUnread("no_state");
                return;
              }
              if (state === "standby" || state === "playing") {
                input.setAudioEnabled(false);
                onStage("board_input_off", { by: "status" });
                return;
              }
              if (state === "listening" || state === "thinking" || state === "speaking") return;
              retryOrUnread(state === "connecting" || state === "error" ? state : "other_state");
            },
            () => {
              if (at === seq) retryOrUnread("rpc_failed");
            },
          );
      };
      readStatus(0);
    },
  };
}

/** Room-specific `bindReports` hooks for `device` (media duck + `boardInputGate`, k-vadgate-1) and `page`. */
export function roomHooks(
  room: VoiceRoom,
  deps: {
    input: { setAudioEnabled(enable: boolean): void };
    duck(on: boolean): void;
    onBoard?(board: RoomBoard | undefined): void;
    onMicrophone?(state: BoardMicrophoneState): void;
    onStandby?(cause: StandbyCause): void;
    onStage: Stage;
    timers?: BoardInputTimers;
  },
): Pick<BindReportsDeps, "onBoard" | "onBoardStandby" | "onListen" | "onStandby"> {
  if (room === "page") return { onStandby: (cause) => deps.onStandby?.(cause) };
  const gate = boardInputGate(deps.input, deps.onStage, deps.timers);
  return {
    onBoard: (b) => {
      gate.board(b);
      deps.onBoard?.(b);
    },
    onListen: (cause, at) => {
      deps.onMicrophone?.({ open: true, cause, at });
      deps.duck(true);
      gate.listen();
    },
    onBoardStandby: () => deps.onMicrophone?.({ open: false }),
    onStandby: (cause) => {
      // d-wakeduck-1: the board's standby (idle, button or left) ends the duck.
      deps.duck(false);
      gate.standby();
      deps.onStandby?.(cause);
    },
  };
}
