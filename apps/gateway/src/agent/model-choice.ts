// The model layers of docs/architecture.md 6.1 in one holder (s-tg-12): STT and TTS are separate
// (d-sttpick-2), alongside the controller LLM, default task model, vision role and small voice model.
// Speech and mouth reads reflect live config so a switch reaches the next `/model` and
// the next turn or recording without a restart.
//
// Only a model in the layer's allowlist is accepted, and the host decides: neither the picker's
// callback data nor a model's tool call is trusted. A switch is saved to `config.json` (so a
// restart keeps it) and applied: the controller on the next request (Pi's own model switch), the
// task model on the next task, STT on the next turn or recording and TTS on the next reply.
//
// Callers: `channels/telegram/telegram-model.ts` (the picker), `agent/model-tools.ts` (`set_task_model`,
// `set_voice_provider`), `agent/tools.ts` (`start_task`'s `model`), `real-tasks.ts` and
// `agent/run-task.ts` (the model of a task that starts), `run.ts` (the wiring).

import type { ExecutorKind } from "../executor";
import type { ControllerChoice } from "../config/model-lists";
import { THINKING_LEVELS, WEB_SEARCH_ENGINES, type RoleConfig, type RoleName, type WebSearchEngine } from "../config/schema";
import { LOCAL_PROVIDERS, STT_MODELS, type VoicePair } from "../config/model-lists";
import type { CatalogLayer, ProviderModels } from "../config/provider-models";

/** `pending`: a request is in flight, so the switch lands at its end. */
export type SwitchResult = "switched" | "same" | "unknown" | "pending";

