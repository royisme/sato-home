// The /model screens of k-models-control-1, beside `telegram-model.ts` so that file stays small: `self`'s model
// (with "Follow main"), the web search engine and grounding model, the thinking level of the controller, self and
// the mouth, and the judge's Off. Every switch goes through the model holder, which checks the list and saves.
// Callback payloads hold indices and fixed words, never a model id or a key. The reviewer chain stays read-only.
// Caller: `telegram-model.ts` (the picker and its main screen).
import type { ModelChoice, ThinkingTarget } from "../../agent/model-choice";
import { THINKING_LEVELS, WEB_SEARCH_ENGINES } from "../../config/schema";
import type { Lang } from "../../voice/host-lines";
import { MODEL_CONTROL_LINES } from "./telegram-card-lines";
import { MODEL_LINES } from "./telegram-lines";
import type { TgCallback } from "./telegram-poll";

type Button = { text: string; callback_data: string };
type Screen = { text: string; replyMarkup: object };
type Group = { provider: string; refs: { provider: string; model: string }[] };
const PAGE = 8;
const TARGETS: readonly ThinkingTarget[] = ["controller", "self", "mouth"];
const tick = (on: boolean, text: string): string => `${on ? "✓ " : ""}${text}`;
const short = (id: string): string => id.slice(id.lastIndexOf("/") + 1).slice(0, 38);
const rows = (buttons: Button[], size: number): Button[][] =>
  Array.from({ length: Math.ceil(buttons.length / size) }, (_, index) => buttons.slice(index * size, index * size + size));
const footer = (lang: Lang, back: string): Button[] => [
  { text: MODEL_LINES[lang].back, callback_data: back }, { text: MODEL_LINES[lang].cancel, callback_data: "m:x" },
];
const targetLabel = (target: ThinkingTarget, lang: Lang): string => {
  const lines = MODEL_LINES[lang];
  return target === "controller" ? lines.controllerLabel : target === "self" ? lines.selfLabel : lines.mouthLabel;
};
const levelName = (level: string, lang: Lang): string =>
  (MODEL_CONTROL_LINES[lang].levels as Record<string, string>)[level] ?? level;

/** The main screen's thinking line (the stage block above it already shows self and web search). */
export function controlLine(choice: ModelChoice, lang: Lang): string {
  const levels = TARGETS.map((target) => `${targetLabel(target, lang)} ${levelName(choice.thinking(target), lang)}`);
  return `${MODEL_CONTROL_LINES[lang].thinking}${MODEL_LINES[lang].separator}${levels.join(" · ")}`;
}

/** The main screen's extra rows: self, web search and thinking. */
export function controlRows(lang: Lang): Button[][] {
  const lines = MODEL_LINES[lang];
  return [
    [{ text: lines.selfLabel, callback_data: "m:self" }, { text: lines.searchLabel, callback_data: "m:search" }],
    [{ text: MODEL_CONTROL_LINES[lang].thinking, callback_data: "m:think" }],
  ];
}

/** The judge provider screen's Off row (k-jevoff-1). */
export const judgeOffRow = (choice: ModelChoice, lang: Lang): Button[] =>
  [{ text: tick(choice.judge() === "off", MODEL_LINES[lang].off), callback_data: "m:j:off" }];

/** `self`'s choices grouped like the mouth's: magpie routes by their prefix. */
function groups(choice: ModelChoice): Group[] {
  const out = new Map<string, Group>();
  for (const ref of choice.mindChoices()) {
    const name = ref.provider === "magpie" && ref.model.includes("/") ? ref.model.split("/")[0]! : ref.provider;
    const key = `${ref.provider}\0${name}`;
    const group = out.get(key) ?? { provider: name, refs: [] };
    group.refs.push({ provider: ref.provider, model: ref.model });
    out.set(key, group);
  }
  return [...out.values()];
}

const searchModels = (choice: ModelChoice): string[] =>
  [...new Set(choice.controllerChoices().filter((item) => item.provider === "google").map((item) => item.model))];

export type ModelExtrasDeps = {
  api: { call(method: string, body: Record<string, unknown>): Promise<{ ok: boolean }> };
  choice: ModelChoice;
  language(): Lang;
  /** The picker's main screen, redrawn after a switch. */
  main(): Screen;
};

