// The oral approval window's own clock (s-oral-4): one re-armed timer drives the once-per-window
// reminder and the confirm timeout, a gone request closes the window and stops the timer, and the
// oldest still-pending request is asked next when a window closes. The clock, the controller and
// the sayLine are fakes; the window rules themselves live in approval-window.test.ts, and the
// answer/note behavior in oral-approval.test.ts.

import { describe, expect, test } from "bun:test";
import type { PendingRequest, TaskController } from "../agent/tools";
import type { ApprovalVoiceConfig } from "../config";
import type { Notification } from "../types";
import { HOST_LINES } from "./host-lines";
import { OralApproval } from "./oral-approval";
import type { Clock } from "./turn";

/** echoGuardMs, confirmMs and reminderMs pinned, so the arithmetic in the cases is plain to read. */
const CFG: ApprovalVoiceConfig = {
  allow: ["可以", "好", "好的", "行", "yes", "ok"],
  deny: ["不行", "不要", "no"],
  maxChars: 6,
  maxWords: 3,
  echoGuardMs: 1000,
  confirmMs: 20_000,
  reminderMs: 60_000,
};

/** A fake clock: `advance(ms)` runs the due timers in time order, draining promises between them. */
class TestClock implements Clock {
  private time = 0;
  private seq = 0;
  private timers: { at: number; seq: number; run: () => void; off: boolean }[] = [];

  now(): number {
    return this.time;
  }

  setTimer(run: () => void, ms: number): unknown {
    const timer = { at: this.time + ms, seq: this.seq++, run, off: false };
    this.timers.push(timer);
    return timer;
  }

  clearTimer(handle: unknown): void {
    if (typeof handle === "object" && handle !== null) (handle as { off: boolean }).off = true;
  }

  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.time + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => !timer.off && timer.at <= until)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.time = Math.max(this.time, due.at);
      due.run();
      await settle();
    }
    this.time = until;
    await settle();
  }
}

/** The window runs every event through one promise chain: let it run while the clock stands still. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

const request = (requestId: string, risk: "normal" | "high" = "normal"): PendingRequest => ({
  requestId,
  taskId: "t-1",
  prompt: `run ${requestId}?`,
  summary: `run ${requestId}`,
  revision: 3,
  digest: "d1",
  risk,
});

/** The pending list the controller owns: an applied answer removes its request; the order is oldest first. */
const fakeController = (initial: PendingRequest[]) => {
  const pending = [...initial];
  const calls: { requestId: string; decision: string }[] = [];
  const controller: Pick<TaskController, "answer" | "requests"> = {
    answer: async (requestId, decision) => {
      calls.push({ requestId, decision });
      const index = pending.findIndex((candidate) => candidate.requestId === requestId);
      if (index >= 0) pending.splice(index, 1);
      return "approved";
    },
    requests: async () => [...pending],
  };
  // The loop tells the window a request is gone only after the controller's row already is
  // (the page's applied answer, or the 30 s expiry loop), so the fake removes it the same way.
  const gone = (requestId: string) => {
    const index = pending.findIndex((candidate) => candidate.requestId === requestId);
    if (index >= 0) pending.splice(index, 1);
  };
  return { controller, calls, gone };
};

const announcement = (requestId: string): Notification => ({
  id: "n-1",
  taskId: "t-1",
  revision: 3,
  kind: "approval_needed",
  requestId,
  text: `task t-1 needs approval: ${requestId}`,
});

