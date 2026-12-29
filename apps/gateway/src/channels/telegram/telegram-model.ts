// /model: layer -> provider -> model, editing one message. STT shows its fallback order; TTS discovers models independently.
// The small voice model and its switch sit with STT and TTS (k-mouthswitch-1). Its picker uses
// `mindChoices()` (the controller's list filtered by the turn's registry), never the raw catalog.
// Callback payloads contain indices, never model ids or credentials.
// The fixed lines of the picker are the table in `telegram-lines.ts`, with every other fixed
// Telegram line (S11).
import type { ModelChoice } from "../../agent/model-choice";
import type { CatalogLayer, ModelInfo, ProviderModels, TtsModelInfo } from "../../config/provider-models";
import type { Lang } from "../../voice/host-lines";
import type { promptCalls } from "../../ops/prompt-record";
import { sttOrderModels } from "../../voice/speech";
import type { createTelegramApi } from "./telegram-api";
import { MODEL_LINES } from "./telegram-lines";
import type { TgCallback } from "./telegram-poll";
import type { CommandAnswer } from "./telegram-commands";
import { controlLine, controlRows, createModelExtras, judgeOffRow } from "./telegram-model-extra";

export const CALLBACK_LIMIT_BYTES = 64;
export const PAGE_SIZE = 8;
const LABEL_MAX = 38;
export type ModelLayer = "s" | "v" | "mouth" | "j" | CatalogLayer;
/** Main-screen order; also used to clear a cancelled picker's remembered providers. */
const MODEL_LAYERS: readonly ModelLayer[] = ["s", "v", "mouth", "j", "c", "t", "vision"];
export type ModelTap =
  | { kind: "mouth"; enabled: boolean }
  | { kind: "layer"; layer: ModelLayer }
  | { kind: "provider"; layer: ModelLayer; provider: number; page: number }
  | { kind: "pick"; layer: ModelLayer; provider?: number; index: number }
  | { kind: "providers"; layer: ModelLayer }
  | { kind: "back" }
  | { kind: "cancel" };

export function parseModelCallback(data: string): ModelTap | undefined {
  if (data === "m:back") return { kind: "back" };
  if (data === "m:x") return { kind: "cancel" };
  if (data === "m:sw:0" || data === "m:sw:1") return { kind: "mouth", enabled: data === "m:sw:1" };
  const parts = /^m:(mouth|s|v|j|c|t|vision)(?::(.*))?$/.exec(data);
  if (parts === null) return undefined;
  const layer = parts[1] as ModelLayer;
  const rest = parts[2];
  if (rest === undefined) return { kind: "layer", layer };
  if (rest === "back") return { kind: "providers", layer };
  const provider = /^r(\d+)(?::(p[1-9]\d*|\d+))?$/.exec(rest);
  if (provider === null) return undefined;
  const index = Number(provider[1]);
  if (provider[2] === undefined || provider[2].startsWith("p")) {
    return { kind: "provider", layer, provider: index, page: provider[2] === undefined ? 1 : Number(provider[2].slice(1)) };
  }
  return { kind: "pick", layer, provider: index, index: Number(provider[2]) };
}

export const taskLabel = (choice: ModelChoice, _language: Lang): string =>
  choice.taskKind() === "pi" ? choice.task() : choice.taskKind();

type Button = { text: string; callback_data: string };
type Screen = { text: string; replyMarkup: object };
type DisplayModel = Omit<ModelInfo, "contextTokens" | "maxOutputTokens"> & Partial<Pick<ModelInfo, "contextTokens" | "maxOutputTokens">>;
type ProviderView = { provider: string; sourceProvider: string; options: string[]; models: DisplayModel[]; ttsModels?: TtsModelInfo[] };
const shortName = (id: string): string => id.slice(id.lastIndexOf("/") + 1);
const twoColumns = (buttons: Button[]): Button[][] => {
  const rows: Button[][] = [];
  for (let index = 0; index < buttons.length; index += 2) rows.push(buttons.slice(index, index + 2));
  return rows;
};
const labels = (language: Lang): Record<ModelLayer, string> => {
  const lines = MODEL_LINES[language];
  return { s: lines.sttLabel, v: lines.ttsLabel, mouth: lines.mouthLabel, j: lines.judgeLabel, c: lines.controllerLabel, t: lines.taskLabel, vision: lines.visionLabel };
};
// The provider button a mind's current model sits under: magpie models group by their route prefix, as `providers()` groups them (k-mouthpick-1).
const mindProviderGroup = (ref: { provider: string; model: string }): string =>
  ref.provider === "magpie" && ref.model.includes("/") ? ref.model.split("/")[0]! : ref.provider;
