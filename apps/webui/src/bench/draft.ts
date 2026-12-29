// The New run form's settings (k-bench-2): one draft in the browser, written on Run, "Run again" and "Measure".
// Writing it sends nothing; only Run sends.
//
// Callers: `BenchHome.tsx`, the batch page's "Run again", and `App.tsx` for Settings' "Measure".
import { isObject, isString } from "../api-validate";
import type { BenchRequest, ModelChoice } from "./api";

export const DRAFT_KEY = "homeagent.webui.bench.draft";

export type Draft = {
  prompt: string;
  system: string;
  models: ModelChoice[];
  /** As typed: empty means the model's own limit. */
  maxTokens: string;
  repeats: string;
};

export const EMPTY_DRAFT: Draft = { prompt: "", system: "", models: [], maxTokens: "", repeats: "1" };

type Store = Pick<Storage, "getItem" | "setItem"> | undefined;

const isChoice = (value: unknown): value is ModelChoice =>
  isObject(value) && isString(value.provider) && isString(value.model) && isString(value.thinking);

const isDraft = (value: unknown): value is Draft =>
  isObject(value) &&
  isString(value.prompt) &&
  isString(value.system) &&
  isString(value.maxTokens) &&
  isString(value.repeats) &&
  Array.isArray(value.models) &&
  value.models.every(isChoice);

export function readDraft(storage: Store): Draft {
  try {
    const value: unknown = JSON.parse(storage?.getItem(DRAFT_KEY) ?? "null");
    return isDraft(value) ? value : EMPTY_DRAFT;
  } catch {
    return EMPTY_DRAFT;
  }
}

export function writeDraft(storage: Store, draft: Draft): void {
  try {
    storage?.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // A full or refused storage keeps the settings for this page only.
  }
}

/** The option id of `self.options`: the model's own id may hold a slash, so the first one ends the provider. */
export function choiceOf(id: string): { provider: string; model: string } {
  const cut = id.indexOf("/");
  return { provider: id.slice(0, cut), model: id.slice(cut + 1) };
}

export const idOf = (choice: { provider: string; model: string }) => `${choice.provider}/${choice.model}`;

/** The models after one is ticked or cleared: a model keeping its place keeps its level, a new one has thinking off. */
export function toggleModel(models: readonly ModelChoice[], id: string, checked: boolean): ModelChoice[] {
  if (!checked) return models.filter((each) => idOf(each) !== id);
  if (models.some((each) => idOf(each) === id)) return [...models];
  return [...models, { ...choiceOf(id), thinking: "off" }];
}

export const draftOf = (request: BenchRequest): Draft => ({
  prompt: request.prompt,
  system: request.system ?? "",
  models: request.models,
  maxTokens: request.maxTokens === undefined ? "" : String(request.maxTokens),
  repeats: String(request.repeats),
});

/** "Measure": this model alone, every other setting kept. */
export function measureDraft(draft: Draft, id: string): Draft {
  const kept = draft.models.filter((each) => idOf(each) === id);
  return { ...draft, models: toggleModel(kept, id, true) };
}

/** Settings' "Measure": the draft now names this model alone. */
export function measureModel(storage: Store, id: string): void {
  writeDraft(storage, measureDraft(readDraft(storage), id));
}

const whole = (text: string): number | undefined =>
  /^\s*[0-9]+\s*$/.test(text) && Number(text) > 0 ? Number(text) : undefined;

export type Checked =
  | { ready: true; request: BenchRequest; requests: number }
  | { ready: false; missing: "bench.missing" | "bench.missingPrompt" | "bench.badNumber" };

/** What Run would send, or what is missing. */
export function checkDraft(draft: Draft): Checked {
  if (draft.models.length === 0) return { ready: false, missing: "bench.missing" };
  if (draft.prompt.trim() === "") return { ready: false, missing: "bench.missingPrompt" };
  const repeats = whole(draft.repeats);
  const maxTokens = draft.maxTokens.trim() === "" ? null : whole(draft.maxTokens);
  if (repeats === undefined || maxTokens === undefined) return { ready: false, missing: "bench.badNumber" };
  return {
    ready: true,
    requests: repeats * draft.models.length,
    request: {
      prompt: draft.prompt,
      ...(draft.system.trim() === "" ? {} : { system: draft.system }),
      models: draft.models,
      ...(maxTokens === null ? {} : { maxTokens }),
      repeats,
    },
  };
}
