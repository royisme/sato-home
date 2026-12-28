// Proves the provider health probe degrades after two failures, sends one line in the owner's language and never changes liveness.
import { expect, test } from "bun:test";
import type { Telegram } from "../channels/telegram/telegram";
import type { Lang } from "../voice/host-lines";
import { createHealth } from "./health";
import { createProviderHealth, startProviderHealth } from "./provider-health";

/** A clock that never fires: only the test moves the states. */
const quietClock = { now: () => 0, setTimer: () => 0, clearTimer: () => {} };

/** The Telegram client that only records what the owner would read. */
const recordingTelegram = (sent: string[]): Telegram => ({
  send: async (text: string) => {
    sent.push(text);
    return { ok: true, messageIds: [sent.length] };
  },
  sendFile: async () => ({ ok: true, messageIds: [0] }),
});

/** The fetch that leaves Google alone and answers Fish with the given status. */
const fishAnswers = (status: () => number) =>
  (async (input: string | URL | Request) =>
    String(input).includes("fish.audio")
      ? new Response("nope", { status: status() })
      : new Response("{}", { status: 200 })) as unknown as typeof fetch;

const threeKeys = {
  stt: { provider: "google", apiKey: "gemini-key" },
  llm: { provider: "google", apiKey: "gemini-key" },
  tts: { provider: "fish", apiKey: "fish-key" },
};

/** Lets the pending cycles of a start settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("two failures degrade a provider and send one line, a third sends nothing, a success recovers", async () => {
  const sent: string[] = [];
  let fish = 200;
  const watch = startProviderHealth({
    keys: threeKeys,
    language: () => "en",
    fetch: fishAnswers(() => fish),
    clock: quietClock,
  });
  // The client comes with `start`, whose one cycle finds Fish well; the rest of the test moves the states with `run`.
  watch.start(recordingTelegram(sent));
  await settle();
  fish = 401;
  await watch.run();
  expect(watch.status()).toEqual([
    { name: "stt", status: "ok" },
    { name: "llm", status: "ok" },
    { name: "tts", status: "ok" },
  ]);
  expect(sent.length).toBe(0);
  await watch.run();
  expect(watch.status()).toEqual([
    { name: "stt", status: "ok" },
    { name: "llm", status: "ok" },
    { name: "tts", status: "degraded" },
  ]);
  expect(sent.length).toBe(1);
  expect(sent[0]).toContain("degraded");
  await watch.run();
  expect(sent.length).toBe(1);
  fish = 200;
  await watch.run();
  expect(watch.status()[2]).toEqual({ name: "tts", status: "ok" });
  expect(sent.length).toBe(2);
  expect(sent[1]).toContain("back");
});

test("the lines follow the owner's language", async () => {
  const lines = async (language: Lang): Promise<string[]> => {
    const sent: string[] = [];
    let fish = 200;
    const watch = startProviderHealth({
      keys: threeKeys,
      language: () => language,
      fetch: fishAnswers(() => fish),
      clock: quietClock,
    });
    watch.start(recordingTelegram(sent));
    await settle();
    fish = 401;
    await watch.run();
    await watch.run();
    return sent;
  };
  const zh = await lines("zh");
  expect(zh.length).toBe(1);
  expect(zh[0]).toContain("语音合成");
  expect(zh[0]).not.toContain("speech");
  const en = await lines("en");
  expect(en.length).toBe(1);
  expect(en[0]).toContain("speech synthesis");
  expect(en[0]).not.toContain("语音");
});

test("no line is sent when Telegram is not configured", async () => {
  const stages: string[] = [];
  const watch = startProviderHealth({
    keys: threeKeys,
    language: () => "en",
    fetch: fishAnswers(() => 401),
    clock: quietClock,
    onStage: (stage) => {
      stages.push(stage);
    },
  });
  await watch.run();
  await watch.run();
  expect(watch.status()[2]).toEqual({ name: "tts", status: "degraded" });
  expect(stages).toEqual(["telegram_not_configured"]);
});

test("a degraded provider never changes the liveness verdict", async () => {
  const watch = startProviderHealth({
    keys: threeKeys,
    language: () => "en",
    fetch: fishAnswers(() => 401),
    clock: quietClock,
  });
  await watch.run();
  await watch.run();
  const health = createHealth({
    probes: [{ name: "sqlite", check: () => true }],
    providers: () => watch.status(),
  });
  expect((await health.run()).every((result) => result.status === "ok")).toBe(true);
  const report = await health.report();
  expect(report.probes.every((result) => result.status === "ok")).toBe(true);
  expect(report.providers[2]).toEqual({ name: "tts", status: "degraded" });
});

test("a probe that cannot be evaluated moves no state", async () => {
  const health = createProviderHealth({
    probes: [{ name: "stt", check: () => "unknown" }],
    clock: quietClock,
  });
  await health.run();
  expect(health.status()).toEqual([{ name: "stt", status: "ok" }]);
});

test("the probes run every five minutes", async () => {
  const timers: { callback: () => void; ms: number }[] = [];
  const clock = {
    now: () => 0,
    setTimer: (callback: () => void, ms: number) => {
      timers.push({ callback, ms });
      return timers.length;
    },
    clearTimer: () => {},
  };
  let checks = 0;
  const health = createProviderHealth({
    probes: [{ name: "stt", check: () => { checks += 1; return true; } }],
    clock,
  });
  health.start();
  await settle();
  expect(checks).toBe(1);
  expect(timers[0]?.ms).toBe(300_000);
  timers[0]?.callback();
  await settle();
  expect(checks).toBe(2);
  expect(timers[1]?.ms).toBe(300_000);
  health.stop();
});
