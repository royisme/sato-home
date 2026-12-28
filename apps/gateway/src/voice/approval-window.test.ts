// Proves the approval window answers on an allow or deny, ignores echoes, and confirms a high-risk allow before answering.
import { expect, test } from "bun:test";
import { config } from "../config";
import { CLOSED, nextDue, step } from "./approval-window";
import type { WindowRequest, WindowState } from "./approval-window";

const cfg = config.voice.approval;

const R: WindowRequest = {
  requestId: "r1",
  taskId: "t1",
  revision: 3,
  digest: "d1",
  risk: "normal",
  summary: "run the tests",
};
const H: WindowRequest = {
  requestId: "r2",
  taskId: "t2",
  revision: 1,
  digest: "d2",
  risk: "high",
  summary: "delete the file",
};

/** closed -> announcing -> open, with the announcement acknowledged at `at`. */
const opened = (request: WindowRequest, at: number): WindowState =>
  step(step(CLOSED, { type: "announce_started", request }, cfg).state, {
    type: "announce_ended",
    result: "acknowledged",
    at,
  }, cfg).state;

test("an allow after the echo guard answers and closes", () => {
  const state = opened(R, 1000);
  expect(state).toEqual({ phase: "open", request: R, guardUntil: 2000, quietSince: 1000, reminded: false });

  const out = step(state, { type: "final", text: "可以", speechStartMs: 2500, at: 3000 }, cfg);
  expect(out.action).toEqual({ type: "answer", decision: "allow", request: R, heard: "可以" });
  expect(out.state).toEqual(CLOSED);
});

test("an allow inside the echo guard is an echo: pass and stay open", () => {
  const state = opened(R, 1000);
  const out = step(state, { type: "final", text: "可以", speechStartMs: 1500, at: 3000 }, cfg);
  expect(out.action).toEqual({ type: "pass" });
  expect(out.state).toEqual({ phase: "open", request: R, guardUntil: 2000, quietSince: 3000, reminded: false });
});

test("a deny during the ask answers immediately", () => {
  const state = step(CLOSED, { type: "announce_started", request: R }, cfg).state;
  const out = step(state, { type: "final", text: "不行", speechStartMs: 200, at: 300 }, cfg);
  expect(out.action).toEqual({ type: "answer", decision: "deny", request: R, heard: "不行" });
  expect(out.state).toEqual(CLOSED);
});

test("a cut announcement never opens the window", () => {
  const cut = step(step(CLOSED, { type: "announce_started", request: R }, cfg).state, {
    type: "announce_ended",
    result: "returned_pending",
    at: 500,
  }, cfg).state;
  expect(cut).toEqual({ phase: "cut", request: R });

  const allowed = step(cut, { type: "final", text: "可以", speechStartMs: 600, at: 700 }, cfg);
  expect(allowed.action).toEqual({ type: "pass" });
  expect(allowed.state).toEqual(CLOSED);

  const denied = step(cut, { type: "final", text: "不行", speechStartMs: 600, at: 700 }, cfg);
  expect(denied.action).toEqual({ type: "answer", decision: "deny", request: R, heard: "不行" });
  expect(denied.state).toEqual(CLOSED);
});

test("a question passes and keeps the window open", () => {
  const state = opened(R, 1000);
  const question = step(state, { type: "final", text: "可以吗", speechStartMs: 2000, at: 2500 }, cfg);
  expect(question.action).toEqual({ type: "pass" });
  expect(question.state.phase).toBe("open");

  const out = step(question.state, { type: "final", text: "好", speechStartMs: 3000, at: 3500 }, cfg);
  expect(out.action).toEqual({ type: "answer", decision: "allow", request: R, heard: "好" });
  expect(out.state).toEqual(CLOSED);
});