export function createModelExtras(deps: ModelExtrasDeps): { handles(data: string): boolean; onCallback(cb: TgCallback): Promise<void> } {
  const { api, choice } = deps;
  // Indices resolve against what this message showed.
  const shown = new Map<string, { groups: Group[]; search: string[] }>();
  const key = (cb: TgCallback) => `${cb.chatId}:${cb.messageId}`;
  const answer = (cb: TgCallback, text?: string) => api.call("answerCallbackQuery", { callback_query_id: cb.id, ...(text === undefined ? {} : { text }) });
  const edit = (cb: TgCallback, screen: Screen) => api.call("editMessageText", { chat_id: cb.chatId, message_id: cb.messageId, text: screen.text, reply_markup: screen.replyMarkup });

  function selfScreen(cb: TgCallback, lang: Lang): Screen {
    const list = groups(choice);
    shown.set(key(cb), { ...(shown.get(key(cb)) ?? { search: [] }), groups: list });
    const held = choice.strong();
    const lines = MODEL_LINES[lang];
    const extra = MODEL_CONTROL_LINES[lang];
    const current = held === undefined ? lines.followsController : `${held.provider}/${held.model}`;
    const buttons = list.map((group, index) => ({
      text: tick(held !== undefined && group.refs.some((ref) => ref.provider === held.provider && ref.model === held.model), `${group.provider} (${group.refs.length})`),
      callback_data: `m:self:r${index}`,
    }));
    return { text: extra.selfScreen(current), replyMarkup: { inline_keyboard: [
      [{ text: tick(held === undefined, extra.followMain), callback_data: "m:self:f" }],
      ...rows(buttons, 2),
      [{ text: `${extra.thinking} (${levelName(choice.thinking("self"), lang)})`, callback_data: "m:think:self" }],
      footer(lang, "m:back"),
    ] } };
  }

  function selfModels(cb: TgCallback, lang: Lang, index: number, page: number): Screen | undefined {
    const group = shown.get(key(cb))?.groups[index];
    if (group === undefined) return undefined;
    const pages = Math.ceil(group.refs.length / PAGE);
    if (page < 1 || page > pages) return undefined;
    const held = choice.strong();
    const start = (page - 1) * PAGE;
    const grid = group.refs.slice(start, start + PAGE).map((ref, offset) => ({
      text: tick(held?.provider === ref.provider && held.model === ref.model, short(ref.model)), callback_data: `m:self:r${index}:${start + offset}`,
    }));
    const pager = pages > 1 ? [[{ text: `${page}/${pages}`, callback_data: `m:self:r${index}:p${page < pages ? page + 1 : 1}` }]] : [];
    return { text: MODEL_CONTROL_LINES[lang].selfModels(group.provider), replyMarkup: { inline_keyboard: [...rows(grid, 2), ...pager, footer(lang, "m:self")] } };
  }

  function searchScreen(cb: TgCallback, lang: Lang): Screen {
    const models = ["", ...searchModels(choice)];
    shown.set(key(cb), { ...(shown.get(key(cb)) ?? { groups: [] }), search: models });
    const held = choice.webSearch();
    const extra = MODEL_CONTROL_LINES[lang];
    const fallback = models[1] ?? "";
    const engines = WEB_SEARCH_ENGINES.map((engine, index) => ({ text: tick(held.engine === engine, engine), callback_data: `m:search:e${index}` }));
    const picks = models.map((model, index) => ({
      text: tick(held.model === model, model === "" ? extra.defaultModel(short(fallback)) : short(model)), callback_data: `m:search:m${index}`,
    }));
    return { text: [extra.searchScreen(held.engine, held.model === "" ? extra.defaultModel(fallback) : held.model), `${extra.engine}:`].join("\n"), replyMarkup: { inline_keyboard: [
      ...rows(engines, 3),
      [{ text: `— ${extra.grounding} —`, callback_data: "m:search" }],
      ...rows(picks, 2),
      footer(lang, "m:back"),
    ] } };
  }

  function thinkingScreen(lang: Lang, target?: ThinkingTarget): Screen {
    const extra = MODEL_CONTROL_LINES[lang];
    if (target === undefined) {
      return { text: extra.thinkingTargets, replyMarkup: { inline_keyboard: [
        ...TARGETS.map((item) => [{ text: `${targetLabel(item, lang)} (${levelName(choice.thinking(item), lang)})`, callback_data: `m:think:${item}` }]),
        footer(lang, "m:back"),
      ] } };
    }
    const held = choice.thinking(target);
    return { text: extra.thinkingScreen(targetLabel(target, lang)), replyMarkup: { inline_keyboard: [
      THINKING_LEVELS.map((level) => ({ text: tick(held === level, levelName(level, lang)), callback_data: `m:think:${target}:${level}` })),
      footer(lang, "m:think"),
    ] } };
  }

  /** The answer of a switch: the toast, and whether the screen changed. */
  const told = (result: string, lang: Lang, name: string): string =>
    result === "same" ? MODEL_LINES[lang].same : result === "pending" ? MODEL_LINES[lang].pending
      : result === "switched" ? MODEL_LINES[lang].switched(name) : MODEL_LINES[lang].expired;

  async function onCallback(cb: TgCallback): Promise<void> {
    const lang = deps.language();
    const data = cb.data;
    if (data === "m:j:off") {
      const result = choice.switchJudge("off");
      if (result === "switched") await edit(cb, deps.main());
      await answer(cb, told(result, lang, MODEL_LINES[lang].off));
      return;
    }
    if (data === "m:self") { await edit(cb, selfScreen(cb, lang)); await answer(cb); return; }
    if (data === "m:self:f") {
      const result = choice.switchStrong(null);
      await edit(cb, selfScreen(cb, lang));
      await answer(cb, result === "switched" ? MODEL_CONTROL_LINES[lang].followingMain : told(result, lang, ""));
      return;
    }
    const self = /^m:self:r(\d+)(?::(p\d+|\d+))?$/.exec(data);
    if (self !== null) {
      const index = Number(self[1]);
      if (self[2] === undefined || self[2].startsWith("p")) {
        const screen = selfModels(cb, lang, index, self[2] === undefined ? 1 : Number(self[2].slice(1)));
        if (screen === undefined) { await answer(cb, MODEL_LINES[lang].expired); return; }
        await edit(cb, screen);
        await answer(cb);
        return;
      }
      const ref = shown.get(key(cb))?.groups[index]?.refs[Number(self[2])];
      if (ref === undefined) { await answer(cb, MODEL_LINES[lang].expired); return; }
      const result = choice.switchStrong(ref);
      if (result === "switched") await edit(cb, deps.main());
      await answer(cb, told(result, lang, short(ref.model)));
      return;
    }
    if (data === "m:search") { await edit(cb, searchScreen(cb, lang)); await answer(cb); return; }
    const search = /^m:search:(e|m)(\d+)$/.exec(data);
    if (search !== null) {
      const index = Number(search[2]);
      const engine = search[1] === "e" ? WEB_SEARCH_ENGINES[index] : undefined;
      const model = search[1] === "m" ? shown.get(key(cb))?.search[index] : undefined;
      if (engine === undefined && model === undefined) { await answer(cb, MODEL_LINES[lang].expired); return; }
      const result = choice.switchWebSearch(engine !== undefined ? { engine } : { model: model! });
      await edit(cb, searchScreen(cb, lang));
      await answer(cb, told(result, lang, engine ?? (model === "" ? MODEL_CONTROL_LINES[lang].defaultModel(searchModels(choice)[0] ?? "") : model!)));
      return;
    }
    const think = /^m:think(?::(controller|self|mouth)(?::([a-z]+))?)?$/.exec(data);
    if (think !== null) {
      const target = think[1] as ThinkingTarget | undefined;
      if (target !== undefined && think[2] !== undefined) {
        const result = choice.switchThinking(target, think[2]);
        if (result === "unknown") { await answer(cb, MODEL_LINES[lang].expired); return; }
        await edit(cb, thinkingScreen(lang, target));
        await answer(cb, told(result, lang, levelName(think[2], lang)));
        return;
      }
      await edit(cb, thinkingScreen(lang, target));
      await answer(cb);
      return;
    }
    await answer(cb, MODEL_LINES[lang].expired);
  }

  return { handles: (data) => data === "m:j:off" || /^m:(self|search|think)(:|$)/.test(data), onCallback };
}
