// Proves model allowlists, independent STT/TTS saves, pending controller switches, task/role switches and the live mouth model and switch.
import { expect, test } from "bun:test";
import { VOICE_PAIRS } from "../config/model-lists";
import type { ProviderModels } from "../config/provider-models";
import { FLASH, LITE, modelRig, PAIR } from "../../test/model-fixture";
import { createModelChoice, usableChoices } from "./model-choice";
import { createModelTools, taskModelRefusal } from "./model-tools";

type Exec = (args: Record<string, string>) => Promise<{ output?: { type: string; text?: string }[] }>;
const run = async (tool: unknown, args: Record<string, string>) =>
  ((await (tool as { execute: Exec }).execute(args)).output ?? []).map((part) => part.text ?? "").join("");

test("a controller switch applies, saves and names the layer", async () => {
  const rig = modelRig();
  expect(await rig.choice.switchController("google", "gemini-3.5-flash")).toBe("switched");
  expect(rig.applied).toEqual(["gemini-3.5-flash"]);
  expect(rig.saved).toEqual([{ controller: { llm: { provider: "google", model: "gemini-3.5-flash", thinking: "minimal" } } }]);
  expect(rig.choice.controller()).toEqual(FLASH);
  expect(rig.stages).toEqual(["model_switched"]);
  expect(await rig.choice.switchController("google", "gemini-3.5-flash")).toBe("same");
});

test("only a listed model switches: an unknown controller, task or voice id changes nothing", async () => {
  const rig = modelRig();
  expect(await rig.choice.switchController("google", "gemini-9-ultra")).toBe("unknown");
  expect(rig.choice.switchTask("rm -rf")).toBe("unknown");
  expect(rig.choice.switchVoice("x+y")).toBe("unknown");
  expect(rig.choice.controller()).toEqual(LITE);
  expect(rig.applied).toEqual([]);
  expect(rig.saved).toEqual([]);
});

test("the task model switches for the next task; a per-task model overrides one task only", () => {
  const rig = modelRig();
  expect(rig.choice.modelFor("t1")).toBe("magpie/group/deepseek-flash");
  expect(rig.choice.switchTask("magpie/auto/gpt-6.1-sol")).toBe("switched");
  expect(rig.saved).toEqual([{ task: { defaultModel: "magpie/auto/gpt-6.1-sol" } }]);
  rig.choice.remember("t2", "magpie/group/deepseek-flash");
  expect(rig.choice.modelFor("t2")).toBe("magpie/group/deepseek-flash");
  expect(rig.choice.modelFor("t3")).toBe("magpie/auto/gpt-6.1-sol");
});

test("a non-pi executor takes no model: fixed, no choices, no model for a task", () => {
  const rig = modelRig("claude");
  expect(rig.choice.switchTask("magpie/auto/gpt-6.1-sol")).toBe("fixed");
  expect(rig.choice.taskChoices()).toEqual([]);
  expect(rig.choice.modelFor("t1")).toBeUndefined();
});

test("a choice the provider cannot resolve is dropped with model_choice_unknown", () => {
  const stages: string[] = [];
  const kept = usableChoices([LITE, FLASH], (_provider, model) => model === LITE.model, (stage) => stages.push(stage));
  expect(kept).toEqual([LITE]);
  expect(stages).toEqual(["model_choice_unknown"]);
});

test("set_task_model: an allowlisted model is set and stated; one off the list is refused with the list", async () => {
  const rig = modelRig();
  const [setTask, setVoice] = createModelTools(() => rig.choice);
  expect(await run(setTask, { model: "magpie/auto/gpt-6.1-sol" })).toContain("now magpie/auto/gpt-6.1-sol");
  expect(rig.choice.task()).toBe("magpie/auto/gpt-6.1-sol");
  const refused = await run(setTask, { model: "gpt-9" });
  expect(refused).toContain("model_not_allowed");
  expect(refused).toContain("magpie/group/deepseek-flash");
  expect(rig.choice.task()).toBe("magpie/auto/gpt-6.1-sol");
  expect(await run(setVoice, { stt: "gemini-3.5-transcribe-live", tts: "s2.1-pro-free" })).toContain("already");
  expect(await run(setVoice, { stt: "other", tts: "other" })).toContain("pair_not_allowed");
});

test("start_task's model check: allowlisted passes, others are refused, no holder says so", () => {
  const rig = modelRig();
  expect(taskModelRefusal(rig.choice, "magpie/auto/gpt-6.1-sol")).toBeUndefined();
  expect(taskModelRefusal(rig.choice, "gpt-9")).toContain("Allowed task models");
  expect(taskModelRefusal(undefined, "x")).toContain("not available");
});