test("a high-risk allow asks for confirmation, whose echo never counts", () => {
  const state = opened(H, 1000);
  const confirming = step(state, { type: "final", text: "可以", speechStartMs: 4500, at: 5000 }, cfg);
  expect(confirming.action).toEqual({ type: "ask_confirm", request: H });
  expect(confirming.state).toEqual({
    phase: "confirming",
    request: H,
    askedAt: 5000,
    guardUntil: null,
    deadline: 45000,
  });

  // A question before the confirm line finishes playing: pass, nothing changes.
  const echo = step(confirming.state, { type: "final", text: "确认执行吗", speechStartMs: 5200, at: 5400 }, cfg);
  expect(echo.action).toEqual({ type: "pass" });
  expect(echo.state).toEqual(confirming.state);

  // The confirm line ends playing: the guard re-arms and the deadline restarts from its end.
  const guarded = step(echo.state, { type: "playback_ended", at: 7000 }, cfg);
  expect(guarded.state).toEqual({
    phase: "confirming",
    request: H,
    askedAt: 5000,
    guardUntil: 8000,
    deadline: 27000,
  });

  const out = step(guarded.state, { type: "final", text: "可以", speechStartMs: 8200, at: 8500 }, cfg);
  expect(out.action).toEqual({ type: "answer", decision: "allow", request: H, heard: "可以" });
  expect(out.state).toEqual(CLOSED);
});

test("a non-answer after the confirm line cancels the confirmation and reopens", () => {
  const confirming = step(
    step(opened(H, 1000), { type: "final", text: "可以", speechStartMs: 4500, at: 5000 }, cfg).state,
    { type: "playback_ended", at: 7000 },
    cfg,
  ).state;

  const out = step(confirming, { type: "final", text: "我再想想", speechStartMs: 8200, at: 8500 }, cfg);
  expect(out.action).toEqual({ type: "confirm_cancelled", request: H });
  expect(out.state).toEqual({
    phase: "open",
    request: H,
    guardUntil: 8500,
    quietSince: 8500,
    reminded: false,
  });

  const denied = step(out.state, { type: "final", text: "不行", speechStartMs: 9000, at: 9200 }, cfg);
  expect(denied.action).toEqual({ type: "answer", decision: "deny", request: H, heard: "不行" });
  expect(denied.state).toEqual(CLOSED);
});

test("a confirm deadline that passes on tick cancels the confirmation", () => {
  const confirming = step(
    step(opened(H, 1000), { type: "final", text: "可以", speechStartMs: 4500, at: 5000 }, cfg).state,
    { type: "playback_ended", at: 7000 },
    cfg,
  ).state;

  const out = step(confirming, { type: "tick", at: 27001 }, cfg);
  expect(out.action).toEqual({ type: "confirm_cancelled", request: H });
  expect(out.state).toEqual({
    phase: "open",
    request: H,
    guardUntil: 27001,
    quietSince: 27001,
    reminded: false,
  });
});

test("one reminder per window, never repeated", () => {
  const state = opened(R, 1000);
  const first = step(state, { type: "tick", at: 61000 }, cfg);
  expect(first.action).toEqual({ type: "remind", request: R });
  expect(first.state).toEqual({ phase: "open", request: R, guardUntil: 2000, quietSince: 1000, reminded: true });

  const second = step(first.state, { type: "tick", at: 130000 }, cfg);
  expect(second.action).toEqual({ type: "none" });
  expect(second.state).toEqual(first.state);
});

test("playback after the ask re-arms the echo guard", () => {
  const state = opened(R, 1000);
  const guarded = step(state, { type: "playback_ended", at: 9000 }, cfg);
  expect(guarded.state).toEqual({ phase: "open", request: R, guardUntil: 10000, quietSince: 1000, reminded: false });

  const out = step(guarded.state, { type: "final", text: "可以", speechStartMs: 9500, at: 10000 }, cfg);
  expect(out.action).toEqual({ type: "pass" });
  expect(out.state.phase).toBe("open");
});

test("one window at a time, and request_gone closes it", () => {
  const state = opened(R, 1000);

  // A different request while the window is busy with R: unchanged, the caller logs it.
  const busy = step(state, { type: "announce_started", request: H }, cfg);
  expect(busy).toEqual({ state, action: { type: "none" } });

  // The same request re-announces (a re-ask restarts the announcement).
  const again = step(state, { type: "announce_started", request: R }, cfg);
  expect(again).toEqual({ state: { phase: "announcing", request: R }, action: { type: "none" } });

  const gone = step(state, { type: "request_gone", requestId: "r1" }, cfg);
  expect(gone).toEqual({ state: CLOSED, action: { type: "none" } });
});

test("nextDue is the reminder time, the deadline, or nothing", () => {
  const open = opened(R, 1000);
  expect(nextDue(open, cfg)).toBe(61000);

  const confirming = step(opened(H, 1000), { type: "final", text: "可以", speechStartMs: 4500, at: 5000 }, cfg).state;
  expect(nextDue(confirming, cfg)).toBe(45001);

  expect(nextDue(CLOSED, cfg)).toBeUndefined();
});