const active = (choice: ModelChoice, layer: ModelLayer): string => layer === "s" ? choice.voice().stt.model : layer === "v" ? choice.voice().tts.model
  : layer === "c" ? choice.controller().model : layer === "mouth" ? choice.mind("mouth").model
  : layer === "j" ? choice.judge() : layer === "t" ? choice.task() : choice.roleModel("vision");
const isActive = (choice: ModelChoice, layer: ModelLayer, provider: ProviderView, model: string): boolean => {
  if (layer === "s" || layer === "v") {
    const held = choice.voice()[layer === "s" ? "stt" : "tts"];
    return provider.sourceProvider === held.provider && model === held.model;
  }
  if (layer === "c") return provider.sourceProvider === choice.controller().provider && model === choice.controller().model;
  if (layer === "mouth") {
    const held = choice.mind("mouth");
    return provider.sourceProvider === held.provider && model === held.model;
  }
  return `${provider.sourceProvider}/${model}` === active(choice, layer);
};
// Show the configured STT order on its own screens (d-sttpick-2).
const sttLine = (choice: ModelChoice, language: Lang): string => {
  const order = sttOrderModels(choice.voice().stt, choice.elevenLabsAvailable());
  return MODEL_LINES[language].sttChain(order.stt.join(" → "), order.transcribe.join(" → "));
};

function providers(choice: ModelChoice, layer: ModelLayer, catalog?: ProviderModels): ProviderView[] {
  if (layer === "s") {
    const current = choice.voice().stt;
    const listed = choice.sttChoices();
    const held = listed.find((item) => item.provider === current.provider && item.model === current.model);
    const ordered = held === undefined ? listed : [held, ...listed.filter((item) => item !== held)];
    return [...new Set(ordered.map((item) => item.provider))].map((provider) => ({
      provider, sourceProvider: provider, options: ordered.filter((item) => item.provider === provider).map((item) => item.model), models: [],
    }));
  }
  if (layer === "v") {
    const current = choice.voice().tts;
    const listed = catalog?.listTts?.();
    const raw: TtsModelInfo[] = listed !== undefined && listed.length > 0
      ? listed
      : [...new Map(choice.voiceChoices().map(({ tts }) => [`${tts.provider}/${tts.model}`, { provider: tts.provider, id: tts.model }])).values()];
    const held = raw.find((item) => item.provider === current.provider && item.id === current.model);
    // Keep the currently configured TTS model first and visible even if discovery no longer lists it.
    const ordered = [held ?? { provider: current.provider, id: current.model }, ...raw.filter((item) => item !== held)];
    return [...new Set(ordered.map((item) => item.provider))].map((provider) => {
      const items = ordered.filter((item) => item.provider === provider);
      return { provider, sourceProvider: provider, options: items.map((item) => item.id), models: [], ttsModels: items };
    });
  }
  if (layer === "j") {
    const held = choice.judge();
    const listed = choice.judgeChoices();
    // k-judgepick-1: keep a held bare id visible alongside magpie's provider-prefixed ids.
    const ids = held !== "off" && !listed.includes(held) ? [held, ...listed] : listed;
    const entries = ids.filter((id) => id !== "off" && id.includes("/")).map((id) => ({
      provider: id.slice(0, id.indexOf("/")), id: id.slice(id.indexOf("/") + 1),
      vision: false, thinking: false, priceSource: "provider" as const,
    }));
    return [...new Set(entries.map((item) => item.provider))].map((provider) => {
      const models = entries.filter((item) => item.provider === provider);
      return { provider, sourceProvider: provider, options: models.map((item) => item.id), models };
    });
  }
  if (layer === "t" && choice.taskKind() !== "pi") return [];
  // The catalog fills in each model's facts, but only the registry decides what the mouth can run.
  // With no catalog a model's price is unknown: the label comes from pi's catalog or a block, and
  // the holder holds no price of its own.
  const entries: DisplayModel[] = layer === "mouth"
    ? choice.mindChoices().map((item) => catalog?.get(item.provider, item.model) ?? { provider: item.provider, id: item.model, vision: false, thinking: false, priceSource: "provider" as const })
    : catalog?.list(layer) ?? (layer === "c"
    ? choice.controllerChoices().map((item) => ({ provider: item.provider, id: item.model, vision: false, thinking: false, priceSource: "provider" as const }))
    : (layer === "t" ? choice.taskChoices() : choice.roleChoices("vision")).map((id) => ({
      provider: id.slice(0, id.indexOf("/")), id: id.slice(id.indexOf("/") + 1), vision: false, thinking: false, inputPerMTok: 0, outputPerMTok: 0, priceSource: "free" as const,
    })));
  const mindRef = layer === "mouth" ? choice.mind("mouth") : undefined;
  const current = mindRef !== undefined ? `${mindRef.provider}/${mindRef.model}` : active(choice, layer);
  const source = layer === "c" ? choice.controller().provider : current.split("/")[0]!;
  const id = layer === "c" ? current : current.slice(source.length + 1);
  const held = entries.find((item) => item.provider === source && item.id === id);
  // Keep the current selection visible even if discovery no longer lists it (a model
  // neither pi's catalog nor a block prices shows "price unknown").
  const asController = layer === "c" || mindRef !== undefined;
  const ordered = [held ?? catalog?.get(source, id) ?? { id, provider: source, vision: false, thinking: false,
    ...(asController ? { priceSource: "provider" as const } : { inputPerMTok: 0, outputPerMTok: 0, priceSource: "free" as const }) },
    ...entries.filter((item) => item !== held)];
  const group = (item: DisplayModel) => item.provider === "magpie" ? item.id.split("/")[0]! : item.provider;
  // One button per (provider, group): magpie's `minimax-cn/…` models and a `minimax-cn` block's are two groups (k-provall-1).
  const groupKey = (item: DisplayModel) => `${item.provider}\0${group(item)}`;
  return [...new Set(ordered.map(groupKey))].map((key) => {
    const models = ordered.filter((item) => groupKey(item) === key);
    return { provider: group(models[0]!), sourceProvider: models[0]!.provider, options: models.map((item) => item.id), models };
  });
}