test("F2: a switch during a turn waits, then lands when the turn ends", async () => {
  const rig = modelRig();
  rig.flight.busy = true;
  expect(await rig.choice.switchController("google", "gemini-3.5-flash")).toBe("pending");
  expect(rig.choice.controller()).toEqual(LITE);
  expect(rig.applied).toEqual([]);
  expect(rig.saved).toEqual([]);

  // The turn ends: the switch lands on the next wait.
  rig.flight.busy = false;
  await rig.choice.settle();
  expect(rig.events).toEqual(["apply"]);
  expect(rig.choice.controller()).toEqual(FLASH);
  expect(rig.saved).toHaveLength(1);
  await rig.choice.settle();
  expect(rig.events).toEqual(["apply"]);
});

test("F2: switching back to the active model while one waits cancels the wait", async () => {
  const rig = modelRig();
  rig.flight.busy = true;
  await rig.choice.switchController("google", "gemini-3.5-flash");
  expect(await rig.choice.switchController("google", "gemini-3.5-flash-lite")).toBe("same");
  await rig.choice.settle();
  expect(rig.applied).toEqual([]);
});

test("a Mouth pick saves only controller.mouth's provider and model and leaves the brain as it was (k-mouthpick-1)", () => {
  const rig = modelRig();
  expect(rig.choice.mind("mouth")).toEqual(LITE);
  expect(rig.choice.mouthEnabled()).toBe(true);
  expect(rig.choice.switchMind("mouth", "google", "gemini-3.5-flash")).toBe("switched");
  expect(rig.saved).toEqual([{ controller: { mouth: { provider: "google", model: "gemini-3.5-flash" } } }]);
  // The merge keeps the mind's own thinking; the brain and its allowlist are never touched.
  expect(rig.choice.controller()).toEqual(LITE);
  expect(rig.applied).toEqual([]);
  expect(rig.stages).toEqual(["model_switched"]);
  expect(rig.stageFields).toEqual([{ layer: "mouth", from: "google/gemini-3.5-flash-lite", to: "google/gemini-3.5-flash" }]);
  expect(rig.choice.switchMind("mouth", "google", "gemini-3.5-flash-lite")).toBe("same");
});

test("the mouth switch writes only the enabled flag once, even during a turn (k-mouthswitch-1)", () => {
  const rig = modelRig();
  rig.flight.busy = true;
  expect(rig.choice.switchMouth(false)).toBe("switched");
  expect(rig.choice.mouthEnabled()).toBe(false);
  expect(rig.choice.switchMouth(false)).toBe("same");
  expect(rig.saved).toEqual([{ controller: { mouth: { enabled: false } } }]);
  expect(rig.stages).toEqual(["model_switched"]);
  expect(rig.stageFields).toEqual([{ layer: "mouth-switch", from: "on", to: "off" }]);
  expect(rig.applied).toEqual([]);
});

test("an unknown mouth model falls back to the brain's choice with one stage line per distinct value over repeated calls (k-mouthpick-1)", () => {
  const unknown = { provider: "other", model: "nowhere", thinking: "low" };
  const rig = modelRig("pi", { minds: { read: () => ({ mouth: unknown, mouthEnabled: true }), known: () => false } });
  expect(rig.choice.mind("mouth")).toEqual(LITE);
  expect(rig.choice.mind("mouth")).toEqual(LITE);
  expect(rig.stages).toEqual(["mouth_model_unknown"]);
  expect(rig.stageFields).toEqual([{ provider: "other", model: "nowhere" }]);
});

test("a model the registry rejects is not in mindChoices and switchMind refuses it (k-mouthpick-1)", () => {
  const rig = modelRig("pi", { minds: { read: () => ({ mouth: LITE, mouthEnabled: true }), known: (ref) => ref.model !== FLASH.model } });
  expect(rig.choice.mindChoices()).toEqual([LITE]);
  expect(rig.choice.switchMind("mouth", "google", "gemini-3.5-flash")).toBe("unknown");
  expect(rig.choice.switchMind("mouth", "gpt", "made-up")).toBe("unknown");
  expect(rig.saved).toEqual([]);
  expect(rig.stages).toEqual([]);
});