const makeRig = (controller: Pick<TaskController, "answer" | "requests">) => {
  const clock = new TestClock();
  const lines: string[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  let changes = 0;
  const oral = new OralApproval({
    controller,
    sayLine: async (text) => {
      lines.push(text);
      return "spoken";
    },
    language: () => "zh",
    config: CFG,
    now: () => clock.now(),
    clock,
    onStage: (stage, fields) => stages.push(fields === undefined ? { stage } : { stage, fields }),
    onChange: () => {
      changes++;
    },
  });
  return { oral, clock, lines, stages, changes: () => changes };
};

/** The announcement played and the page acknowledged it at now=1000: the window opens, guard until 2000. */
const openedAt1000 = async (rig: ReturnType<typeof makeRig>, requestId: string): Promise<void> => {
  await rig.clock.advance(1000);
  const batch = [announcement(requestId)];
  rig.oral.onAnnouncement(batch, "speaking");
  rig.oral.onAnnouncement(batch, "acknowledged");
  await settle();
};

describe("the window's own timer", () => {
  test("the once-per-window reminder speaks after 60 s of quiet, and never a second time", async () => {
    const { controller } = fakeController([request("R")]);
    const rig = makeRig(controller);
    await openedAt1000(rig, "R");
    await rig.clock.advance(60_000);
    expect(rig.lines).toEqual([HOST_LINES.zh.reminder("run R")]);
    // reminded is set: another 120 s of quiet arms nothing, so sayLine hears nothing more.
    await rig.clock.advance(120_000);
    expect(rig.lines).toEqual([HOST_LINES.zh.reminder("run R")]);
  });

  test("the confirm times out: the window reopens, and a fresh 可以 asks the confirm again", async () => {
    const { controller } = fakeController([request("H", "high")]);
    const rig = makeRig(controller);
    await openedAt1000(rig, "H");
    await rig.clock.advance(2000); // now 3000, past the echo guard
    expect(await rig.oral.interceptFinal({ text: "可以", speechStartMs: 2500 })).toBe("consumed");
    rig.oral.onPlaybackEnd(7000); // the confirm line played: deadline 7000 + confirmMs
    await settle();
    await rig.clock.advance(7000 + CFG.confirmMs + 1 - 3000); // now 27001, past the deadline
    expect(rig.oral.view()).toEqual({ requestId: "H", phase: "open" });
    expect(rig.stages).toContainEqual({
      stage: "oral_confirm_cancelled",
      fields: { request_id: "H", reason: "timeout" },
    });
    // The window is open again, past its re-armed guard: the confirm is asked once more.
    const again = await rig.oral.interceptFinal({ text: "可以", speechStartMs: 7000 + CFG.confirmMs + 50 });
    expect(again).toBe("consumed");
    expect(rig.lines).toEqual([
      HOST_LINES.zh.confirm("run H"),
      HOST_LINES.zh.confirm("run H"),
    ]);
  });

  test("a request gone while the window is open: the view is null and no timer fires afterwards", async () => {
    const { controller, gone } = fakeController([request("R")]);
    const rig = makeRig(controller);
    await openedAt1000(rig, "R");
    gone("R");
    rig.oral.requestGone("R");
    await settle();
    expect(rig.oral.view()).toBeNull();
    // The reminder timer was armed for 61 s; closing cleared it, so nothing speaks.
    await rig.clock.advance(120_000);
    expect(rig.lines).toEqual([]);
  });

  test("two pending: answering R1 by voice asks R2 next, and 好 answers R2", async () => {
    const { controller, calls } = fakeController([request("R1"), request("R2")]);
    const rig = makeRig(controller);
    await openedAt1000(rig, "R1");
    const verdict = await rig.oral.interceptFinal({ text: "可以", speechStartMs: 2500 });
    expect(verdict).toEqual({ note: expect.stringContaining("allowed request R1") });
    // The oldest still-pending request is asked through the host's own line.
    expect(rig.lines).toEqual([HOST_LINES.zh.approvalAsk("run R2", "normal")]);
    rig.oral.onPlaybackEnd(5000); // the ask played out: R2's window opens, guard until 6000
    await settle();
    expect(rig.oral.view()).toEqual({ requestId: "R2", phase: "open" });
    const second = await rig.oral.interceptFinal({ text: "好", speechStartMs: 7000 });
    expect(second).toEqual({ note: expect.stringContaining("allowed request R2") });
    expect(calls).toEqual([
      { requestId: "R1", decision: "allow" },
      { requestId: "R2", decision: "allow" },
    ]);
  });

  test("the confirming view carries the deadline only once the confirm line has played", async () => {
    const { controller } = fakeController([request("H", "high")]);
    const rig = makeRig(controller);
    await openedAt1000(rig, "H");
    await rig.oral.interceptFinal({ text: "可以", speechStartMs: 2500 });
    expect(rig.oral.view()).toEqual({ requestId: "H", phase: "confirming" });
    const playbackEnd = 7000;
    rig.oral.onPlaybackEnd(playbackEnd);
    await settle();
    expect(rig.oral.view()).toEqual({
      requestId: "H",
      phase: "confirming",
      confirmDeadlineAt: playbackEnd + CFG.confirmMs,
      confirmMs: CFG.confirmMs,
    });
  });

  test("onChange fires whenever the phase or the request changes", async () => {
    const { controller } = fakeController([request("H", "high")]);
    const rig = makeRig(controller);
    const batch = [announcement("H")];
    rig.oral.onAnnouncement(batch, "speaking");
    await settle();
    expect(rig.changes()).toBe(1); // closed -> announcing
    rig.oral.onAnnouncement(batch, "acknowledged");
    await settle();
    expect(rig.changes()).toBe(2); // announcing -> open
    await rig.oral.interceptFinal({ text: "可以", speechStartMs: 2500 });
    expect(rig.changes()).toBe(3); // open -> confirming
    rig.oral.onPlaybackEnd(7000); // still confirming: the guard changed, the phase did not
    await settle();
    expect(rig.changes()).toBe(3);
    await rig.oral.interceptFinal({ text: "可以", speechStartMs: 9000 });
    expect(rig.changes()).toBe(4); // confirming -> closed
  });
});