export const tokenLabel = (tokens?: number): string => tokens === undefined ? "?" : tokens >= 1e6 ? `${Number((tokens / 1e6).toFixed(1))}M` : tokens >= 1e3 ? `${Number((tokens / 1e3).toFixed(1))}K` : String(tokens);
export function modelInfoLine(model: DisplayModel): string {
  const price = model.priceSource === "free" ? "free"
    : Number.isFinite(model.inputPerMTok) && Number.isFinite(model.outputPerMTok)
      ? `$${model.inputPerMTok}/$${model.outputPerMTok}` : "price unknown";
  return [model.id, tokenLabel(model.contextTokens), ...(model.vision ? ["👁"] : []), price].join(" · ");
}

function sourceLine(catalog: ProviderModels | undefined, layer: ModelLayer, language: Lang): string {
  if (catalog === undefined || layer === "s" || layer === "j") return "";
  // The mouth's list is the controller's (k-mouthpick-1), so its source notice is the controller's too.
  const source = layer === "v" ? catalog.ttsSource?.() : catalog.source(layer === "mouth" ? "c" : layer);
  return source === "cache" ? MODEL_LINES[language].listFromCache : source === "builtin" ? MODEL_LINES[language].builtInList : "";
}

export type StageFacts = {
  self?: { provider: string; model: string };
  reviewer: readonly string[];
  search: string;
  since: number;
  calls: ReturnType<typeof promptCalls>["calls"];
  time(epochMs: number): string;
  label(conv: string): string;
};

export function stageOf(kind: string, label: (conv: string) => string, language: Lang): string {
  const lines = MODEL_LINES[language];
  if (kind.startsWith("mouth-")) return lines.mouthLabel;
  if (kind === "controller-self") return lines.selfLabel;
  if (kind === "brief") return lines.taskLabel;
  if (kind === "vision") return lines.visionLabel;
  if (!kind.startsWith("controller-")) return kind;
  const rest = kind.slice("controller-".length);
  const split = rest.indexOf("-");
  const key = split < 0 ? rest : rest.slice(0, split);
  const name = key.startsWith("thread:") ? label(key)
    : ["page", "device", "telegram", "chat"].includes(key) ? lines.controllerLabel : undefined;
  if (name === undefined) return kind;
  return split < 0 ? name : `${name} · ${rest.slice(split + 1)}`;
}

