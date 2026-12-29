// The owner's model routes (k-models-control-1): `GET /api/models` reads every model layer, its thinking level,
// the mouth's switch and the web search setting; `PUT /api/models` switches one of them through the model
// holder, which checks the layer's list and saves to `config.json`. The reviewer chain is shown read-only: it is
// owner-only security (`reviewer.models`, telegram: false) and changes only with `homeagent config` on the Mac.
// No key value is ever read or returned; a web search engine shows only whether its key exists.
// Callers: `gateway.ts` (behind the page's token and Origin checks), `wiring/channels.ts` (the door).

import type { ModelChoice, SwitchResult, ThinkingTarget } from "../../agent/model-choice";
import type { ProviderModels } from "../../config/provider-models";
import { THINKING_LEVELS, WEB_SEARCH_ENGINES } from "../../config/schema";

export type ModelsDoor = {
  choice: ModelChoice;
  catalog?: ProviderModels;
  /** `reviewer.models` and `reviewer.maxPerTask`, read live; never writable here. */
  reviewer(): { models: readonly string[]; maxPerTask: number };
  /** Whether a key is set (env.json or the shell); the value never leaves the host. */
  hasKey(key: string): boolean;
  /** The grounding model used when `webSearch.model` is empty. */
  defaultSearchModel: string;
};

/** The key each engine needs; `auto` needs none of its own. */
const ENGINE_KEYS: Record<string, string> = { tavily: "TAVILY_API_KEY", brave: "BRAVE_API_KEY", exa: "EXA_API_KEY", gemini: "GEMINI_API_KEY" };
const BODY_LIMIT = 16 * 1024;
/** How long a read waits for the catalog and judge lists before it answers with what it has. */
const REFRESH_WAIT_MS = 1500;
const NO_STORE = { "cache-control": "no-store" };

const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: NO_STORE });
const refuse = (error: string, status = 400): Response => json({ error }, status);
const idOf = (ref: { provider: string; model: string }): string => `${ref.provider}/${ref.model}`;
const unique = (ids: string[]): string[] => [...new Set(ids)];

export const isModelsPath = (pathname: string): boolean => pathname === "/api/models";

/** Every layer as the page shows it. */
export function modelsSnapshot(door: ModelsDoor) {
  const { choice, catalog } = door;
  const minds = choice.mindChoices().map(idOf);
  const controller = choice.controller();
  const strong = choice.strong();
  const mouth = choice.mind("mouth");
  const voice = choice.voice();
  const listed = (layer: "t" | "vision"): string[] => catalog?.list(layer).map((item) => idOf({ provider: item.provider, model: item.id })) ?? [];
  const search = choice.webSearch();
  const google = choice.controllerChoices().filter((item) => item.provider === "google").map((item) => item.model);
  const reviewer = door.reviewer();
  const loaded = (provider: string) => {
    const name = choice.localModel(provider);
    return name === undefined ? {} : { loaded: name };
  };
  return {
    controller: { provider: controller.provider, model: controller.model, thinking: choice.thinking("controller"), options: unique([idOf(controller), ...choice.controllerChoices().map(idOf)]) },
    self: { model: strong === undefined ? null : idOf(strong), thinking: choice.thinking("self"), options: minds },
    mouth: { enabled: choice.mouthEnabled(), provider: mouth.provider, model: mouth.model, thinking: choice.thinking("mouth"), options: minds },
    judge: { model: choice.judge(), options: unique(["off", choice.judge(), ...choice.judgeChoices()]) },
    task: { kind: choice.taskKind(), model: choice.task(), editable: choice.taskKind() === "pi", options: choice.taskKind() === "pi" ? unique([...choice.taskChoices(), ...listed("t")]) : [] },
    vision: { model: choice.roleModel("vision"), options: unique([choice.roleModel("vision"), ...choice.roleChoices("vision"), ...listed("vision")]) },
    stt: { provider: voice.stt.provider, model: voice.stt.model, ...loaded(voice.stt.provider), options: unique([idOf(voice.stt), ...choice.sttChoices().map(idOf)]) },
    tts: { provider: voice.tts.provider, model: voice.tts.model, ...loaded(voice.tts.provider), options: unique([idOf(voice.tts), ...choice.voiceChoices().map((pair) => idOf(pair.tts))]) },
    webSearch: {
      engine: search.engine, model: search.model, defaultModel: door.defaultSearchModel, engines: [...WEB_SEARCH_ENGINES],
      configuredEngines: WEB_SEARCH_ENGINES.filter((engine) => ENGINE_KEYS[engine] !== undefined && door.hasKey(ENGINE_KEYS[engine]!)),
      modelOptions: unique([door.defaultSearchModel, ...google]),
    },
    reviewer: { models: [...reviewer.models], maxPerTask: reviewer.maxPerTask },
    thinkingLevels: [...THINKING_LEVELS],
  };
}

