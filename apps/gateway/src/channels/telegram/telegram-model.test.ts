// Proves Telegram /model layers, stage facts, newest calls, pagination, staleness and callback byte bounds without model calls.
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiFile } from "../../agent/pi-providers";
import { modelRig, FIXTURE_ROLES, FLASH, LITE, PAIR } from "../../../test/model-fixture";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { VOICE_PAIRS } from "../../config/model-lists";
import { defaultConfig } from "../../config/schema";
import { createProviderModels, type CatalogLayer, type CatalogSource, type ModelInfo, type ProviderModels, type TtsModelInfo } from "../../config/provider-models";
import { statusText } from "./telegram-commands";
import { createTelegramApi } from "./telegram-api";
import { routeCallback } from "./telegram-callbacks";
import { MODEL_LINES } from "./telegram-lines";
import { CALLBACK_LIMIT_BYTES, createModelPicker, modelInfoLine, modelMainScreen, parseModelCallback, PAGE_SIZE, stageOf, type StageFacts } from "./telegram-model";

const tap = (data: string, messageId = 7) => ({ id: "cb-1", chatId: 42, fromId: 42, messageId, data });
type Button = { text: string; callback_data: string };
const keyboard = (markup: unknown): Button[][] => (markup as { inline_keyboard: Button[][] }).inline_keyboard;
const rows = (markup: unknown): Button[] => keyboard(markup).flat();
const screen = (answer: unknown) => answer as { text: string; replyMarkup: object };
const model = (provider: string, id: string, vision = true): ModelInfo => ({ provider, id, vision, thinking: false, contextTokens: 1_000_000, maxOutputTokens: 65500, inputPerMTok: provider === "magpie" ? 0 : 1.5, outputPerMTok: provider === "magpie" ? 0 : 9, priceSource: provider === "magpie" ? "free" : "provider" });
const EN_STT = "STT order (the next only when one fails): streaming (board, page) Gemini (gemini-3.5-transcribe-live) → ElevenLabs (scribe_v3); voice notes Gemini (gemini-3.8-flash) → ElevenLabs (scribe_v3)";

function setup(language: "zh" | "en" = "en", kind: "pi" | "claude" = "pi") {
  const server = startFakeTelegram();
  const lists: Record<CatalogLayer, ModelInfo[]> = {
    c: [model("google", "gemini-3.5-flash-lite"), model("google", "gemini-3.5-flash"), model("google", "gemini-new")],
    t: Array.from({ length: PAGE_SIZE + 2 }, (_, index) => model("magpie", index === 0 ? "group/deepseek-flash" : `group/model-${index}`)),
    vision: FIXTURE_ROLES.vision.allowlist.map((id) => model("magpie", id.slice("magpie/".length))),
  };
  const ttsList: TtsModelInfo[] = [
    { provider: "fish", id: "s2.1-pro-free" },
    { provider: "fish", id: "s2.1-pro" },
    ...Array.from({ length: PAGE_SIZE + 1 }, (_, index) => ({
      provider: "elevenlabs",
      id: index === 0 ? "eleven_v4_turbo" : `eleven_model_${index}`,
      name: index === 0 ? "Eleven v4 Turbo" : `Eleven Model ${index}`,
    })),
    { provider: "omnivoice", id: "omnivoice" },
  ];
  let ttsSourceValue: CatalogSource | undefined = "live";
  const catalog: ProviderModels = {
    refresh: async () => true,
    list: (layer) => lists[layer],
    listTts: () => ttsList,
    ttsSource: () => ttsSourceValue,
    get: (provider, id) => Object.values(lists).flat().find((model) => model.provider === provider && model.id === id),
    source: () => "live",
  };
  const rig = modelRig(kind, { catalog });
  const api = createTelegramApi({ token: "123:T", baseUrl: server.baseUrl });
  const picker = createModelPicker({ api, choice: rig.choice, catalog, language: () => language });
  const calls = (method: string) => server.calls.filter((call) => call.method === method);
  const last = () => calls("editMessageText").at(-1)!.body;
  const open = async (layer: CatalogLayer) => {
    await picker.onCallback(tap(`m:${layer}`));
    await picker.onCallback(tap(`m:${layer}:r0`));
  };
  return { server, lists, ttsList, setTtsSource: (next: CatalogSource | undefined) => { ttsSourceValue = next; }, catalog, rig, picker, calls, last, open };
}

test("recorded kinds map to their stages, preserving thread labels, bot identities and unknown kinds", () => {
  const label = (conv: string) => conv === "thread:id:2" ? "thread:法语" : conv;
  for (const [kind, expected] of [
    ["controller-thread:id:2", "thread:法语"],
    ["controller-thread:id:2-ops-bot", "thread:法语 · ops-bot"],
    ["controller-telegram", "Controller"], ["controller-page", "Controller"],
    ["controller-device", "Controller"], ["controller-chat", "Controller"],
    ["controller-self", "Self"], ["controller-telegram-ops-bot", "Controller · ops-bot"],
    ["mouth-device", "Small voice model"], ["brief", "Task"],
    ["reviewer", "reviewer"], ["owner", "owner"], ["future-kind", "future-kind"],
    ["controller-future-bot", "controller-future-bot"],
  ]) expect(stageOf(kind!, label, "en")).toBe(expected!);
  expect(stageOf("controller-self", label, "zh")).toBe("自身");
});

// Proves recorded vision calls use the same localized label as the vision layer.
test.each(["zh", "en"] as const)("the vision stage uses the vision layer label (%s)", (language) => {
  expect(stageOf("vision", (conv) => conv, language)).toBe(MODEL_LINES[language].visionLabel);
});

