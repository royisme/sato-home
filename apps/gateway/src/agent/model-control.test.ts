// k-models-control-1: the holder switches self (and clears it back to following the controller), thinking levels,
// the web search setting and the judge's off, and each switch round-trips through the real config store.
// A temporary HOMEAGENT_HOME; no model, no network, no mock.module. Caller: `bun test`.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { storeRig } from "../../test/model-store-rig";

const rigs: ReturnType<typeof storeRig>[] = [];
const rig = () => { const made = storeRig(); rigs.push(made); return made; };
afterEach(() => { for (const made of rigs.splice(0)) made.clean(); });

test("self: a listed pick is saved with the controller's thinking, null clears it, and the file loads it as undefined", () => {
  const t = rig();
  expect(t.choice.strong()).toBeUndefined();
  expect(t.choice.switchStrong(null)).toBe("same");
  expect(t.choice.switchStrong({ provider: "google", model: "not-listed" })).toBe("unknown");
  expect(t.choice.switchStrong({ provider: "google", model: "gemini-3.5-flash" })).toBe("switched");
  expect(t.choice.strong()).toEqual({ provider: "google", model: "gemini-3.5-flash", thinking: "minimal" });
  expect(t.choice.switchStrong({ provider: "google", model: "gemini-3.5-flash" })).toBe("same");
  expect(t.choice.switchStrong(null)).toBe("switched");
  expect(t.choice.strong()).toBeUndefined();
  expect(t.read().controller.strong).toBeUndefined();
  const file = JSON.parse(readFileSync(join(t.env.HOMEAGENT_HOME, "config.json"), "utf8"));
  expect(file.controller?.strong).toBeUndefined();
});

test("thinking: levels are checked, the controller's applies to the conversation, self gets its own entry, the mouth saves its level", async () => {
  const t = rig();
  expect(t.choice.thinking("controller")).toBe("minimal");
  expect(t.choice.switchThinking("controller", "extreme")).toBe("unknown");
  expect(t.choice.switchThinking("controller", "minimal")).toBe("same");
  expect(t.choice.switchThinking("controller", "high")).toBe("switched");
  await Promise.resolve();
  expect(t.applied).toEqual([{ model: "gemini-3.5-flash-lite", thinking: "high" }]);
  expect(t.read().controller.llm.thinking).toBe("high");
  expect(t.choice.thinking("controller")).toBe("high");

  t.flight.busy = true;
  expect(t.choice.switchThinking("controller", "low")).toBe("pending");
  expect(t.applied).toHaveLength(1);
  t.flight.busy = false;
  await t.choice.settle();
  expect(t.applied.at(-1)).toEqual({ model: "gemini-3.5-flash-lite", thinking: "low" });

  expect(t.choice.switchThinking("self", "medium")).toBe("switched");
  expect(t.read().controller.strong).toEqual({ provider: "google", model: "gemini-3.5-flash-lite", thinking: "medium" });
  expect(t.choice.thinking("self")).toBe("medium");

  expect(t.choice.switchThinking("mouth", "off")).toBe("switched");
  expect(t.read().controller.mouth.thinking).toBe("off");
  expect(t.choice.thinking("mouth")).toBe("off");
});

test("web search: the engine and model are checked and saved; an unsafe model id is refused", () => {
  const t = rig();
  expect(t.choice.webSearch()).toEqual({ engine: "auto", model: "" });
  expect(t.choice.switchWebSearch({ engine: "bing" })).toBe("unknown");
  expect(t.choice.switchWebSearch({ model: "../evil?x" })).toBe("unknown");
  expect(t.choice.switchWebSearch({ engine: "auto" })).toBe("same");
  expect(t.choice.switchWebSearch({ engine: "tavily" })).toBe("switched");
  expect(t.choice.switchWebSearch({ model: "gemini-3.5-flash" })).toBe("switched");
  expect(t.read().webSearch).toEqual({ engine: "tavily", model: "gemini-3.5-flash", defaultBlockedDomains: [] });
  expect(t.choice.switchWebSearch({ model: "" })).toBe("switched");
  expect(t.choice.webSearch()).toEqual({ engine: "tavily", model: "" });
});

test("judge: off is always a valid target and a listed model turns it back on", () => {
  const t = rig();
  expect(t.choice.switchJudge("not/listed")).toBe("unknown");
  expect(t.choice.switchJudge("off")).toBe("switched");
  expect(t.read().controller.judge.model).toBe("off");
  expect(t.choice.switchJudge("off")).toBe("same");
  expect(t.choice.switchJudge("google/gemini-decision-1")).toBe("switched");
  expect(t.choice.judge()).toBe("google/gemini-decision-1");
});