export type ModelsSnapshot = ReturnType<typeof modelsSnapshot>;

/** `provider/model` split at its first slash: a magpie route keeps its own slashes in the model. */
function split(id: unknown): { provider: string; model: string } | undefined {
  if (typeof id !== "string") return undefined;
  const at = id.indexOf("/");
  return at <= 0 || at === id.length - 1 ? undefined : { provider: id.slice(0, at), model: id.slice(at + 1) };
}

type Body = Record<string, unknown>;

/** One switch; a string is a refusal the page shows. */
async function apply(door: ModelsDoor, body: Body): Promise<SwitchResult | "fixed" | string> {
  const { choice, catalog } = door;
  const ref = split(body.model);
  const inCatalog = (layer: "t" | "vision") => ref !== undefined && catalog?.list(layer).some((item) => item.provider === ref.provider && item.id === ref.model) === true;
  switch (body.target) {
    case "controller": return ref === undefined ? "model must be provider/model" : choice.switchController(ref.provider, ref.model);
    case "self":
      if (body.model === null) return choice.switchStrong(null);
      return ref === undefined ? "model must be provider/model or null" : choice.switchStrong(ref);
    case "mouth": return ref === undefined ? "model must be provider/model" : choice.switchMind("mouth", ref.provider, ref.model);
    case "mouth_enabled": return typeof body.enabled === "boolean" ? choice.switchMouth(body.enabled) : "enabled must be true or false";
    case "thinking":
      if (body.layer !== "controller" && body.layer !== "self" && body.layer !== "mouth") return "layer must be controller, self or mouth";
      return typeof body.level === "string" ? choice.switchThinking(body.layer as ThinkingTarget, body.level) : "level must be a thinking level";
    case "judge": return typeof body.model === "string" ? choice.switchJudge(body.model) : "model must be a judge model or off";
    case "task":
      if (ref === undefined) return "model must be provider/model";
      return inCatalog("t") ? choice.pickCatalogModel("t", ref.provider, ref.model) : choice.switchTask(idOf(ref));
    case "vision":
      if (ref === undefined) return "model must be provider/model";
      return inCatalog("vision") ? choice.pickCatalogModel("vision", ref.provider, ref.model) : choice.setRoleModel("vision", idOf(ref));
    case "stt": return ref === undefined ? "model must be provider/model" : choice.switchStt(ref.provider, ref.model);
    case "tts": return ref === undefined ? "model must be provider/model" : choice.switchTts(ref.provider, ref.model);
    case "web_search": {
      const patch: { engine?: string; model?: string } = {};
      if (body.engine !== undefined) { if (typeof body.engine !== "string") return "engine must be a string"; patch.engine = body.engine; }
      if (body.model !== undefined) { if (typeof body.model !== "string") return "model must be a string"; patch.model = body.model.trim(); }
      return choice.switchWebSearch(patch);
    }
    case "reviewer": return "the reviewer chain is owner-only security: change it with homeagent config on the Mac";
    default: return "unknown target";
  }
}

async function readBody(request: Request): Promise<Body | string> {
  if (Number(request.headers.get("content-length") ?? "0") > BODY_LIMIT) return "body too large";
  const text = await request.text();
  if (text.length > BODY_LIMIT) return "body too large";
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Body : "body must be a JSON object";
  } catch {
    return "body must be JSON";
  }
}

export async function handleModelsRequest(request: Request, _url: URL, door: ModelsDoor | undefined): Promise<Response> {
  if (door === undefined) return refuse("models are not available", 404);
  if (request.method === "GET") {
    const refresh = Promise.all([door.catalog?.refresh(), door.choice.refreshJudgeChoices(), door.choice.refreshLocalModels()]).catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([refresh, new Promise((resolve) => { timer = setTimeout(resolve, REFRESH_WAIT_MS); })]);
    clearTimeout(timer);
    return json(modelsSnapshot(door));
  }
  if (request.method !== "PUT") return new Response("method not allowed", { status: 405, headers: { allow: "GET, PUT", ...NO_STORE } });
  const body = await readBody(request);
  if (typeof body === "string") return refuse(body, body === "body too large" ? 413 : 400);
  const result = await apply(door, body);
  if (result === "unknown") return refuse(`not a listed choice for ${String(body.target)}`);
  if (result === "fixed") return refuse("this executor kind takes no task model");
  if (result !== "switched" && result !== "same" && result !== "pending") return refuse(result);
  return json({ result, models: modelsSnapshot(door) });
}