test("stage facts show configured models and merge calls by stage and model in newest order", () => {
  const { choice } = modelRig();
  const facts: StageFacts = {
    reviewer: ["magpie/reviewer-first", "magpie/reviewer-second"], search: "google/search-model",
    since: 0, time: (ms) => `time-${ms}`, label: (conv) => conv,
    calls: [
      { kind: "controller-telegram", model: "magpie/opencode-go/deepseek-v4.1-flash", lastAt: 10 },
      { kind: "brief", model: "magpie/zai/glm-5.4", lastAt: 20 },
      { kind: "controller-page", model: "magpie/opencode-go/deepseek-v4.1-flash", lastAt: 30 },
      { kind: "brief", model: "magpie/minimax-cn/MiniMax-M3", lastAt: 40 },
    ],
  };
  const plain = modelMainScreen(choice, "en");
  const shown = modelMainScreen(choice, "en", undefined, undefined, () => facts);
  expect(shown.text).toContain("Not switched here\nSelf: Follows the controller\nReviewer: magpie/reviewer-first → magpie/reviewer-second\nWeb search: google/search-model");
  expect(shown.text.split("\n").slice(-5, -2)).toEqual([
    "Called since time-0",
    "Task: magpie/minimax-cn/MiniMax-M3 time-40 · magpie/zai/glm-5.4 time-20",
    "Controller: magpie/opencode-go/deepseek-v4.1-flash time-30",
  ]);
  expect(shown.text.match(/magpie\/opencode-go\/deepseek-v4\.1-flash/g)).toHaveLength(1);
  expect(shown.replyMarkup).toEqual(plain.replyMarkup);
  facts.self = { provider: "magpie", model: "codex/gpt-6.2-sol" };
  facts.calls = [];
  const empty = modelMainScreen(choice, "en", undefined, undefined, () => facts).text;
  expect(empty).toContain("Self: magpie/codex/gpt-6.2-sol");
  expect(empty).toContain("Called since time-0\nNo calls yet.");
  expect(modelMainScreen(choice, "zh", undefined, undefined, () => facts).text).toContain("自 time-0 起的调用\n尚无调用。");
  expect(plain.text).not.toContain("Not switched here");
});

test("the picker reads stage facts again whenever it redraws the main screen", async () => {
  const t = setup();
  let since = 1;
  try {
    const picker = createModelPicker({
      api: createTelegramApi({ token: "123:T", baseUrl: t.server.baseUrl }), choice: t.rig.choice, catalog: t.catalog, language: () => "en",
      stages: () => ({ reviewer: [], search: "google/search", since, calls: [], time: String, label: (conv) => conv }),
    });
    expect(screen(await picker.show()).text).toContain("Called since 1");
    since = 2;
    await picker.onCallback(tap("m:back"));
    expect(t.last().text).toContain("Called since 2");
  } finally { t.server.stop(); }
});

test("callbacks encode layer, provider index, model index, pages, back and cancel", () => {
  expect(parseModelCallback("m:c")).toEqual({ kind: "layer", layer: "c" });
  expect(parseModelCallback("m:t:r0")).toEqual({ kind: "provider", layer: "t", provider: 0, page: 1 });
  expect(parseModelCallback("m:t:r0:p2")).toEqual({ kind: "provider", layer: "t", provider: 0, page: 2 });
  expect(parseModelCallback("m:vision:r0:2")).toEqual({ kind: "pick", layer: "vision", provider: 0, index: 2 });
  expect(parseModelCallback("m:c:back")).toEqual({ kind: "providers", layer: "c" });
  expect(parseModelCallback("m:s")).toEqual({ kind: "layer", layer: "s" });
  expect(parseModelCallback("m:v:r0")).toEqual({ kind: "provider", layer: "v", provider: 0, page: 1 });
  expect(parseModelCallback("m:v:r1:p2")).toEqual({ kind: "provider", layer: "v", provider: 1, page: 2 });
  expect(parseModelCallback("m:v:r1:2")).toEqual({ kind: "pick", layer: "v", provider: 1, index: 2 });
  expect(parseModelCallback("m:v:back")).toEqual({ kind: "providers", layer: "v" });
  expect(parseModelCallback("m:back")).toEqual({ kind: "back" });
  expect(parseModelCallback("m:x")).toEqual({ kind: "cancel" });
  for (const data of ["m:z", "m:c:0", "m:v:0", "m:v:p2", "m:c:r-1", "m:c:r0:p0", "m:c:r0:x", "m:c:r0:1:2", "m:back:1", "m:x:1", "m:v:r-1", "m:v:r0:p0", "ap:c:x"]) {
    expect(parseModelCallback(data)).toBeUndefined();
  }
});

test("main counts come from provider catalogs, including models absent from the code allowlist", async () => {
  const t = setup();
  try {
    const main = screen(await t.picker.show());
    expect(main.text).toContain("Controller: gemini-3.5-flash-lite");
    expect(main.text).toContain(`Speech to text (STT): gemini-3.5-transcribe-live\n${EN_STT}\nText to speech (TTS): s2.1-pro-free`);
    expect(main.text).toContain("Task: magpie/group/deepseek-flash (next task)");
    expect(main.text).toContain("Select a layer:");
    expect(keyboard(main.replyMarkup)).toEqual([
      [{ text: "Speech to text (STT) (3)", callback_data: "m:s" }, { text: `Text to speech (TTS) (${t.ttsList.length})`, callback_data: "m:v" }],
      [{ text: "Small voice model (3)", callback_data: "m:mouth" }, { text: "Turn small voice model off", callback_data: "m:sw:0" }],
      [{ text: `Controller (${t.lists.c.length})`, callback_data: "m:c" }, { text: `Task (${t.lists.t.length})`, callback_data: "m:t" }],
      [{ text: `Vision (${t.lists.vision.length})`, callback_data: "m:vision" }],
      [{ text: "✕ Cancel", callback_data: "m:x" }],
    ]);
    expect(t.rig.saved).toEqual([]);
    expect(t.rig.applied).toEqual([]);
  } finally { t.server.stop(); }
});