// Group after translating kinds: page and Telegram can call the same controller model (k-modelview-1).
function stageLines(facts: StageFacts, language: Lang): string[] {
  const lines = MODEL_LINES[language];
  const stages = new Map<string, Map<string, number>>();
  for (const call of [...facts.calls].sort((a, b) => b.lastAt - a.lastAt)) {
    const stage = stageOf(call.kind, facts.label, language);
    const models = stages.get(stage) ?? new Map<string, number>();
    if (!models.has(call.model)) models.set(call.model, call.lastAt);
    stages.set(stage, models);
  }
  return [
    "", lines.notSwitchedHere,
    `${lines.selfLabel}${lines.separator}${facts.self === undefined ? lines.followsController : `${facts.self.provider}/${facts.self.model}`}`,
    `${lines.reviewerLabel}${lines.separator}${facts.reviewer.join(" → ")}`,
    `${lines.searchLabel}${lines.separator}${facts.search}`,
    "", lines.calledSince(facts.time(facts.since)),
    ...(stages.size === 0 ? [lines.noneYet] : [...stages].map(([stage, models]) =>
      `${stage}${lines.separator}${[...models].map(([model, lastAt]) => `${model} ${facts.time(lastAt)}`).join(" · ")}`)),
  ];
}

/** `controls`: the self, web search and thinking controls of k-models-control-1 (the live channel turns them on). */
export function modelMainScreen(choice: ModelChoice, language: Lang, justChanged?: ModelLayer, catalog?: ProviderModels, stages?: () => StageFacts, controls = false): Screen {
  const lines = MODEL_LINES[language];
  const names = labels(language);
  const mouthEnabled = choice.mouthEnabled();
  const tail = (layer: ModelLayer): string => layer === "t" ? lines.taskTail : layer === "vision" ? lines.visionTail
    : layer === "mouth" ? (mouthEnabled ? lines.mouthOnTail : lines.mouthOffTail) : "";
  // A local voice pick shows the name the service gave (k-localname-1); a cloud pick stays its model id.
  const shown = (layer: ModelLayer): string => {
    if (layer !== "s" && layer !== "v") return active(choice, layer);
    const held = choice.voice()[layer === "s" ? "stt" : "tts"];
    const loaded = choice.localModel(held.provider);
    return loaded === undefined ? active(choice, layer) : `${held.provider} · ${loaded ?? lines.localNoName}`;
  };
  const body = MODEL_LAYERS.flatMap((layer) => [
    `${names[layer]}${lines.separator}${layer === "t" ? taskLabel(choice, language) : layer === "j" && choice.judge() === "off" ? lines.off : shown(layer)}${tail(layer)}`,
    ...(layer === "s" ? [sttLine(choice, language)] : []),
  ]).concat(controls ? [controlLine(choice, language)] : []).join("\n");
  const buttons = MODEL_LAYERS.flatMap((layer) => {
    const count = providers(choice, layer, catalog).reduce((sum, provider) => sum + provider.options.length, 0);
    const picks = count === 0 ? [] : [{ text: `${layer === justChanged ? "✓ " : ""}${names[layer]} (${count})`, callback_data: `m:${layer}` }];
    if (layer !== "mouth") return picks;
    return [...picks, { text: mouthEnabled ? lines.mouthTurnOff : lines.mouthTurnOn, callback_data: mouthEnabled ? "m:sw:0" : "m:sw:1" }];
  });
  const notices = [...new Set(MODEL_LAYERS.map((layer) => sourceLine(catalog, layer, language)).filter(Boolean))];
  return { text: [lines.header, body, ...(stages === undefined ? [] : stageLines(stages(), language)), ...notices, "", lines.selectLayer].join("\n"), replyMarkup: {
    inline_keyboard: [...twoColumns(buttons), ...(controls ? controlRows(language) : []), [{ text: lines.cancel, callback_data: "m:x" }]],
  } };
}