test("switchMind compares the pick with the stored mind, so the brain's model is saved over an unknown one (d-issues-2, #123)", () => {
  // Proves picking the brain's model over an unknown stored mind saves the pick instead of answering "same".
  const unknown = { provider: "other", model: "nowhere", thinking: "low" };
  const rig = modelRig("pi", { minds: { read: () => ({ mouth: unknown, mouthEnabled: true }), known: (ref) => ref.model !== "nowhere" } });
  expect(rig.choice.switchMind("mouth", LITE.provider, LITE.model)).toBe("switched");
  expect(rig.saved).toEqual([{ controller: { mouth: { provider: LITE.provider, model: LITE.model } } }]);
  expect(rig.stageFields).toEqual([{ layer: "mouth", from: "other/nowhere", to: `${LITE.provider}/${LITE.model}` }]);
});

test("STT switches only its own setting and pairs with every built-in TTS choice", () => {
  const rig = modelRig("pi", { pairs: VOICE_PAIRS });
  const eleven = { provider: "elevenlabs", model: "scribe_v3_live" };
  const cohere = { provider: "cohere-local", model: "cohere-local" };
  expect(rig.choice.sttChoices()).toEqual([eleven, PAIR.stt, cohere]);
  expect(rig.choice.voiceChoices()).toEqual([
    ...VOICE_PAIRS.map(({ tts }) => ({ stt: eleven, tts })),
    ...VOICE_PAIRS.map(({ tts }) => ({ stt: PAIR.stt, tts })),
    ...VOICE_PAIRS.map(({ tts }) => ({ stt: cohere, tts })),
  ]);
  expect(rig.choice.switchStt("google", "scribe_v3_live")).toBe("unknown");
  expect(rig.choice.switchStt("google", PAIR.stt.model)).toBe("same");
  expect(rig.choice.switchStt(eleven.provider, eleven.model)).toBe("switched");
  expect(rig.choice.voice()).toEqual({ stt: eleven, tts: PAIR.tts });
  expect(rig.saved).toEqual([{ voice: { stt: eleven } }]);
  expect(rig.stageFields).toEqual([{ layer: "stt", from: `google/${PAIR.stt.model}`, to: "elevenlabs/scribe_v3_live" }]);
});

test("switchTts and set_voice_provider accept dynamically discovered TTS models and reject unknown ones", async () => {
  const saved: Record<string, unknown>[] = [];
  const catalog: ProviderModels = {
    refresh: async () => true,
    list: () => [],
    get: () => undefined,
    source: () => "live",
    listTts: () => [
      { provider: "fish", id: "s2.1-pro-free" },
      { provider: "elevenlabs", id: "eleven_v4_turbo", name: "Eleven v4 Turbo" },
    ],
    ttsSource: () => "live",
  };
  const choice = createModelChoice({
    controller: { choices: [LITE], active: LITE },
    task: { kind: "pi", allowlist: ["magpie/group/deepseek-flash"], current: "magpie/group/deepseek-flash" },
    voice: { pairs: [PAIR], active: PAIR },
    elevenLabsAvailable: true,
    minds: { read: () => ({ mouth: LITE, mouthEnabled: true }), known: () => true },
    roles: { vision: { model: "magpie/minimax-cn/MiniMax-M3", allowlist: ["magpie/minimax-cn/MiniMax-M3"] } },
    catalog,
    save: (patch) => void saved.push(patch),
  });
  const turbo = { provider: "elevenlabs", model: "eleven_v4_turbo" };
  const eleven = { provider: "elevenlabs", model: "scribe_v3_live" };
  const cohere = { provider: "cohere-local", model: "cohere-local" };
  expect(choice.voiceChoices()).toEqual([
    { stt: eleven, tts: PAIR.tts }, { stt: eleven, tts: turbo },
    { stt: PAIR.stt, tts: PAIR.tts }, { stt: PAIR.stt, tts: turbo },
    { stt: cohere, tts: PAIR.tts }, { stt: cohere, tts: turbo },
  ]);
  expect(choice.switchTts("elevenlabs", "unknown_model")).toBe("unknown");
  expect(choice.switchTts(turbo.provider, turbo.model)).toBe("switched");
  expect(choice.switchTts(turbo.provider, turbo.model)).toBe("same");
  expect(choice.voice()).toEqual({ stt: PAIR.stt, tts: turbo });
  expect(saved).toEqual([{ voice: { tts: turbo } }]);

  const [, setVoice] = createModelTools(() => choice);
  expect(await run(setVoice, { stt: eleven.model, tts: "s2.1-pro-free" })).toContain("now scribe_v3_live+s2.1-pro-free");
  expect(choice.voice().tts).toEqual({ provider: "fish", model: "s2.1-pro-free" });
});