test.each(["zh", "en"] as const)("provider screen has one current provider, real counts and Back goes to layers (%s)", async (language) => {
  const t = setup(language);
  try {
    t.lists.c.push(model("another-existing-provider", "other"));
    await t.picker.onCallback(tap("m:c"));
    expect(t.last().text).toBe(language === "zh" ? "层：中控 — 选择提供商：" : "Layer: Controller — Select a provider:");
    expect(keyboard(t.last().reply_markup)[0]).toEqual([
      { text: `✓ google (${t.lists.c.filter((item) => item.provider === "google").length})`, callback_data: "m:c:r0" },
      { text: "another-existing-provider (1)", callback_data: "m:c:r1" },
    ]);
    expect(rows(t.last().reply_markup).filter((button) => button.text.startsWith("✓"))).toHaveLength(1);
    await t.picker.onCallback(tap("m:back"));
    expect(t.last().text).toBe(modelMainScreen(t.rig.choice, language, undefined, t.catalog).text);
    expect(t.rig.saved).toEqual([]);
  } finally { t.server.stop(); }
});

test.each(["zh", "en"] as const)("models have the provider header and Back goes one level up (%s)", async (language) => {
  const t = setup(language);
  try {
    await t.open("c");
    expect(String(t.last().text).split("\n")[0]).toBe(language === "zh" ? "层：中控 — 提供商：google — 选择模型：" : "Layer: Controller — Provider: google — Select a model:");
    expect(String(t.last().text).split("\n").slice(1)).toEqual(t.lists.c.map(modelInfoLine));
    expect(keyboard(t.last().reply_markup).slice(0, 2)).toEqual([
      [{ text: "✓ gemini-3.5-flash-lite", callback_data: "m:c:r0:0" }, { text: "gemini-3.5-flash", callback_data: "m:c:r0:1" }],
      [{ text: "gemini-new", callback_data: "m:c:r0:2" }],
    ]);
    await t.picker.onCallback(tap("m:c:back"));
    expect(String(t.last().text)).toContain(language === "zh" ? "选择提供商" : "Select a provider");
    expect(t.calls("answerCallbackQuery")).toHaveLength(3);
  } finally { t.server.stop(); }
});

test("a catalog-only controller model switches only after a model tap, then returns to main", async () => {
  const t = setup();
  try {
    await t.picker.show();
    await t.open("c");
    expect(t.rig.saved).toEqual([]);
    await t.picker.onCallback(tap("m:c:r0:2"));
    expect(t.rig.applied).toEqual(["gemini-new"]);
    expect(t.rig.events).toEqual(["apply"]);
    expect(t.rig.saved).toEqual([{ controller: { llm: { provider: "google", model: "gemini-new", thinking: "minimal" }, allowlist: ["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-new"] } }]);
    expect(t.last().text).toContain("Controller: gemini-new");
    expect(rows(t.last().reply_markup).filter((button) => button.text.startsWith("✓"))).toEqual([
      { text: `✓ Controller (${t.lists.c.length})`, callback_data: "m:c" },
    ]);
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Switched to gemini-new");
    expect(rows(screen(await t.picker.show()).replyMarkup).some((button) => button.text.startsWith("✓"))).toBe(false);
  } finally { t.server.stop(); }
});

test("task catalog pages eight models at a time and a tap persists the full route and allowlist", async () => {
  const t = setup();
  try {
    await t.open("t");
    expect(keyboard(t.last().reply_markup)).toHaveLength(6);
    expect(rows(t.last().reply_markup).filter((button) => /^m:t:r0:\d+$/.test(button.callback_data))).toHaveLength(PAGE_SIZE);
    await t.picker.onCallback(tap("m:t:r0:p2"));
    expect(keyboard(t.last().reply_markup)[0]).toEqual([
      { text: "model-8", callback_data: "m:t:r0:8" }, { text: "model-9", callback_data: "m:t:r0:9" },
    ]);
    expect(rows(t.last().reply_markup).map((button) => button.callback_data)).toContain("m:t:r0:p1");
    await t.picker.onCallback(tap("m:t:r0:9"));
    expect(t.rig.choice.task()).toBe("magpie/group/model-9");
    expect(t.rig.saved).toEqual([{ task: {
      defaultModel: "magpie/group/model-9",
      allowlist: ["magpie/group/deepseek-flash", "magpie/auto/gpt-6.1-sol", "magpie/group/model-9"],
    } }]);
    expect(t.rig.choice.taskChoices()).toContain("magpie/group/model-9");
    expect(t.rig.applied).toEqual([]);
  } finally { t.server.stop(); }
});

test.each(["zh", "en"] as const)("vision admits only the tapped model, calls the owner switch once and keeps other layers (%s)", async (language) => {
  const t = setup(language);
  const apply = spyOn(t.rig.choice, "pickCatalogModel");
  try {
    const next = "group/new-vision";
    t.lists.vision.push(model("magpie", next));
    await t.open("vision");
    expect(rows(t.last().reply_markup).filter((button) => button.text.startsWith("✓"))).toHaveLength(1);
    await t.picker.onCallback(tap("m:vision:r2"));
    await t.picker.onCallback(tap("m:vision:r2:1"));
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith("vision", "magpie", next);
    expect(t.rig.saved).toEqual([{ roles: { vision: {
      model: `magpie/${next}`, allowlist: [...FIXTURE_ROLES.vision.allowlist, `magpie/${next}`],
    } } }]);
    expect(t.rig.applied).toEqual([]);
    expect(t.last().text).toContain(language === "zh" ? "（下一张照片生效）" : " (applies to the next photo)");
  } finally { apply.mockRestore(); t.server.stop(); }
});

