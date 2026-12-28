// The page's status view state, moved out of the wiring file (s-oral-0): the three reads share
// one module state (`view`, `requests`) and one composer, so `voice-loop.ts` keeps only the
// wiring. A pure move — the behavior is the loop's own, and its tests prove it. Who calls it:
// `voice-loop.ts`, which hands `readState` to the gateway and `stateNow` to the `VoiceLoop`.

import { emptyHistory, type History } from "./agent/history";
import type { OpenNotes } from "./agent/open-notes";
import type { PendingRequest, TaskController, TaskView } from "./agent/tools";
import type { Notification } from "./types";
import type { GatewayState } from "./channels/page/gateway";
import type { OralApprovalView } from "./voice/oral-approval";
import type { SpeechScheduler } from "./voice/scheduler";

/** What the three functions read: the live voice, the task side, the announcements and the spoken window. */
export type VoiceStateDeps = {
  scheduler: Pick<SpeechScheduler, "state">;
  controller: TaskController;
  announced: Map<string, Notification>;
  /** The spoken approval window's view (s-oral-4); the compose reads it live. */
  oral(): OralApprovalView | null;
  /** The Today sheet's read (s-ui-a): `readHistory` on the real path, a stub in tests. */
  history?(nowMs: number): History | Promise<History>;
  /** OPEN.md's sections, held by the caller (run.ts reads them on start and after each dream pass). */
  notes?(): OpenNotes | null;
  /** The configured zone: the empty history's day is named in it, so the sheet agrees with the read. */
  timeZone: string;
  /** Epoch milliseconds; the history read and the empty fallback both key on it. */
  now(): number;
};

export function createVoiceState(deps: VoiceStateDeps) {
  const { scheduler, controller, announced, oral, timeZone, now } = deps;
  const notes = deps.notes ?? (() => null);

  /** The focused task and the pending approvals the status view shows. */
  let view: TaskView | undefined;
  let requests: PendingRequest[] = [];
  /** The last history read; the sync paths (`stateNow` before a read) show the empty day. */
  let history: History | undefined;

  /** The page's status view: what the last read saw, plus the live voice and notifications. */
  function compose(): GatewayState {
    return {
      voice: scheduler.state(),
      tasks: view === undefined ? [] : [view],
      requests,
      notifications: [...announced.values()],
      oralApproval: oral(),
      history: history ?? emptyHistory(now(), timeZone),
      notes: notes(),
    };
  }

  /** The gateway's read: the SQLite controller answers the task and its requests with a promise. */
  async function readState(): Promise<GatewayState> {
    view = await controller.view();
    requests = (await controller.requests?.()) ?? [];
    if (deps.history !== undefined) history = await deps.history(now());
    return compose();
  }

  /** `VoiceLoop.state()`: the sync view the m1 harness reads between turns; the mock answers at once. */
  function stateNow(): GatewayState {
    const focused = controller.view();
    // A promise is the SQLite row, which `readState` reads; the mock's view is a value already.
    if (!(focused instanceof Promise)) view = focused;
    const pending = controller.requests?.();
    if (pending !== undefined && !(pending instanceof Promise)) requests = pending;
    return compose();
  }

  return { compose, readState, stateNow };
}
