// Proves the Telegram judge picker saves exact discovered ids, preserves held ids and rejects stale callbacks without network or model calls.
import { expect, test } from "bun:test";
import { createModelChoice } from "../../agent/model-choice";
import { defaultConfig } from "../../config/schema";
import type { ProviderModels } from "../../config/provider-models";
import { LITE, PAIR } from "../../../test/model-fixture";
import { MODEL_LINES } from "./telegram-lines";
import { createModelPicker, modelMainScreen, parseModelCallback, type ModelPickerDeps } from "./telegram-model";

const tap = (data: string) => ({ id: "cb", chatId: 42, fromId: 42, messageId: 7, data });
const buttons = (markup: unknown): { text: string; callback_data: string }[] =>
  (markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();

function setup(model = "typesafe/jev-1.14") {
  const held = { model };
  const listed = ["openrouter/typesafe/jev-1.14", "google/gemini-decision-1"];
  const saved: Record<string, unknown>[] = [];
  const stages: Record<string, unknown>[] = [];
  const refreshes: string[] = [];
  const catalog: ProviderModels = {
    refresh: async () => { refreshes.push("catalog"); return true; },
    list: () => [], get: () => undefined, source: () => "builtin",
  };
  const choice = createModelChoice({
    controller: { choices: [LITE], active: LITE },
    task: { kind: "pi", current: "magpie/task/model", allowlist: ["magpie/task/model"] },
    voice: { pairs: [PAIR], active: PAIR },
    elevenLabsAvailable: true,
    roles: defaultConfig().roles,
    minds: { read: () => ({ mouth: LITE, mouthEnabled: true }), known: () => true },
    judge: {
      read: () => held.model,
      models: { refresh: async () => { refreshes.push("judge"); }, list: () => [...listed] },
    },
    catalog,
    save: (patch) => {
      saved.push(patch);
      // Boundary: this recording config-store fake applies the judge patch the holder emits.
      held.model = (patch as { controller: { judge: { model: string } } }).controller.judge.model;
    },
    onStage: (_stage, fields) => { stages.push(fields!); },
  });
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const api: ModelPickerDeps["api"] = {
    async call<T>(method: string, params: object) {
      calls.push({ method, body: params as Record<string, unknown> });
      // Boundary: the picker reads only ok from the Telegram API's successful edit/ack response.
      return { ok: true, result: true as T };
    },
  };
  const picker = createModelPicker({ api, choice, catalog, language: () => "en" });
  const last = () => calls.filter((call) => call.method === "editMessageText").at(-1)!.body;
  const answer = () => calls.filter((call) => call.method === "answerCallbackQuery").at(-1)!.body.text;
  return { held, listed, saved, stages, refreshes, choice, picker, last, answer, catalog };
}

// Proves live discovery is refreshed before drawing and held and discovered ids form three provider groups.
test("the judge layer shows its held id, three choices, provider ticks and unknown price rows", async () => {
  const t = setup();
  const main = await t.picker.show();
  if (typeof main === "string") throw new Error("Expected a picker screen");
  expect(t.refreshes).toEqual(["catalog", "judge"]);
  expect(main.text).toContain("Small voice model: gemini-3.5-flash-lite (on: answers voice first)\nJudge: typesafe/jev-1.14\nController:");
  expect(buttons(main.replyMarkup)).toContainEqual({ text: "Judge (3)", callback_data: "m:j" });
  expect(parseModelCallback("m:j:r2:0")).toEqual({ kind: "pick", layer: "j", provider: 2, index: 0 });
  await t.picker.onCallback(tap("m:j"));
  expect(buttons(t.last().reply_markup).slice(0, 3)).toEqual([
    { text: "✓ typesafe (1)", callback_data: "m:j:r0" },
    { text: "openrouter (1)", callback_data: "m:j:r1" },
    { text: "google (1)", callback_data: "m:j:r2" },
  ]);
  expect(t.last().text).toBe("Layer: Judge — Select a provider:");
  await t.picker.onCallback(tap("m:j:r1"));
  expect(t.last().text).toBe("Layer: Judge — Provider: openrouter — Select a model:\ntypesafe/jev-1.14 · ? · price unknown");
  expect(t.saved).toEqual([]);
});

// Proves judge discovery starts while catalog discovery is still pending, keeping their waits concurrent.
test("opening the picker refreshes the catalog and judge choices in parallel", async () => {
  const t = setup();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  t.catalog.refresh = async () => { await ready; return true; };
  const shown = t.picker.show();
  try {
    expect(t.refreshes).toEqual(["judge"]);
  } finally {
    release();
    await shown;
  }
});

// Proves both live id shapes save verbatim through callbacks even with a chat catalog present.
test.each([
  [2, "google/gemini-decision-1", "gemini-decision-1"],
  [1, "openrouter/typesafe/jev-1.14", "jev-1.14"],
] as const)("the judge callback for provider %s saves %s unchanged", async (provider, model, short) => {
  const t = setup();
  await t.picker.onCallback(tap("m:j"));
  await t.picker.onCallback(tap(`m:j:r${provider}`));
  await t.picker.onCallback(tap(`m:j:r${provider}:0`));
  expect(t.saved).toEqual([{ controller: { judge: { model } } }]);
  expect(t.answer()).toBe(MODEL_LINES.en.switched(short));
  expect(t.choice.judge()).toBe(model);
  expect(t.last().text).toContain(`Judge: ${model}`);
  expect(t.stages).toEqual([{ layer: "judge", from: "typesafe/jev-1.14", to: model }]);
});

// Proves the held bare id is accepted as same before consulting the discovered allowlist.
test("tapping the held judge row answers same and saves nothing", async () => {
  const t = setup();
  expect(t.choice.switchJudge("typesafe/jev-1.14")).toBe("same");
  await t.picker.onCallback(tap("m:j"));
  await t.picker.onCallback(tap("m:j:r0"));
  expect(buttons(t.last().reply_markup)[0]!.text).toBe("✓ jev-1.14");
  await t.picker.onCallback(tap("m:j:r0:0"));
  expect(t.answer()).toBe(MODEL_LINES.en.same);
  expect(t.saved).toEqual([]);
});

// Proves off uses the localized main label and never becomes an option, while malformed ids are skipped.
test("an off judge lists only the two discovered models and no off option", async () => {
  const t = setup("off");
  t.listed.push("off", "no-slash");
  const main = await t.picker.show();
  if (typeof main === "string") throw new Error("Expected a picker screen");
  expect(main.text).toContain("Judge: Off");
  expect(modelMainScreen(t.choice, "zh").text).toContain(`判断：${MODEL_LINES.zh.off}`);
  expect(buttons(main.replyMarkup)).toContainEqual({ text: "Judge (2)", callback_data: "m:j" });
  await t.picker.onCallback(tap("m:j"));
  expect(buttons(t.last().reply_markup).slice(0, 2).map((button) => button.text)).toEqual(["openrouter (1)", "google (1)"]);
  await t.picker.onCallback(tap("m:j:r0"));
  expect(buttons(t.last().reply_markup).filter((button) => button.callback_data.startsWith("m:j:r"))).toEqual([
    { text: "jev-1.14", callback_data: "m:j:r0:0" },
  ]);
});

// Proves stale callbacks retain their displayed identity and cannot save a removed discovery id.
test("a judge model removed since the provider screen expires without saving", async () => {
  const t = setup();
  await t.picker.onCallback(tap("m:j"));
  await t.picker.onCallback(tap("m:j:r2"));
  t.listed.pop();
  expect(t.choice.switchJudge("google/gemini-decision-1")).toBe("unknown");
  await t.picker.onCallback(tap("m:j:r2:0"));
  expect(t.answer()).toBe(MODEL_LINES.en.expired);
  expect(t.saved).toEqual([]);
});

// Proves a newly held id already in discovery is not duplicated and ids split only at the first slash.
test("a listed held judge model appears once with the correct provider tick", async () => {
  const t = setup("openrouter/typesafe/jev-1.14");
  const main = await t.picker.show();
  if (typeof main === "string") throw new Error("Expected a picker screen");
  expect(buttons(main.replyMarkup)).toContainEqual({ text: "Judge (2)", callback_data: "m:j" });
  await t.picker.onCallback(tap("m:j"));
  expect(buttons(t.last().reply_markup)[0]!.text).toBe("✓ openrouter (1)");
  await t.picker.onCallback(tap("m:j:r0"));
  expect(t.last().text).toContain("typesafe/jev-1.14 · ? · price unknown");
  await t.picker.onCallback(tap("m:j:r0:0"));
  expect(t.answer()).toBe(MODEL_LINES.en.same);
  expect(t.saved).toEqual([]);
});