test("STT picks Google independently and moves the order line to Gemini first", async () => {
  const t = setup();
  t.rig.choice.switchStt("elevenlabs", "scribe_v3_live");
  const apply = spyOn(t.rig.choice, "switchStt");
  try {
    t.catalog.source = () => "builtin";
    const elevenFirst = "STT order (the next only when one fails): streaming (board, page) ElevenLabs (scribe_v3_live) → Gemini (gemini-3.8-flash); voice notes ElevenLabs (scribe_v3) → Gemini (gemini-3.8-flash)";
    await t.picker.onCallback(tap("m:s"));
    expect(t.last().text).toBe(`Layer: Speech to text (STT) — Select a provider:\n${elevenFirst}`);
    expect(keyboard(t.last().reply_markup)[0]).toEqual([
      { text: "✓ elevenlabs (1)", callback_data: "m:s:r0" }, { text: "google (1)", callback_data: "m:s:r1" },
    ]);
    await t.picker.onCallback(tap("m:s:r1"));
    expect(t.last().text).toBe(`Layer: Speech to text (STT) — Provider: google — Select a model:\n${elevenFirst}`);
    expect(keyboard(t.last().reply_markup)[0]).toEqual([{ text: "gemini-3.5-transcribe-live", callback_data: "m:s:r1:0" }]);
    await t.picker.onCallback(tap("m:s:r1:0"));
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith("google", "gemini-3.5-transcribe-live");
    expect(t.rig.saved.at(-1)).toEqual({ voice: { stt: PAIR.stt } });
    expect(t.last().text).toContain(`Speech to text (STT): gemini-3.5-transcribe-live\n${EN_STT}\nText to speech (TTS): s2.1-pro-free`);
    expect(rows(t.last().reply_markup).filter((button) => button.text.startsWith("✓"))).toEqual([
      { text: "✓ Speech to text (STT) (3)", callback_data: "m:s" },
    ]);
    await t.picker.onCallback(tap("m:s"));
    expect(keyboard(t.last().reply_markup)[0]?.[0]?.text).toBe("✓ google (1)");
    await t.picker.onCallback(tap("m:s:r0"));
    expect(keyboard(t.last().reply_markup)[0]?.[0]?.text).toBe("✓ gemini-3.5-transcribe-live");
  } finally { apply.mockRestore(); t.server.stop(); }
});

test("with no catalog, layer v offers each built-in TTS model once", async () => {
  const server = startFakeTelegram();
  try {
    const { choice } = modelRig("pi", { pairs: VOICE_PAIRS });
    const api = createTelegramApi({ token: "123:T", baseUrl: server.baseUrl });
    const picker = createModelPicker({ api, choice, language: () => "en" });
    const last = () => server.calls.filter((call) => call.method === "editMessageText").at(-1)!.body;
    await picker.onCallback(tap("m:v"));
    expect(keyboard(last().reply_markup).slice(0, 2).flat().map((button) => button.text)).toEqual([
      "✓ fish (1)", "elevenlabs (1)", "omnivoice (1)", "breeze-local (1)",
    ]);
    for (const [index, { tts }] of VOICE_PAIRS.entries()) {
      await picker.onCallback(tap(`m:v:r${index}`));
      expect(keyboard(last().reply_markup)[0]?.map((button) => button.text)).toEqual([index === 0 ? `✓ ${tts.model}` : tts.model]);
    }
  } finally { server.stop(); }
});

