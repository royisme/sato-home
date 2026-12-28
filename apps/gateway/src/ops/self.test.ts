// The gateway's own check (s-self-1): the executor's sandbox and the configured model are tested
// at start, and a failure reaches the owner as one Telegram text with the cause in plain words.
// The phone, the executor and the catalog are seams here: no test reaches Telegram, a sandbox or
// a provider.

import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { TaskController } from "../agent/tools";
import type { ProviderModels } from "../config/provider-models";
import { homeDir } from "../config/store";
import type { Presence } from "../reach/presence";
import type { Telegram } from "../channels/telegram/telegram";
import type { VoiceLoop } from "../voice-loop-types";
import { createSelfReport, executorCheck, modelCheck, selfTestCause, startSelf } from "./self";

/** The report's file: every test starts without a cause. */
const reportFile = join(homeDir(), "self-report.json");

const catalog = (
  models: { provider: string; id: string }[],
  source: "live" | "cache" | "builtin",
): ProviderModels =>
  ({
    list: () => models,
    source: () => source,
  }) as unknown as ProviderModels;

test("the cause is the first check that did not pass, in plain words", () => {
  expect(selfTestCause([{ name: "the executor", status: "ok" }])).toBeUndefined();
  expect(
    selfTestCause([
      { name: "the executor", status: "ok" },
      { name: "the configured model", status: "failed", reason: "the configured model google/x is not one the provider offers" },
    ]),
  ).toBe("the configured model google/x is not one the provider offers");
  expect(selfTestCause([{ name: "the executor", status: "failed" }])).toBe("the executor is not ready");
});

test("an executor that cannot start is a failure, and it says why", () => {
  expect(executorCheck({ status: "ok" })).toEqual({ name: "the executor", status: "ok" });
  expect(executorCheck({ status: "failed", reason: "the sandbox did not start: Operation not permitted" })).toEqual({
    name: "the executor",
    status: "failed",
    reason: "the sandbox did not start: Operation not permitted",
  });
  expect(executorCheck({ status: "unknown" })).toEqual({
    name: "the executor",
    status: "failed",
    reason: "the executor did not start",
  });
});

test("the configured model must be one the provider's own list holds", () => {
  expect(modelCheck({ provider: "google", model: "gemini-3.5-flash-lite", catalog: catalog([{ provider: "google", id: "gemini-3.5-flash-lite" }], "live") })).toEqual({
    name: "the configured model",
    status: "ok",
  });
  expect(modelCheck({ provider: "google", model: "gemini-9", catalog: catalog([{ provider: "google", id: "gemini-3.5-flash-lite" }], "cache") })).toEqual({
    name: "the configured model",
    status: "failed",
    reason: "the configured model google/gemini-9 is not one the provider offers",
  });
  // The builtin list is the pinned choices, not the provider's: it cannot say anything.
  expect(modelCheck({ provider: "google", model: "gemini-9", catalog: catalog([], "builtin") })).toEqual({
    name: "the configured model",
    status: "unknown",
  });
});

test("the report tells the owner once per cause, and a failed send is tried again", async () => {
  rmSync(reportFile, { force: true });
  const sent: string[] = [];
  const report = createSelfReport({
    send: async (text) => { sent.push(text); return { ok: true }; },
    file: reportFile,
    onStage: () => {},
  });
  await report.tell("the sandbox did not start", "first");
  await report.tell("the sandbox did not start", "first");
  expect(sent).toEqual(["first"]);
  await report.tell("the model is not offered", "second");
  expect(sent).toEqual(["first", "second"]);

  rmSync(reportFile, { force: true });
  const failed = createSelfReport({
    send: async () => ({ ok: false, reason: "no network" }),
    file: reportFile,
    onStage: () => {},
  });
  await failed.tell("the sandbox did not start", "first");
  await failed.tell("the sandbox did not start", "first");
  const retried = createSelfReport({
    send: async () => ({ ok: true }),
    file: reportFile,
    onStage: () => {},
  });
  await retried.tell("the sandbox did not start", "first");
  expect(sent).toEqual(["first", "second"]);
});