export function modelProviderScreen(choice: ModelChoice, language: Lang, layer: ModelLayer, catalog?: ProviderModels): Screen {
  const lines = MODEL_LINES[language];
  const currentProvider = layer === "s" ? choice.voice().stt.provider : layer === "v" ? choice.voice().tts.provider : layer === "c" ? choice.controller().provider
    : layer === "mouth" ? mindProviderGroup(choice.mind("mouth")) : layer === "j" ? choice.judge().split("/")[0]
    : active(choice, layer).split("/")[1];
  const buttons = providers(choice, layer, catalog).map((provider, index) => ({
    // The controller's group is ticked by its (provider, model) pair: a magpie route's group is named by its prefix (k-provall-1).
    text: `${(layer === "c" ? provider.sourceProvider === currentProvider && provider.options.includes(choice.controller().model) : provider.provider === currentProvider) ? "✓ " : ""}${provider.provider} (${provider.options.length})`,
    callback_data: `m:${layer}:r${index}`,
  }));
  return { text: [lines.providerScreen(labels(language)[layer]), ...(layer === "s" ? [sttLine(choice, language)] : []), sourceLine(catalog, layer, language)].filter(Boolean).join("\n"), replyMarkup: { inline_keyboard: [
    ...twoColumns(buttons), ...(layer === "j" ? [judgeOffRow(choice, language)] : []),
    [{ text: lines.back, callback_data: "m:back" }, { text: lines.cancel, callback_data: "m:x" }],
  ] } };
}

export function modelLayerScreen(
  choice: ModelChoice, language: Lang, layer: ModelLayer, page = 1, provider?: ProviderView, providerIndex = 0, catalog?: ProviderModels,
): Screen | undefined {
  const lines = MODEL_LINES[language];
  const options = provider?.options ?? [];
  const pages = Math.ceil(options.length / PAGE_SIZE);
  if (page < 1 || page > pages) return undefined;
  const prefix = `m:${layer}:r${providerIndex}`;
  const start = (page - 1) * PAGE_SIZE;
  const grid = twoColumns(options.slice(start, start + PAGE_SIZE).map((model, offset) => ({
    text: `${isActive(choice, layer, provider!, model) ? "✓ " : ""}${shortName(model).slice(0, LABEL_MAX)}`,
    callback_data: `${prefix}:${start + offset}`,
  })));
  const pager = pages > 1 ? [[
    ...(page > 1 ? [{ text: lines.prev, callback_data: `${prefix}:p${page - 1}` }] : []),
    { text: `${page}/${pages}${page < pages ? ` | ${lines.next}` : ""}`, callback_data: `${prefix}:p${page < pages ? page + 1 : page}` },
  ]] : [];
  const ttsLines = layer === "v"
    ? (provider!.ttsModels?.slice(start, start + PAGE_SIZE) ?? [])
      .filter((item) => item.name !== undefined && item.name !== item.id)
      .map((item) => `${item.id} · ${item.name}`)
    : [];
  const body = layer === "s" ? [sttLine(choice, language)] : layer === "v" ? ttsLines : provider!.models.slice(start, start + PAGE_SIZE).map(modelInfoLine);
  return { text: [lines.modelsScreen(labels(language)[layer], provider!.provider), ...body, sourceLine(catalog, layer, language)].filter(Boolean).join("\n"), replyMarkup: {
    inline_keyboard: [...grid, ...pager, [
      { text: lines.back, callback_data: `m:${layer}:back` },
      { text: lines.cancel, callback_data: "m:x" },
    ]],
  } };
}