test("TTS pages models, saves only TTS and keeps a custom configured model first", async () => {
  const t = setup();
  try {
    await t.picker.onCallback(tap("m:v"));
    expect(t.last().text).toBe("Layer: Text to speech (TTS) — Select a provider:");
    expect(keyboard(t.last().reply_markup)).toEqual([
      [{ text: "✓ fish (2)", callback_data: "m:v:r0" }, { text: `elevenlabs (${PAGE_SIZE + 1})`, callback_data: "m:v:r1" }],
      [{ text: "omnivoice (1)", callback_data: "m:v:r2" }],
      [{ text: "◀ Back", callback_data: "m:back" }, { text: "✕ Cancel", callback_data: "m:x" }],
    ]);
    expect(modelMainScreen(t.rig.choice, "zh").text).toContain("语音识别（STT）：gemini-3.5-transcribe-live\n识别顺序（失败才换下一个）：流式（板子、网页）Gemini (gemini-3.5-transcribe-live) → ElevenLabs (scribe_v3)；语音消息 Gemini (gemini-3.8-flash) → ElevenLabs (scribe_v3)\n语音合成（TTS）：s2.1-pro-free");

    // Same model check on fish
    await t.picker.onCallback(tap("m:v:r0"));
    expect(t.last().text).toBe("Layer: Text to speech (TTS) — Provider: fish — Select a model:");
    expect(keyboard(t.last().reply_markup)).toEqual([
      [{ text: "✓ s2.1-pro-free", callback_data: "m:v:r0:0" }, { text: "s2.1-pro", callback_data: "m:v:r0:1" }],
      [{ text: "◀ Back", callback_data: "m:v:back" }, { text: "✕ Cancel", callback_data: "m:x" }],
    ]);
    await t.picker.onCallback(tap("m:v:r0:0"));
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Already on this model");
    expect(t.rig.choice.voice()).toEqual(PAIR);

    // Switch to ElevenLabs paginated model (page 2)
    await t.picker.onCallback(tap("m:v:r0:back".replace(":r0:", ":")));
    await t.picker.onCallback(tap("m:v:r1"));
    expect(t.last().text).toContain("eleven_v4_turbo · Eleven v4 Turbo");
    expect(rows(t.last().reply_markup).filter((button) => /^m:v:r1:\d+$/.test(button.callback_data))).toHaveLength(PAGE_SIZE);
    await t.picker.onCallback(tap("m:v:r1:p2"));
    expect(t.last().text).toContain(`eleven_model_${PAGE_SIZE} · Eleven Model ${PAGE_SIZE}`);
    await t.picker.onCallback(tap(`m:v:r1:${PAGE_SIZE}`));
    expect(t.rig.choice.voice().tts).toEqual({ provider: "elevenlabs", model: `eleven_model_${PAGE_SIZE}` });
    expect(t.rig.saved).toEqual([{ voice: { tts: t.rig.choice.voice().tts } }]);
    expect(t.rig.choice.voice().stt).toEqual(PAIR.stt);
    expect(t.last().text).toContain(`Text to speech (TTS): eleven_model_${PAGE_SIZE}`);
    expect(rows(t.last().reply_markup).filter((button) => button.text.startsWith("✓")).map((button) => button.callback_data)).toEqual(["m:v"]);
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe(`Switched to eleven_model_${PAGE_SIZE}`);

    // A configured TTS model absent from discovery still appears first and checked
    t.ttsList.splice(t.ttsList.findIndex((item) => item.id === `eleven_model_${PAGE_SIZE}`), 1);
    await t.picker.onCallback(tap("m:v"));
    expect(keyboard(t.last().reply_markup)[0]![0]).toEqual({ text: `✓ elevenlabs (${PAGE_SIZE + 1})`, callback_data: "m:v:r0" });
    await t.picker.onCallback(tap("m:v:r0"));
    expect(keyboard(t.last().reply_markup)[0]![0]).toEqual({ text: `✓ eleven_model_${PAGE_SIZE}`, callback_data: "m:v:r0:0" });

    // Source notice reflects ttsSource and stays silent when undefined.
    t.setTtsSource("cache");
    expect(screen(await t.picker.show()).text).toContain("list from cache");
    t.setTtsSource(undefined);
    expect(screen(await t.picker.show()).text).not.toContain("list from cache");
    expect(screen(await t.picker.show()).text).not.toContain("built-in list");
  } finally { t.server.stop(); }
});

test("same and pending controller picks keep the existing switch behavior", async () => {
  const t = setup();
  try {
    await t.open("c");
    const edits = t.calls("editMessageText").length;
    await t.picker.onCallback(tap("m:c:r0:0"));
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Already on this model");
    t.rig.flight.busy = true;
    await t.picker.onCallback(tap("m:c:r0:1"));
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Will apply after the current reply");
    expect(t.calls("editMessageText")).toHaveLength(edits);
    expect(t.rig.saved).toEqual([]);
    t.rig.flight.busy = false;
    await t.rig.choice.settle();
    expect(t.rig.applied).toEqual(["gemini-3.5-flash"]);
  } finally { t.server.stop(); }
});

test("stale indices, missing providers and models removed after drawing switch nothing", async () => {
  const t = setup();
  try {
    await t.open("c");
    t.lists.c.pop();
    const edits = t.calls("editMessageText").length;
    for (const data of ["m:c:r0:2", "m:c:r9", "m:c:r0:99", "m:c:r0:p9", "m:c:r0:p0", "m:z:1"]) await t.picker.onCallback(tap(data));
    expect(t.calls("editMessageText")).toHaveLength(edits);
    expect(t.calls("answerCallbackQuery").slice(-6).every((call) => call.body.text === "Expired")).toBe(true);
    expect(t.rig.saved).toEqual([]);
  } finally { t.server.stop(); }
});

test("refreshing a reordered catalog preserves the model identity behind a displayed index", async () => {
  const t = setup();
  try {
    await t.open("c");
    t.lists.c.reverse();
    await t.picker.show();
    await t.picker.onCallback(tap("m:c:r0:2"));
    expect(t.rig.applied).toEqual(["gemini-new"]);
    await t.picker.onCallback(tap("m:c:r0:1", 8));
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Expired");
  } finally { t.server.stop(); }
});

test("Cancel drops the keyboard and expires any remembered provider picks", async () => {
  const t = setup();
  try {
    await t.open("c");
    await t.picker.onCallback(tap("m:x"));
    expect(t.last().text).toBe("Closed.");
    expect(t.last().reply_markup).toEqual({ inline_keyboard: [] });
    await t.picker.onCallback(tap("m:c:r0:1"));
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Expired");
    expect(t.rig.saved).toEqual([]);
  } finally { t.server.stop(); }
});

test.each(["zh", "en"] as const)("cache and built-in fallback lines persist through provider and model screens (%s)", async (language) => {
  const t = setup(language);
  try {
    t.catalog.refresh = async () => false;
    for (const source of ["cache", "builtin"] as const) {
      t.catalog.source = () => source;
      const line = source === "cache" ? language === "zh" ? "列表来自缓存" : "list from cache" : language === "zh" ? "内置列表" : "built-in list";
      expect(screen(await t.picker.show()).text).toContain(line);
      await t.picker.onCallback(tap("m:c"));
      expect(t.last().text).toContain(line);
      await t.picker.onCallback(tap("m:c:r0"));
      expect(t.last().text).toContain(line);
    }
    expect(t.rig.saved).toEqual([]);
    expect(t.rig.applied).toEqual([]);
  } finally { t.server.stop(); }
});