export type ModelChoiceDeps = {
  controller: {
    choices: ControllerChoice[];
    active: ControllerChoice;
    allowlist?: string[];
  };
  /** Only `pi` tasks take a model (`--model`); the Claude kind takes none. */
  task: {
    kind: ExecutorKind;
    allowlist: string[];
    current: string;
  };
  voice: { pairs: VoicePair[]; active: VoicePair; read?: () => VoicePair };
  /** Whether ElevenLabs STT is available, from `hasElevenLabsKey` (k-localname-1). */
  elevenLabsAvailable: boolean;
  /** The controller's helper roles (s-role-1): one `{ model, allowlist }` per configured role. */
  roles: Record<RoleName, RoleConfig>;
  /**
   * `read` returns the mouth model and its switch after refreshing config (k-mouthswitch-1),
   * so a CLI `config set` shows on the next `/model` and the next turn. `known` is the turn's
   * registry check: a model the registry lacks is never offered, since it would fall back to the brain.
   */
  minds: {
    read(): { mouth: LlmRef; mouthEnabled: boolean };
    known(ref: { provider: string; model: string }): boolean;
  };
  /** The live `controller.strong` (k-models-control-1): undefined means `self` follows the controller. */
  strong?: { read(): LlmRef | undefined };
  /** The live `webSearch` engine and grounding model (k-models-control-1). */
  webSearch?: { read(): WebSearchSetting };
  /** Magpie's decision models and the live judge selection (k-judgepick-1). */
  judge?: { read(): string; models: { refresh(): Promise<void>; list(): string[] } };
  /** The loaded model of each local voice service (k-localname-1), asked when a screen opens. */
  localModels?: { refresh(): Promise<void>; name(provider: string): string | null | undefined };
  /** Provider discovery is read-only; only the owner's picker can admit a task or role model. */
  catalog?: ProviderModels;
  /** `saveConfig(patch)`: validated, atomic, persisted. */
  save(patch: Record<string, unknown>): void;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

/** What a controller switch needs from the conversation, which is built after the holder (d-nolater-1). */
export type ControllerTarget = {
  /** Pi's own model switch: the next request uses it. */
  apply(choice: ControllerChoice): Promise<void>;
  /** True while an owner turn is in flight. */
  busy(): boolean;
};

/** The task side `createRealTasks` reads: the model of a task that starts. */
export type TaskModels = {
  /** The model a task starts with; undefined when the executor takes none (not `pi`). */
  modelFor(taskId: string): string | undefined;
  /** The model one `start_task` call asked for; it overrides the default for that task only. */
  remember(taskId: string, model: string): void;
};

/** The id a voice pair has in the status line and the tool: `<stt model>+<tts model>`. */
export const voicePairId = (pair: VoicePair): string => `${pair.stt.model}+${pair.tts.model}`;

/** The independently selectable small voice model (k-mouthpick-1). */
export type MindName = "mouth";
/** One model reference with its thinking level: what a mind or the brain runs on. */
export type LlmRef = { provider: string; model: string; thinking: string };
/** The layers whose thinking level the owner may switch (k-models-control-1). */
export type ThinkingTarget = "controller" | "self" | "mouth";
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type WebSearchSetting = { engine: WebSearchEngine; model: string };
/** A grounding model id goes into a URL path, so only a plain id is accepted. */
const SEARCH_MODEL_ID = /^[A-Za-z0-9._-]{1,80}$/;

export type ModelChoice = TaskModels & {
  voice(): VoicePair;
  voiceChoices(): VoicePair[];
  switchVoice(id: string): SwitchResult;
  sttChoices(): { provider: string; model: string }[];
  /** Whether the STT order line includes the ElevenLabs steps (k-localname-1). */
  elevenLabsAvailable(): boolean;
  switchStt(provider: string, model: string): SwitchResult;
  /** Switch the TTS provider and model to one listed in the TTS catalog or voice pairs. */
  switchTts(provider: string, model: string): SwitchResult;
  controller(): ControllerChoice;
  controllerChoices(): ControllerChoice[];
  /** A pick is a (provider, model) pair: two providers can list one id (k-provall-1). */
  switchController(provider: string, model: string): Promise<SwitchResult>;
  /** The mouth's live model, or the brain's choice if unknown, with one stage line per distinct unknown value (k-mouthpick-1). */
  mind(name: MindName): LlmRef;
  /** Whether the small voice model is enabled, read live. */
  mouthEnabled(): boolean;
  /** Switch only whether the mouth runs, without waiting for an idle turn (k-mouthswitch-1). */
  switchMouth(enabled: boolean): SwitchResult;
  /** The controller's list filtered by the registry check (`known`). */
  mindChoices(): ControllerChoice[];
  /** Save only the mouth's provider and model — the merge keeps its thinking and enabled state. */
  switchMind(name: MindName, provider: string, model: string): SwitchResult;
  judge(): string;
  judgeChoices(): string[];
  refreshJudgeChoices(): Promise<void>;
  /** Refresh both local services' loaded model names (k-localname-1). */
  refreshLocalModels(): Promise<void>;
  /** The loaded model of a local service: null when it gave none, undefined when not local. */
  localModel(provider: string): string | null | undefined;
  /** `"off"` is always a valid target: no judge call (k-jevoff-1). */
  switchJudge(model: string): SwitchResult;
  /** The live model of the agent's own turns; undefined when `self` follows the controller. */
  strong(): LlmRef | undefined;
  /** `null` clears `controller.strong`, so `self` follows the controller again. */
  switchStrong(ref: { provider: string; model: string } | null): SwitchResult;
  thinking(target: ThinkingTarget): ThinkingLevel | string;
  switchThinking(target: ThinkingTarget, level: string): SwitchResult;
  webSearch(): WebSearchSetting;
  switchWebSearch(patch: { engine?: string; model?: string }): SwitchResult;
  pickCatalogModel(layer: CatalogLayer, provider: string, model: string): Promise<SwitchResult | "fixed">;
  /** The turn ended: a switch that waited for it lands now. Called by the conversation at idle. */
  settle(): Promise<void>;
  taskKind(): ExecutorKind;
  /** The default model of the next task. */
  task(): string;
  /** The allowlist, or empty when the executor kind takes no model. */
  taskChoices(): string[];
  switchTask(model: string): SwitchResult | "fixed";
  /** The role's active model (s-role-1); the allowlist ids; the switch, audited like the task model. */
  roleModel(role: RoleName): string;
  roleChoices(role: RoleName): string[];
  setRoleModel(role: RoleName, model: string): SwitchResult;
  /** Names the conversation the holder switches through; a switch before this throws. Called once at start. */
  attachController(target: ControllerTarget): void;
};

export function createModelChoice(deps: ModelChoiceDeps): ModelChoice {
  let controller = deps.controller.active;
  let task = deps.task.current;
  let voice = deps.voice.active;
  const roles: Record<RoleName, RoleConfig> = { ...deps.roles };
  // A task's own model lives in this process only: the row stores none (no migration), so a task
  // resumed after a restart runs on the default of the process that resumes it.
  const perTask = new Map<string, string>();
  const isPi = deps.task.kind === "pi";
  const taskChoices = (): string[] => (isPi ? deps.task.allowlist : []);
  let pending: ControllerChoice | undefined;
  let target: ControllerTarget | undefined;
  const attached = (): ControllerTarget => {
    if (target === undefined) throw new Error("model choice: no controller is attached");
    return target;
  };
  const controllerChoices = (): ControllerChoice[] => deps.catalog === undefined ? deps.controller.choices :
    deps.catalog.list("c").map((item) => ({ provider: item.provider, model: item.id, thinking: controller.thinking }));

  const staged = (layer: string, from: string, to: string) =>
    deps.onStage?.("model_switched", { layer, from, to });

  // k-mouthpick-1: one stage line per distinct unknown mouth model, so a turn loop names it once.
  const toldMouthModels = new Set<string>();
  const mind = (name: MindName): LlmRef => {
    const ref = deps.minds.read()[name];
    if (deps.minds.known(ref)) return ref;
    const id = `${ref.provider}/${ref.model}`;
    if (!toldMouthModels.has(id)) {
      toldMouthModels.add(id);
      deps.onStage?.("mouth_model_unknown", { provider: ref.provider, model: ref.model });
    }
    return controller;
  };
  const mindChoices = (): ControllerChoice[] => controllerChoices().filter((choice) => deps.minds.known(choice));

  /** Applies a saved switch once the running turn ends. */
  const land = async (next: ControllerChoice): Promise<void> => {
    const attachedTarget = attached();
    await attachedTarget.apply(next);
    const allowlist = [...new Set([...(deps.controller.allowlist ?? deps.controller.choices.map((choice) => choice.model)), next.model])];
    deps.save({ controller: { llm: { provider: next.provider, model: next.model, thinking: next.thinking }, ...(deps.catalog === undefined ? {} : { allowlist }) } });
    deps.controller.allowlist = allowlist;
    staged("controller", controller.model, next.model);
    controller = next;
  };

  // A thinking switch of the controller while a turn runs is applied to the conversation at its end.
  let reapply = false;
  const applyNow = (next: ControllerChoice): void => {
    if (target === undefined) return;
    void target.apply(next).catch((error: unknown) =>
      deps.onStage?.("model_apply_failed", { message: error instanceof Error ? error.message : String(error) }));
  };
  const strong = (): LlmRef | undefined => deps.strong?.read();

  const currentVoice = (): VoicePair => deps.voice.read?.() ?? voice;
  const voiceChoices = (): VoicePair[] => {
    const ttsList = deps.catalog?.listTts?.();
    const models = ttsList === undefined || ttsList.length === 0
      ? deps.voice.pairs.map((pair) => pair.tts)
      : ttsList.map((item) => ({ provider: item.provider, model: item.id }));
    const ttsChoices = [...new Map(models.map((tts) => [`${tts.provider}/${tts.model}`, tts])).values()];
    return STT_MODELS.flatMap((stt) => ttsChoices.map((tts) => ({ stt, tts })));
  };

  return {
    voice: currentVoice,
    voiceChoices,
    elevenLabsAvailable: () => deps.elevenLabsAvailable,
    switchVoice(id) {
      const next = voiceChoices().find((pair) => voicePairId(pair) === id);
      if (next === undefined) return "unknown";
      const prev = currentVoice();
      if (voicePairId(next) === voicePairId(prev)) return "same";
      deps.save({ voice: { stt: next.stt, tts: next.tts } });
      staged("voice", voicePairId(prev), id);
      voice = next;
      return "switched";
    },
    sttChoices: () => [...STT_MODELS],
    switchStt(provider, model) {
      if (!STT_MODELS.some((stt) => stt.provider === provider && stt.model === model)) return "unknown";
      const prev = currentVoice();
      if (prev.stt.provider === provider && prev.stt.model === model) return "same";
      const stt = { provider, model };
      deps.save({ voice: { stt } });
      staged("stt", `${prev.stt.provider}/${prev.stt.model}`, `${provider}/${model}`);
      voice = { ...prev, stt };
      return "switched";
    },
    switchTts(provider, model) {
      const match = voiceChoices().find((pair) => pair.tts.provider === provider && pair.tts.model === model);
      if (match === undefined) return "unknown";
      const prev = currentVoice();
      if (prev.tts.provider === provider && prev.tts.model === model) return "same";
      const tts = { provider, model };
      deps.save({ voice: { tts } });
      staged("tts", `${prev.tts.provider}/${prev.tts.model}`, `${provider}/${model}`);
      voice = { ...prev, tts };
      return "switched";
    },
    controller: () => controller,
    controllerChoices,
    mind,
    mouthEnabled: () => deps.minds.read().mouthEnabled,
    switchMouth(enabled) {
      const held = deps.minds.read().mouthEnabled;
      if (held === enabled) return "same";
      deps.save({ controller: { mouth: { enabled } } });
      staged("mouth-switch", held ? "on" : "off", enabled ? "on" : "off");
      return "switched";
    },
    mindChoices,
    switchMind(name, provider, model) {
      const held = deps.minds.read()[name]; // the stored pair, not mind(name)'s fallback to the brain (d-issues-2, #123)
      if (held.provider === provider && held.model === model) return "same";
      if (!mindChoices().some((choice) => choice.provider === provider && choice.model === model)) return "unknown";
      deps.save({ controller: { [name]: { provider, model } } });
      staged(name, `${held.provider}/${held.model}`, `${provider}/${model}`);
      return "switched";
    },
    judge: () => deps.judge?.read() ?? "off",
    judgeChoices: () => deps.judge?.models.list() ?? [],
    async refreshJudgeChoices() { await deps.judge?.models.refresh(); },
    async refreshLocalModels() { await deps.localModels?.refresh(); },
    localModel: (provider) => deps.localModels === undefined
      ? ((LOCAL_PROVIDERS as readonly string[]).includes(provider) ? null : undefined)
      : deps.localModels.name(provider),
    switchJudge(model) {
      const held = this.judge();
      if (model === held) return "same";
      if (model !== "off" && !this.judgeChoices().includes(model)) return "unknown";
      deps.save({ controller: { judge: { model } } });
      staged("judge", held, model);
      return "switched";
    },
    async pickCatalogModel(layer, provider, model) {
      if (!deps.catalog?.list(layer).some((item) => item.provider === provider && item.id === model)) return "unknown";
      if (layer === "c") return this.switchController(provider, model);
      const id = `${provider}/${model}`;
      if (layer === "t") {
        if (!isPi) return "fixed";
        if (id === task) return "same";
        const allowlist = [...new Set([...deps.task.allowlist, id])];
        deps.save({ task: { defaultModel: id, allowlist } });
        deps.task.allowlist = allowlist;
        staged("task", task, id);
        task = id;
        return "switched";
      }
      const held = roles.vision;
      if (id === held.model) return "same";
      const allowlist = [...new Set([...held.allowlist, id])];
      deps.save({ roles: { vision: { model: id, allowlist } } });
      staged("role:vision", held.model, id);
      roles.vision = { model: id, allowlist };
      return "switched";
    },
    async switchController(provider, model) {
      if (provider === controller.provider && model === controller.model) {
        pending = undefined;
        return "same";
      }
      const next = controllerChoices().find((choice) => choice.provider === provider && choice.model === model);
      if (next === undefined) return "unknown";
      if (attached().busy()) {
        pending = next;
        return "pending";
      }
      await land(next);
      return "switched";
    },
    strong,
    switchStrong(ref) {
      const held = strong();
      if (ref === null) {
        if (held === undefined) return "same";
        deps.save({ controller: { strong: undefined } });
        staged("self", `${held.provider}/${held.model}`, "follows-controller");
        return "switched";
      }
      if (held !== undefined && held.provider === ref.provider && held.model === ref.model) return "same";
      if (!mindChoices().some((choice) => choice.provider === ref.provider && choice.model === ref.model)) return "unknown";
      const thinking = held?.thinking ?? controller.thinking;
      deps.save({ controller: { strong: { provider: ref.provider, model: ref.model, thinking } } });
      staged("self", held === undefined ? "follows-controller" : `${held.provider}/${held.model}`, `${ref.provider}/${ref.model}`);
      return "switched";
    },
    thinking: (layer) => layer === "controller" ? controller.thinking
      : layer === "mouth" ? deps.minds.read().mouth.thinking : (strong() ?? controller).thinking,
    switchThinking(layer, level) {
      if (!(THINKING_LEVELS as readonly string[]).includes(level)) return "unknown";
      if (this.thinking(layer) === level) return "same";
      staged(`thinking:${layer}`, this.thinking(layer), level);
      if (layer === "mouth") {
        deps.save({ controller: { mouth: { thinking: level } } });
        return "switched";
      }
      if (layer === "self") {
        // `self` that follows the controller gets its own entry: the controller's model at the new level.
        const held = strong() ?? controller;
        deps.save({ controller: { strong: { provider: held.provider, model: held.model, thinking: level } } });
        return "switched";
      }
      deps.save({ controller: { llm: { provider: controller.provider, model: controller.model, thinking: level } } });
      controller = { ...controller, thinking: level };
      if (target?.busy() === true) {
        reapply = true;
        if (pending !== undefined) pending = { ...pending, thinking: level };
        return "pending";
      }
      applyNow(controller);
      return "switched";
    },
    webSearch: () => {
      const held = deps.webSearch?.read();
      return held === undefined ? { engine: "auto", model: "" } : { engine: held.engine, model: held.model };
    },
    switchWebSearch(patch) {
      if (patch.engine !== undefined && !(WEB_SEARCH_ENGINES as readonly string[]).includes(patch.engine)) return "unknown";
      if (patch.model !== undefined && patch.model !== "" && !SEARCH_MODEL_ID.test(patch.model)) return "unknown";
      const held = this.webSearch();
      const next = { engine: (patch.engine ?? held.engine) as WebSearchEngine, model: patch.model ?? held.model };
      if (next.engine === held.engine && next.model === held.model) return "same";
      deps.save({ webSearch: next });
      staged("web_search", `${held.engine}/${held.model}`, `${next.engine}/${next.model}`);
      return "switched";
    },
    async settle() {
      if (reapply) {
        reapply = false;
        if (pending === undefined) await attached().apply(controller);
      }
      const next = pending;
      pending = undefined;
      if (next !== undefined && (next.provider !== controller.provider || next.model !== controller.model)) await land(next);
    },
    taskKind: () => deps.task.kind,
    task: () => task,
    taskChoices,
    switchTask(model) {
      if (!isPi) return "fixed";
      if (!taskChoices().includes(model)) return "unknown";
      if (model === task) return "same";
      deps.save({ task: { defaultModel: model } });
      staged("task", task, model);
      task = model;
      return "switched";
    },
    roleModel: (role) => roles[role].model,
    roleChoices: (role) => [...roles[role].allowlist],
    setRoleModel(role, model) {
      const held = roles[role];
      if (!held.allowlist.includes(model)) return "unknown";
      if (model === held.model) return "same";
      deps.save({ roles: { [role]: { model } } });
      staged(`role:${role}`, held.model, model);
      roles[role] = { ...held, model };
      return "switched";
    },
    attachController(next) { target = next; },
    modelFor: (taskId) => (isPi ? (perTask.get(taskId) ?? task) : undefined),
    remember: (taskId, model) => void perTask.set(taskId, model),
  };
}

/**
 * The choices the installed provider can really resolve. An unconfigured model returns
 * `stopReason: "error"` instead of throwing (architecture 5), so a bad choice would break every turn
 * silently: it is dropped here with one `model_choice_unknown` line.
 */
export function usableChoices(
  choices: ControllerChoice[],
  known: (provider: string, model: string) => boolean,
  onStage: (stage: string, fields?: Record<string, unknown>) => void,
): ControllerChoice[] {
  return choices.filter((choice) => {
    if (known(choice.provider, choice.model)) return true;
    onStage("model_choice_unknown", { model: choice.model });
    return false;
  });
}
