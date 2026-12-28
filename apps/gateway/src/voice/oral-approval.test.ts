// The oral approval window's caller (s-oral-3): the announcement moments step the window, the
// final's verdict comes from code, and the answer's audit names the voice. The controller, the
// sayLine and the clock are fakes; the window machine itself has approval-window.test.ts.

import { describe, expect, test } from "bun:test";
import type { PendingRequest, TaskController } from "../agent/tools";
import type { ApprovalVoiceConfig } from "../config";
import type { Notification } from "../types";
import { OralApproval } from "./oral-approval";

/** echoGuardMs and confirmMs pinned, so the guard arithmetic in the cases is plain to read. */
const CFG: ApprovalVoiceConfig = {
  allow: ["可以", "好", "好的", "行", "yes", "ok"],
  deny: ["不行", "不要", "no"],
  maxChars: 6,
  maxWords: 3,
  echoGuardMs: 1000,
  confirmMs: 20_000,
  reminderMs: 60_000,
};

/** One pending request R (or H, high risk) and a scripted answer result, with every call recorded. */
const fakeController = (risk: "normal" | "high" = "normal", result: "approved" | { rejected: "stale" } = "approved") => {
  const request: PendingRequest = {
    requestId: risk === "high" ? "H" : "R",
    taskId: "t-1",
    prompt: "bun test?",
    summary: "bun test",
    revision: 3,
    digest: "d1",
    risk,
  };
  // An applied answer removes its request, as the real controller's row does (s-oral-4 asks the next).
  const pending: PendingRequest[] = [request];
  const calls: { requestId: string; decision: string; audit: unknown }[] = [];
  const controller: Pick<TaskController, "answer" | "requests"> = {
    answer: async (requestId, decision, _revision, _digest, audit) => {
      calls.push({ requestId, decision, audit });
      // An applied answer removes its request; a rejected one leaves the row pending.
      if (result === "approved") {
        const index = pending.findIndex((candidate) => candidate.requestId === requestId);
        if (index >= 0) pending.splice(index, 1);
      }
      return result;
    },
    requests: () => [...pending],
  };
  return { controller, calls };
};

const announcement = (requestId: string): Notification => ({
  id: "n-1",
  taskId: "t-1",
  revision: 3,
  kind: "approval_needed",
  requestId,
  text: "task t-1 needs approval: bun test?",
});