test("every screen uses callback data within Telegram's byte limit, with one ack per tap", async () => {
  const t = setup();
  try {
    const markups: unknown[] = [screen(await t.picker.show()).replyMarkup];
    const steps = ["m:s", "m:s:r0", "m:v", "m:v:r1", "m:v:r1:p2", "m:c", "m:c:r0", "m:t", "m:t:r0", "m:t:r0:p2", "m:vision", "m:vision:r0"];
    for (const data of steps) {
      await t.picker.onCallback(tap(data));
      markups.push(t.last().reply_markup);
    }
    for (const button of markups.flatMap(rows)) expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(CALLBACK_LIMIT_BYTES);
    expect(t.calls("answerCallbackQuery")).toHaveLength(steps.length);
  } finally { t.server.stop(); }
});

test("the mouth picker uses indexed callbacks; only exact switch callbacks set a state", () => {
  expect(parseModelCallback("m:mouth")).toEqual({ kind: "layer", layer: "mouth" });
  expect(parseModelCallback("m:mouth:r1:p2")).toEqual({ kind: "provider", layer: "mouth", provider: 1, page: 2 });
  expect(parseModelCallback("m:mouth:r1:2")).toEqual({ kind: "pick", layer: "mouth", provider: 1, index: 2 });
  expect(parseModelCallback("m:mouth:back")).toEqual({ kind: "providers", layer: "mouth" });
  expect(parseModelCallback("m:sw:0")).toEqual({ kind: "mouth", enabled: false });
  expect(parseModelCallback("m:sw:1")).toEqual({ kind: "mouth", enabled: true });
  for (const data of ["m:zz", "m:sw", "m:sw:2", "m:sw:00", "m:sw:1:0", "m:sw:0\n"]) {
    expect(parseModelCallback(data)).toBeUndefined();
  }
});

test("the main screen reads the live small voice model and its switch (k-mouthswitch-1)", () => {
  const held = { mouth: LITE, mouthEnabled: true };
  const live = modelRig("pi", { minds: { read: () => held, known: () => true } });
  const on = modelMainScreen(live.choice, "en");
  expect(on.text).toContain("Text to speech (TTS): s2.1-pro-free\nSmall voice model: gemini-3.5-flash-lite (on: answers voice first)\nJudge: Off\nController:");
  expect(rows(on.replyMarkup)).toContainEqual({ text: "Turn small voice model off", callback_data: "m:sw:0" });
  expect(modelMainScreen(live.choice, "zh").text).toContain("语音小模型：gemini-3.5-flash-lite（开：语音先由它答）");

  held.mouth = FLASH;
  held.mouthEnabled = false;
  const off = modelMainScreen(live.choice, "en");
  expect(off.text).toContain("Small voice model: gemini-3.5-flash (off: the Controller answers voice)");
  expect(rows(off.replyMarkup)).toContainEqual({ text: "Turn small voice model on", callback_data: "m:sw:1" });
  expect(modelMainScreen(live.choice, "zh").text).toContain("语音小模型：gemini-3.5-flash（关：语音由中控答）");

  const noChoices = modelRig("pi", { minds: { read: () => held, known: () => false } });
  expect(noChoices.choice.mindChoices()).toEqual([]);
  expect(rows(modelMainScreen(noChoices.choice, "en").replyMarkup)).toContainEqual({ text: "Turn small voice model on", callback_data: "m:sw:1" });
});

test("a stale mouth button sets the requested state without saving it twice (k-mouthswitch-1)", async () => {
  const t = setup();
  try {
    for (let taps = 1; taps <= 2; taps += 1) {
      await t.picker.onCallback(tap("m:sw:0"));
      expect(t.rig.saved).toEqual([{ controller: { mouth: { enabled: false } } }]);
      expect(t.calls("editMessageText")).toHaveLength(taps);
      expect(t.last().text).toContain(" (off: the Controller answers voice)");
      expect(rows(t.last().reply_markup)).toContainEqual({ text: "Turn small voice model on", callback_data: "m:sw:1" });
      expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Small voice model off: the Controller answers voice");
    }
    await t.picker.onCallback(tap("m:sw:1"));
    expect(t.rig.saved.at(-1)).toEqual({ controller: { mouth: { enabled: true } } });
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Small voice model on");
  } finally { t.server.stop(); }
});

test("a retired voice mind button expires without any edit or save", async () => {
  const t = setup();
  try {
    await t.picker.onCallback(tap(`m:${"one"}`));
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Expired");
    expect(t.calls("editMessageText")).toHaveLength(0);
    expect(t.rig.saved).toEqual([]);
  } finally { t.server.stop(); }
});

test("a Mouth tap lists mindChoices, switches through switchMind and touches no other layer (k-mouthpick-1)", async () => {
  const t = setup();
  try {
    await t.picker.onCallback(tap("m:mouth"));
    expect(t.last().text).toBe("Layer: Small voice model — Select a provider:");
    expect(keyboard(t.last().reply_markup)[0]).toEqual([{ text: "✓ google (3)", callback_data: "m:mouth:r0" }]);
    await t.picker.onCallback(tap("m:mouth:r0"));
    expect(String(t.last().text).split("\n")[0]).toBe("Layer: Small voice model — Provider: google — Select a model:");
    // The model lines are the Controller layer's own lines for the same models.
    expect(String(t.last().text).split("\n").slice(1)).toEqual(t.lists.c.map(modelInfoLine));
    expect(keyboard(t.last().reply_markup)[0]).toEqual([
      { text: "✓ gemini-3.5-flash-lite", callback_data: "m:mouth:r0:0" },
      { text: "gemini-3.5-flash", callback_data: "m:mouth:r0:1" },
    ]);
    await t.picker.onCallback(tap("m:mouth:r0:1"));
    expect(t.rig.saved).toEqual([{ controller: { mouth: { provider: "google", model: "gemini-3.5-flash" } } }]);
    expect(t.rig.applied).toEqual([]);
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Switched to gemini-3.5-flash");
    expect(rows(t.last().reply_markup).some((button) => button.text.startsWith("✓"))).toBe(true);
  } finally { t.server.stop(); }
});

