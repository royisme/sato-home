// Startup wiring for provider discovery, Pi's Google catalog and the model holder.
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { config, persisted } from "../config";
import { CONTROLLER_CHOICES, VOICE_PAIRS } from "../config/model-lists";
import { saveConfig, refreshLiveConfig } from "../config/store";
import { createProviderModels, type ProviderModels } from "../config/provider-models";
import { createModelChoice } from "./model-choice";
import { GEMINI_DECISION_MODEL } from "../controller/judge";
import { createJudgeModels } from "../controller/judge-models";
import { createLocalModels } from "../voice/local-models";
import { hasElevenLabsKey } from "../voice/stt-elevenlabs-live";
import { createPiRegistry, piFile, type PiFile } from "./pi-providers";

export async function configureModels(
  models: MutableModels,
  googleKey: string,
  wiring: {
    onStage(stage: string, fields?: Record<string, unknown>): void;
    catalog?: ProviderModels;
    /** ElevenLabs key for live TTS discovery when creating the default catalog. */
    elevenLabsKey?: string;
    /** The memo of pi's models.json; the process's one memo by default (k-provall-1). */
    piFile?: PiFile;
  },
) {
  const file = wiring.piFile ?? piFile;
  const catalog = wiring.catalog ?? createProviderModels({
    googleKey,
    ...(wiring.elevenLabsKey === undefined ? {} : { elevenLabsKey: wiring.elevenLabsKey }),
    piFile: file,
  });
  await catalog.refresh();
  const google = googleProvider();
  const baseline = google.getModels();
  const template = baseline.find((model) => model.id === CONTROLLER_CHOICES[0]!.model)!;
  // Pi resolves the same fetched ids the picker offers, including newer Gemini models.
  models.setProvider({
    ...google,
    // k-gemini-1: the key lives only in ~/.homeagent/env.json (k-env-1) and never enters
    // process.env, so auth resolves the value resolveEnv already merged (a real shell variable
    // has won there). Same shape as the magpie provider's explicit endpoint key (s-ctl-1).
    auth: {
      apiKey: {
        name: "Gemini API key",
        resolve: async () => ({ auth: { apiKey: googleKey }, source: "env.json" }),
      },
    },
    getModels: () => [...new Map([
      ...baseline.map((model) => [model.id, model] as const),
      ...catalog.list("c").filter((item) => item.provider === "google").map((item) => [item.id, {
        ...(baseline.find((model) => model.id === item.id) ?? template),
        id: item.id, name: item.id,
        contextWindow: item.contextTokens ?? template.contextWindow,
        maxTokens: item.maxOutputTokens ?? template.maxTokens,
        input: item.vision ? ["text", "image"] as ("text" | "image")[] : ["text"] as "text"[],
        reasoning: item.thinking,
      }] as const),
    ]).values()] });
  // k-provall-1: every block of pi's models.json the gateway can call is a provider, and follows the file.
  const sync = createPiRegistry({
    models, file, rows: () => catalog.list("t"), onStage: wiring.onStage,
  });
  sync();
  const discovered = catalog.list("c").filter((item) => item.provider === "google" && !CONTROLLER_CHOICES.some((choice) => choice.model === item.id))
    .map((item) => ({ provider: item.provider, model: item.id, thinking: persisted.controller.llm.thinking }));
  // The controller's choices are every model offered today: the pinned list and what discovery
  // found (no price filters a model out).
  const choices = [...CONTROLLER_CHOICES, ...discovered];
  // A saved (provider, model) pair the registry does not resolve falls back to the pinned Google default.
  const configured = models.getModel(persisted.controller.llm.provider, persisted.controller.llm.model) !== undefined;
  if (!configured) wiring.onStage("controller_provider_missing", { provider: persisted.controller.llm.provider });
  const saved = configured ? persisted.controller.llm : { ...persisted.controller.llm, ...CONTROLLER_CHOICES[0]! };
  const task = persisted.task;
  const choice = createModelChoice({
    controller: { choices, active: saved, allowlist: persisted.controller.allowlist },
    task: {
      kind: config.executor.kind, allowlist: [...new Set([task.defaultModel, ...task.allowlist])],
      current: task.defaultModel,
    },
    voice: {
      pairs: VOICE_PAIRS,
      active: { stt: persisted.voice.stt, tts: persisted.voice.tts },
      read: () => ({ stt: config.providers.stt, tts: config.providers.tts }),
    },
    elevenLabsAvailable: hasElevenLabsKey(wiring.elevenLabsKey),
    // A /model pick or CLI config set reaches the next turn and screen without a restart.
    // `known` is the registry the turns read (d-strongknown-1).
    minds: {
      read: () => {
        refreshLiveConfig();
        return { mouth: persisted.controller.mouth, mouthEnabled: persisted.controller.mouth.enabled };
      },
      known: (ref) => {
        sync();
        return models.getModel(ref.provider, ref.model) !== undefined;
      },
    },
    // k-models-control-1: `self`'s model and the web search setting are read live, as the mouth is.
    strong: { read: () => { refreshLiveConfig(); return persisted.controller.strong; } },
    webSearch: { read: () => { refreshLiveConfig(); return persisted.webSearch; } },
    judge: {
      read: () => {
        refreshLiveConfig();
        return persisted.controller.judge.model;
      },
      models: createJudgeModels({ directModels: googleKey.length > 0 ? [GEMINI_DECISION_MODEL] : [] }),
    },
    roles: persisted.roles, catalog,
    localModels: createLocalModels(),
    save: (patch) => void saveConfig(patch),
    onStage: wiring.onStage,
  });
  return { choice, catalog, sync };
}
