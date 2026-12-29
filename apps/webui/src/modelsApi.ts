// The model routes (k-models-control-1): `GET /api/models` reads every model layer, its thinking level, the mouth's
// switch, the web search setting and the read-only reviewer chain; `PUT /api/models` switches one layer
// (`apps/gateway/src/channels/page/models.ts`). Each answer is checked once here and passed inward typed; a failed
// write rejects with the server's reason, and a refused token rejects with `SessionExpired`.
//
// Callers: `ModelsPage.tsx`. A test passes its own `fetch` and token.
import type { ChatApiDeps } from "./api";
import { isNumber, isObject, isString, isStrings } from "./api-validate";

export type PickLayer = { provider: string; model: string; thinking: string; options: string[] };
export type ModelsSnapshot = {
  controller: PickLayer;
  self: { model: string | null; thinking: string; options: string[] };
  mouth: PickLayer & { enabled: boolean };
  judge: { model: string; options: string[] };
  task: { kind: string; model: string; editable: boolean; options: string[] };
  vision: { model: string; options: string[] };
  stt: { provider: string; model: string; loaded?: string | null; options: string[] };
  tts: { provider: string; model: string; loaded?: string | null; options: string[] };
  webSearch: {
    engine: string;
    model: string;
    defaultModel: string;
    engines: string[];
    configuredEngines: string[];
    modelOptions: string[];
  };
  reviewer: { models: string[]; maxPerTask: number };
  thinkingLevels: string[];
};
export type SwitchResult = "switched" | "same" | "pending";
export type ModelsAction =
  | { target: "controller" | "mouth" | "task" | "vision" | "stt" | "tts" | "judge"; model: string }
  | { target: "self"; model: string | null }
  | { target: "mouth_enabled"; enabled: boolean }
  | { target: "thinking"; layer: "controller" | "self" | "mouth"; level: string }
  | { target: "web_search"; engine?: string; model?: string };

/** The page token was refused: the gateway restarted or the session ended. */
export class SessionExpired extends Error {}

const isBool = (value: unknown): value is boolean => typeof value === "boolean";
const hasOptions = (value: unknown): value is Record<string, unknown> & { options: string[] } =>
  isObject(value) && isStrings(value.options);
const isRef = (value: unknown): boolean => isObject(value) && isString(value.provider) && isString(value.model);
const hasLoaded = (value: unknown): boolean =>
  isObject(value) && (!("loaded" in value) || value.loaded === null || isString(value.loaded));

export const isModelsSnapshot = (value: unknown): value is ModelsSnapshot => {
  if (!isObject(value)) return false;
  const { controller, self, mouth, judge, task, vision, stt, tts, webSearch, reviewer, thinkingLevels } = value;
  return (
    hasOptions(controller) &&
    isRef(controller) &&
    isString(controller.thinking) &&
    hasOptions(self) &&
    (self.model === null || isString(self.model)) &&
    isString(self.thinking) &&
    hasOptions(mouth) &&
    isRef(mouth) &&
    isString(mouth.thinking) &&
    isBool(mouth.enabled) &&
    hasOptions(judge) &&
    isString(judge.model) &&
    hasOptions(task) &&
    isString(task.kind) &&
    isString(task.model) &&
    isBool(task.editable) &&
    hasOptions(vision) &&
    isString(vision.model) &&
    hasOptions(stt) &&
    isRef(stt) &&
    hasLoaded(stt) &&
    hasOptions(tts) &&
    isRef(tts) &&
    hasLoaded(tts) &&
    isObject(webSearch) &&
    isString(webSearch.engine) &&
    isString(webSearch.model) &&
    isString(webSearch.defaultModel) &&
    isStrings(webSearch.engines) &&
    isStrings(webSearch.configuredEngines) &&
    isStrings(webSearch.modelOptions) &&
    isObject(reviewer) &&
    isStrings(reviewer.models) &&
    isNumber(reviewer.maxPerTask) &&
    isStrings(thinkingLevels)
  );
};

export const isPutAnswer = (value: unknown): value is { result: SwitchResult; models: ModelsSnapshot } =>
  isObject(value) &&
  (value.result === "switched" || value.result === "same" || value.result === "pending") &&
  isModelsSnapshot(value.models);

const url = (deps: ChatApiDeps) => `/api/models?${new URLSearchParams({ token: deps.token() }).toString()}`;

/** The server's reason: its JSON `error`, else its text, else the status. */
export async function failure(response: Response): Promise<Error> {
  if (response.status === 403) return new SessionExpired("session expired");
  const text = (await response.text()).trim();
  let reason = text;
  try {
    const body: unknown = JSON.parse(text);
    if (isObject(body) && isString(body.error)) reason = body.error;
  } catch {
    // A plain-text answer is its own reason.
  }
  return new Error(reason === "" ? `${response.status} ${response.statusText}`.trim() : reason);
}

export async function fetchModels(deps: ChatApiDeps): Promise<ModelsSnapshot> {
  const response = await deps.fetch(url(deps));
  if (!response.ok) throw await failure(response);
  const body: unknown = await response.json();
  if (!isModelsSnapshot(body)) throw new Error("unexpected answer from /api/models");
  return body;
}

export async function putModels(
  deps: ChatApiDeps,
  action: ModelsAction,
): Promise<{ result: SwitchResult; models: ModelsSnapshot }> {
  const response = await deps.fetch(url(deps), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(action),
  });
  if (!response.ok) throw await failure(response);
  const body: unknown = await response.json();
  if (!isPutAnswer(body)) throw new Error("unexpected answer from /api/models");
  return body;
}