test("cancel expires the mouth layer's shown providers too (k-mouthpick-1)", async () => {
  const t = setup();
  try {
    await t.picker.onCallback(tap("m:mouth"));
    await t.picker.onCallback(tap("m:x"));
    expect(t.last().text).toBe("Closed.");
    await t.picker.onCallback(tap("m:mouth:r0:1"));
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Expired");
    expect(t.rig.saved).toEqual([]);
  } finally { t.server.stop(); }
});

test("a non-pi executor has no task provider button or task switch", async () => {
  const t = setup("en", "claude");
  try {
    const main = screen(await t.picker.show());
    expect(main.text).toContain("Task: claude");
    expect(rows(main.replyMarkup).map((button) => button.callback_data)).not.toContain("m:t");
    await t.picker.onCallback(tap("m:t"));
    expect(t.calls("answerCallbackQuery")[0]!.body.text).toBe("Expired");
    expect(t.calls("editMessageText")).toHaveLength(0);
  } finally { t.server.stop(); }
});

test("model lines show context, optional vision and exact or free prices", () => {
  const base = model("google", "gemini-known");
  expect(modelInfoLine(base)).toBe("gemini-known · 1M · 👁 · $1.5/$9");
  expect(modelInfoLine({ ...base, vision: false, contextTokens: 131100 })).toBe("gemini-known · 131.1K · $1.5/$9");
  expect(modelInfoLine(model("magpie", "group/free"))).toBe("group/free · 1M · 👁 · free");
});

test("model lines show price unknown when non-free price fields are missing or NaN", () => {
  const unknownPrice: ModelInfo = {
    provider: "google", id: "gemini-unknown", contextTokens: 1000, maxOutputTokens: 100,
    vision: false, thinking: false, priceSource: "provider",
  };
  expect(modelInfoLine(unknownPrice)).toBe("gemini-unknown · 1K · price unknown");
  expect(modelInfoLine({ ...unknownPrice, inputPerMTok: 1 })).toBe("gemini-unknown · 1K · price unknown");
  expect(modelInfoLine({ ...unknownPrice, inputPerMTok: NaN, outputPerMTok: 2 })).toBe("gemini-unknown · 1K · price unknown");
  expect(modelInfoLine({ ...unknownPrice, inputPerMTok: 1, outputPerMTok: NaN })).toBe("gemini-unknown · 1K · price unknown");
});


test("current model stays first and checked even when absent from discovery; page text matches only that page", async () => {
  const t = setup();
  try {
    t.lists.c.reverse();
    t.lists.c.pop();
    await t.open("c");
    expect(keyboard(t.last().reply_markup)[0]![0]).toEqual({ text: "✓ gemini-3.5-flash-lite", callback_data: "m:c:r0:0" });
    expect(String(t.last().text).split("\n")[1]).toContain("gemini-3.5-flash-lite · ? · price unknown");
    await t.picker.onCallback(tap("m:c:r0:0"));
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Already on this model");
    await t.open("t");
    expect(t.last().text).toContain("group/model-7 ·");
    expect(t.last().text).not.toContain("group/model-8 ·");
    await t.picker.onCallback(tap("m:t:r0:p2"));
    expect(t.last().text).toContain("group/model-8 ·");
    expect(t.last().text).not.toContain("group/model-7 ·");
  } finally { t.server.stop(); }
});

test("choosing the current controller cancels a pending switch even when the current id left discovery", async () => {
  const t = setup();
  try {
    await t.open("c");
    t.rig.flight.busy = true;
    await t.picker.onCallback(tap("m:c:r0:1"));
    t.lists.c.shift();
    await t.picker.onCallback(tap("m:c:r0:0"));
    expect(t.calls("answerCallbackQuery").at(-1)!.body.text).toBe("Already on this model");
    t.rig.flight.busy = false;
    await t.rig.choice.settle();
    expect(t.rig.applied).toEqual([]);
    expect(t.rig.saved).toEqual([]);
  } finally { t.server.stop(); }
});

test("magpie provider groups use route prefixes while selection preserves the complete route", async () => {
  const t = setup();
  try {
    t.lists.t.push(model("magpie", "codex/new"));
    await t.picker.onCallback(tap("m:t"));
    expect(keyboard(t.last().reply_markup)[0]).toEqual([
      { text: "✓ group (10)", callback_data: "m:t:r0" }, { text: "codex (1)", callback_data: "m:t:r1" },
    ]);
    await t.picker.onCallback(tap("m:t:r1"));
    await t.picker.onCallback(tap("m:t:r1:0"));
    expect(t.rig.choice.task()).toBe("magpie/codex/new");
    expect(t.rig.saved).toHaveLength(1);
  } finally { t.server.stop(); }
});

test("callback routing and /status still use their existing model paths", async () => {
  const seen: string[] = [];
  const route = routeCallback({ ap: async () => void seen.push("ap"), m: async () => void seen.push("m") }, async () => void seen.push("fallback"));
  for (const data of ["ap:1", "m:c:r0:1", "zz:1"]) await route(tap(data));
  expect(seen).toEqual(["ap", "m", "fallback"]);
  const text = statusText({ nowMs: 0, tasks: [], pending: 0, pageVisible: false, models: { voice: "v", controller: "c", task: "t" } }, "en");
  expect(text.split("\n")).toContain("Models: v · c · t");
});