/** The gateway's own wiring with everything fake around it. */
const gateway = (deps: {
  executor?: { status: "ok" | "failed" | "unknown"; reason?: string };
  view?: unknown;
  active?: boolean;
  requests?: unknown[];
  voice?: string;
  speech?: boolean;
  playing?: () => boolean;
  heads?: string[];
  supervised?: boolean;
}) => {
  const texts: string[] = [];
  const exits: string[] = [];
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  const clock = {
    now: () => 0,
    setTimer: (callback: () => void) => { clock.tick = callback; return callback; },
    clearTimer: () => {},
    tick: () => {},
  };
  let index = 0;
  startSelf({
    active: async () => deps.active ?? false,
    controller: {
      view: async () => deps.view,
      requests: async () => deps.requests ?? [],
    } as unknown as TaskController,
    loop: { state: () => ({ voice: deps.voice ?? "IDLE" }) } as unknown as VoiceLoop,
    presence: { reading: () => ({ recentSpeech: deps.speech ?? false }) } as unknown as Presence,
    playing: deps.playing ?? (() => false),
    catalog: catalog([{ provider: "google", id: "gemini-3.5-flash-lite" }], "live"),
    model: { provider: "google", model: "gemini-3.5-flash-lite" },
    executor: async () => deps.executor ?? { status: "ok" },
    telegram: () =>
      ({ send: async (text: string) => { texts.push(text); return { ok: true, messageIds: [1] }; } }) as unknown as Telegram,
    language: () => "en",
    supervised: deps.supervised ?? false,
    onStage: (stage, fields) => { stages.push({ stage, fields }); },
    exit: (reason) => { exits.push(reason); },
    clock,
    head: async () => deps.heads?.[Math.min(index++, (deps.heads?.length ?? 1) - 1)],
  });
  return { texts, exits, stages, clock };
};

test("a failed self-test sends the owner one text with the cause, and the same cause says nothing again", async () => {
  rmSync(reportFile, { force: true });
  const g = gateway({ executor: { status: "failed", reason: "the sandbox did not start: Operation not permitted" } });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(g.texts).toEqual([
    "⚠ The gateway's self-test failed: the sandbox did not start: Operation not permitted",
  ]);
  expect(g.stages).toContainEqual({
    stage: "self_test_failed",
    fields: { cause: "the sandbox did not start: Operation not permitted" },
  });

  // The next start fails the same way: the cause did not change, so nothing is sent.
  const again = gateway({ executor: { status: "failed", reason: "the sandbox did not start: Operation not permitted" } });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(again.texts).toEqual([]);
});

test("a running task, a pending approval, a live voice session, recent speech and a sound on the board each keep the gateway as it is", async () => {
  for (const busy of [
    { view: { state: "running" }, active: true },
    { requests: [{ requestId: "r-1" }] },
    { voice: "REPLY_SPEAKING" },
    { speech: true },
    { playing: () => true },
  ]) {
    rmSync(reportFile, { force: true });
    const g = gateway({ ...busy, supervised: true, heads: ["aaa", "bbb"] });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await g.clock.tick();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(g.exits).toEqual([]);
  }
});

test("a sound playing on the board holds the self-restart until it ends", async () => {
  rmSync(reportFile, { force: true });
  let playing = true;
  const g = gateway({ playing: () => playing, supervised: true, heads: ["aaa", "bbb"] });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await g.clock.tick();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(g.exits).toEqual([]);
  playing = false;
  await g.clock.tick();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(g.exits).toEqual(["self restart to bbb"]);
});

test("an older running task blocks restart when the focused task is newer and needs attention", async () => {
  rmSync(reportFile, { force: true });
  const g = gateway({
    // The active query finds the older running row; view returns the newer parked row.
    active: true,
    view: { id: "newer", state: "needs_attention" },
    supervised: true,
    heads: ["aaa", "bbb"],
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await g.clock.tick();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(g.exits).toEqual([]);
});

test("a needs_attention task alone still allows restart when HEAD moves", async () => {
  rmSync(reportFile, { force: true });
  const g = gateway({
    active: false,
    view: { id: "newer", state: "needs_attention" },
    supervised: true,
    heads: ["aaa", "bbb"],
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await g.clock.tick();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(g.exits).toEqual(["self restart to bbb"]);
});

test("an idle supervised gateway leaves for the new build when the checkout's HEAD moved", async () => {
  rmSync(reportFile, { force: true });
  const g = gateway({ supervised: true, heads: ["aaa", "bbb"] });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await g.clock.tick();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(g.exits).toEqual(["self restart to bbb"]);
  expect(g.stages).toContainEqual({ stage: "self_restart", fields: { from: "aaa", to: "bbb" } });
});