export type ModelPickerDeps = {
  api: Pick<ReturnType<typeof createTelegramApi>, "call">;
  choice: ModelChoice;
  catalog?: ProviderModels;
  stages?: () => StageFacts;
  /** Show the self, web search and thinking controls (k-models-control-1). */
  controls?: boolean;
  language(): Lang;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export function createModelPicker(deps: ModelPickerDeps): {
  show(): Promise<CommandAnswer>;
  onCallback(cb: TgCallback): Promise<void>;
} {
  const { api, choice, catalog } = deps;
  let justChanged: ModelLayer | undefined;
  // Indices resolve against the catalog shown in this message, even after another /model refresh.
  const shown = new Map<string, ProviderView[]>();
  const key = (cb: TgCallback, layer: ModelLayer) => `${cb.chatId}:${cb.messageId}:${layer}`;
  const lines = () => MODEL_LINES[deps.language()];
  const main = () => modelMainScreen(choice, deps.language(), justChanged, catalog, deps.stages, deps.controls === true);
  const extras = createModelExtras({ api, choice, language: deps.language, main });
  const answer = (cb: TgCallback, text?: string) => api.call("answerCallbackQuery", {
    callback_query_id: cb.id, ...(text === undefined ? {} : { text }),
  });
  const edit = (cb: TgCallback, screen: Screen) => api.call("editMessageText", {
    chat_id: cb.chatId, message_id: cb.messageId, text: screen.text, reply_markup: screen.replyMarkup,
  });

  async function onCallback(cb: TgCallback): Promise<void> {
    if (extras.handles(cb.data)) return extras.onCallback(cb);
    const tap = parseModelCallback(cb.data);
    if (tap === undefined) { await answer(cb, lines().expired); return; }
    if (tap.kind === "cancel") {
      const edited = await edit(cb, { text: lines().closed, replyMarkup: { inline_keyboard: [] } });
      for (const layer of MODEL_LAYERS) shown.delete(key(cb, layer));
      await answer(cb, edited.ok ? undefined : lines().editFailed);
      return;
    }
    if (tap.kind === "back") { await edit(cb, main()); await answer(cb); return; }
    if (tap.kind === "mouth") {
      choice.switchMouth(tap.enabled);
      await edit(cb, main());
      await answer(cb, tap.enabled ? lines().mouthIsOn : lines().mouthIsOff);
      return;
    }
    if (tap.kind === "providers" || tap.kind === "layer") {
      const layer = tap.layer;
      const list = providers(choice, layer, catalog);
      if (list.length === 0) { await answer(cb, lines().expired); return; }
      shown.set(key(cb, layer), list);
      await edit(cb, modelProviderScreen(choice, deps.language(), layer, catalog));
      await answer(cb);
      return;
    }
    if (tap.kind === "provider") {
      const provider = shown.get(key(cb, tap.layer))?.[tap.provider];
      if (provider === undefined) { await answer(cb, lines().expired); return; }
      const screen = modelLayerScreen(choice, deps.language(), tap.layer, tap.page, provider, tap.provider, catalog);
      if (screen === undefined) { await answer(cb, lines().expired); return; }
      await edit(cb, screen);
      await answer(cb);
      return;
    }
    const provider = shown.get(key(cb, tap.layer))?.[tap.provider ?? 0];
    const model = provider?.options[tap.index];
    if (model === undefined) { await answer(cb, lines().expired); return; }
    // Reject a model removed since this message was drawn; never reinterpret its old index.
    if (!providers(choice, tap.layer, catalog).some((item) => item.provider === provider!.provider && item.sourceProvider === provider!.sourceProvider && item.options.includes(model))) {
      await answer(cb, lines().expired); return;
    }
    if (isActive(choice, tap.layer, provider!, model)) {
      if (tap.layer === "c") await choice.switchController(provider!.sourceProvider, model);
      await answer(cb, lines().same); return;
    }
    const id = `${provider!.sourceProvider}/${model}`;
    // A mouth model pick has no idle wait: the model is read per turn (k-mouthpick-1).
    const result = tap.layer === "s" ? choice.switchStt(provider!.sourceProvider, model)
      : tap.layer === "v" ? choice.switchTts(provider!.sourceProvider, model)
      : tap.layer === "mouth" ? choice.switchMind("mouth", provider!.sourceProvider, model)
      : tap.layer === "j" ? choice.switchJudge(id)
      : catalog !== undefined ? await choice.pickCatalogModel(tap.layer, provider!.sourceProvider, model)
      : tap.layer === "c" ? await choice.switchController(provider!.sourceProvider, model)
      : tap.layer === "t" ? choice.switchTask(id) : choice.setRoleModel("vision", id);
    if (result === "unknown" || result === "fixed") { await answer(cb, lines().expired); return; }
    if (result === "pending") { await answer(cb, lines().pending); return; }
    if (result === "same") { await answer(cb, lines().same); return; }
    justChanged = tap.layer;
    const edited = await edit(cb, main());
    await answer(cb, edited.ok ? lines().switched(shortName(model)) : lines().editFailed);
  }

  return {
    async show() {
      justChanged = undefined;
      await Promise.all([catalog?.refresh(), choice.refreshJudgeChoices(), choice.refreshLocalModels()]);
      return main();
    },
    onCallback,
  };
}