test("p: magpie's minimax-cn/ routes and a minimax-cn block are two controller groups, each tapping its own provider (k-provall-1)", async () => {
  const t = setup();
  try {
    t.lists.c.push(model("magpie", "minimax-cn/MiniMax-M3"), model("minimax-cn", "MiniMax-M3"));
    await t.picker.onCallback(tap("m:c"));
    const groups = () => rows(t.last().reply_markup).filter((button) => /^m:c:r\d+$/.test(button.callback_data));
    expect(groups().map((button) => button.text)).toEqual(["✓ google (3)", "minimax-cn (1)", "minimax-cn (1)"]);
    await t.picker.onCallback(tap("m:c:r1"));
    await t.picker.onCallback(tap("m:c:r1:0"));
    expect(t.rig.choice.controller()).toMatchObject({ provider: "magpie", model: "minimax-cn/MiniMax-M3" });
    await t.picker.onCallback(tap("m:c"));
    // The current model's group comes first now: magpie's, then Google, then the block.
    expect(groups().map((button) => button.text)).toEqual(["✓ minimax-cn (1)", "google (3)", "minimax-cn (1)"]);
    await t.picker.onCallback(tap("m:c:r2"));
    await t.picker.onCallback(tap("m:c:r2:0"));
    expect(t.rig.choice.controller()).toMatchObject({ provider: "minimax-cn", model: "MiniMax-M3" });
  } finally { t.server.stop(); }
});

test("the brain's Google model that discovery no longer lists keeps its row and its tick while a local block offers the same id (k-provall-2)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "homeagent-tgmodel-"));
  const server = startFakeTelegram();
  try {
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({ providers: { local: {
      api: "openai-completions", baseUrl: "http://127.0.0.1:9108/v1", apiKey: "fixture-" + "local-key-2", models: [{ id: LITE.model }],
    } } }));
    // Google's discovery, faked: it lists another model, not the brain's.
    const discovery = Object.assign(async () => Response.json({ models: [{ name: `models/${FLASH.model}`, supportedGenerationMethods: ["generateContent"] }] }), { preconnect: fetch.preconnect });
    const catalog = createProviderModels({ googleKey: "t", cacheDir: dir, piFile: createPiFile({ path }), listPi: async () => "", fetch: discovery });
    await catalog.refresh();
    expect(catalog.list("c").map((item) => `${item.provider}/${item.id}`)).toEqual([`google/${FLASH.model}`, `local/${LITE.model}`]);
    expect(catalog.get("google", LITE.model)).toMatchObject({ provider: "google", id: LITE.model });
    const rig = modelRig("pi", { catalog });
    expect(rig.choice.controller()).toMatchObject({ provider: "google", model: LITE.model });
    const picker = createModelPicker({ api: createTelegramApi({ token: "123:T", baseUrl: server.baseUrl }), choice: rig.choice, catalog, language: () => "en" });
    const last = () => server.calls.filter((call) => call.method === "editMessageText").at(-1)!.body;
    await picker.onCallback(tap("m:c"));
    expect(rows(last().reply_markup).filter((button) => /^m:c:r\d+$/.test(button.callback_data)).map((button) => button.text))
      .toEqual(["✓ google (2)", "local (1)"]);
    await picker.onCallback(tap("m:c:r0"));
    expect(rows(last().reply_markup).filter((button) => button.text.startsWith("✓")).map((button) => button.callback_data)).toEqual(["m:c:r0:0"]);
    await picker.onCallback(tap("m:c"));
    await picker.onCallback(tap("m:c:r1"));
    expect(rows(last().reply_markup).some((button) => button.text.startsWith("✓"))).toBe(false);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opening /model refreshes local models and shows the served name, or the no-name text, while a cloud pick stays unchanged (k-localname-1)", async () => {
  const localPair = {
    stt: { provider: "cohere-local", model: "cohere-local" },
    tts: { provider: "breeze-local", model: "breeze-local" },
  };
  let cohere: string | null = "cohere-asr-nano-zh-en-fr-q8";
  let refreshes = 0;
  const localModels = {
    refresh: async () => { refreshes += 1; },
    name: (provider: string) => provider === "cohere-local" ? cohere : provider === "breeze-local" ? "breeze-tts-2-q3-q4-offloadte" : undefined,
  };
  const rig = modelRig("pi", { pairs: [localPair], localModels });
  const api: Pick<ReturnType<typeof createTelegramApi>, "call"> = {
    async call<T>() { return { ok: true, result: true as T }; },
  };
  const picker = createModelPicker({ api, choice: rig.choice, language: () => "en" });
  const shown = screen(await picker.show());
  expect(refreshes).toBe(1);
  expect(shown.text).toContain("Speech to text (STT): cohere-local · cohere-asr-nano-zh-en-fr-q8");
  expect(shown.text).toContain("Text to speech (TTS): breeze-local · breeze-tts-2-q3-q4-offloadte");
  expect(shown.text).toContain("CohereLocal → Gemini (gemini-3.8-flash)");
  cohere = null;
  const none = screen(await picker.show());
  expect(none.text).toContain("Speech to text (STT): cohere-local · the local service gave no model name");
  const zh = modelMainScreen(rig.choice, "zh");
  expect(zh.text).toContain("语音识别（STT）：cohere-local · 本地服务没有报出模型名");
  const cloud = modelMainScreen(modelRig("pi").choice, "en");
  expect(cloud.text).toContain("Speech to text (STT): gemini-3.5-transcribe-live");
  expect(cloud.text).toContain("Text to speech (TTS): s2.1-pro-free");
});

test("/model order line omits ElevenLabs steps when no key is set (k-localname-1)", () => {
  const noKey = modelRig("pi", { elevenLabsAvailable: false }).choice;
  const line = modelMainScreen(noKey, "en").text;
  expect(line).toContain("streaming (board, page) Gemini (gemini-3.5-transcribe-live); voice notes Gemini (gemini-3.8-flash)");
  expect(line).not.toContain("ElevenLabs (");
});