const makeOral = (
  controller: Pick<TaskController, "answer" | "requests">,
  options: { lang?: "zh" | "en"; now?: () => number } = {},
) => {
  const lines: string[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const oral = new OralApproval({
    controller,
    sayLine: async (text) => {
      lines.push(text);
      return "spoken";
    },
    language: () => options.lang ?? "zh",
    config: CFG,
    now: options.now ?? (() => 0),
    // No step here advances a clock, so the timers never fire; setTimer still needs a handle.
    clock: { now: () => 0, setTimer: () => 0, clearTimer: () => {} },
    onStage: (stage, fields) => stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  return { oral, lines, stages };
};

/** Speak the ask and have the page ack it; both go through the chain, the final comes after them. */
const announce = (rig: { oral: OralApproval }, requestId = "R"): void => {
  const batch = [announcement(requestId)];
  rig.oral.onAnnouncement(batch, "speaking");
  rig.oral.onAnnouncement(batch, "acknowledged");
};

describe("the spoken answer reaches the controller and the note tells the model", () => {
  test("an acknowledged ask, then 可以 after the echo guard, answers allow", async () => {
    const { controller, calls } = fakeController();
    const rig = makeOral(controller, { now: () => 1000 });
    announce(rig);
    const verdict = await rig.oral.interceptFinal({ text: "可以", speechStartMs: 2500 });
    expect(verdict).toEqual({ note: expect.stringContaining("allowed request R") });
    expect(calls).toEqual([
      { requestId: "R", decision: "allow", audit: { via: "voice", heardText: "可以" } },
    ]);
  });

  test("an allow inside the echo guard is the ask's own echo: no answer, the words pass", async () => {
    const { controller, calls } = fakeController();
    const rig = makeOral(controller, { now: () => 1000 });
    announce(rig);
    expect(await rig.oral.interceptFinal({ text: "可以", speechStartMs: 1500 })).toBe("pass");
    expect(calls).toEqual([]);
  });

  test("a cut ask still takes a spoken deny", async () => {
    const { controller, calls } = fakeController();
    const rig = makeOral(controller, { now: () => 1000 });
    const batch = [announcement("R")];
    rig.oral.onAnnouncement(batch, "speaking");
    rig.oral.onAnnouncement(batch, "returned_pending");
    const verdict = await rig.oral.interceptFinal({ text: "不行", speechStartMs: 1500 });
    expect(verdict).toEqual({ note: expect.stringContaining("denied request R") });
    expect(calls).toEqual([
      { requestId: "R", decision: "deny", audit: { via: "voice", heardText: "不行" } },
    ]);
  });

  test("a cut ask does not take an allow: the window closes and the words pass", async () => {
    const { controller, calls } = fakeController();
    const rig = makeOral(controller, { now: () => 1000 });
    const batch = [announcement("R")];
    rig.oral.onAnnouncement(batch, "speaking");
    rig.oral.onAnnouncement(batch, "returned_pending");
    expect(await rig.oral.interceptFinal({ text: "可以", speechStartMs: 1500 })).toBe("pass");
    expect(calls).toEqual([]);
  });

  test("a question is not an answer; 好 after it is", async () => {
    const { controller, calls } = fakeController();
    const rig = makeOral(controller, { now: () => 1000 });
    announce(rig);
    expect(await rig.oral.interceptFinal({ text: "可以吗", speechStartMs: 2500 })).toBe("pass");
    expect(calls).toEqual([]);
    const verdict = await rig.oral.interceptFinal({ text: "好", speechStartMs: 2500 });
    expect(verdict).toEqual({ note: expect.stringContaining("allowed request R") });
    expect(calls).toEqual([
      { requestId: "R", decision: "allow", audit: { via: "voice", heardText: "好" } },
    ]);
  });

  test("a high-risk ask confirms once: the second 可以, after the confirm played out, answers", async () => {
    const { controller, calls } = fakeController("high");
    const rig = makeOral(controller, { now: () => 1000 });
    announce(rig, "H");
    expect(await rig.oral.interceptFinal({ text: "可以", speechStartMs: 2500 })).toBe("consumed");
    expect(rig.lines).toEqual(["确认执行 bun test？再说一次「可以」。"]);
    expect(calls).toEqual([]);
    const t = 5000;
    rig.oral.onPlaybackEnd(t);
    const verdict = await rig.oral.interceptFinal({ text: "可以", speechStartMs: t + 1001 });
    expect(verdict).toEqual({ note: expect.stringContaining("allowed request H") });
    expect(calls).toEqual([
      { requestId: "H", decision: "allow", audit: { via: "voice", heardText: "可以" } },
    ]);
  });

  test("the confirm line follows the owner's language", async () => {
    const { controller } = fakeController("high");
    const rig = makeOral(controller, { lang: "en", now: () => 1000 });
    announce(rig, "H");
    expect(await rig.oral.interceptFinal({ text: "yes", speechStartMs: 2500 })).toBe("consumed");
    expect(rig.lines).toEqual(["Confirm running bun test? Say yes again."]);
  });

  test("a rejected answer becomes a note the model must tell the owner", async () => {
    const { controller, calls } = fakeController("normal", { rejected: "stale" });
    const rig = makeOral(controller, { now: () => 1000 });
    announce(rig);
    const verdict = await rig.oral.interceptFinal({ text: "可以", speechStartMs: 2500 });
    expect(verdict).toEqual({ note: expect.stringContaining("could not apply it: stale") });
    expect(calls).toHaveLength(1);
  });
});
