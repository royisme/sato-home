// A model-choice rig for the tests: the real holder over fake wiring, recording what it was asked.
import { createModelChoice, type ModelChoice, type ModelChoiceDeps } from "../src/agent/model-choice";
import { getPath } from "../src/config/diff";

import type { RoleConfig, RoleName } from "../src/config/schema";
import type { ControllerChoice, VoicePair } from "../src/config/model-lists";
import type { ProviderModels } from "../src/config/provider-models";

export const LITE: ControllerChoice = { provider: "google", model: "gemini-3.5-flash-lite", thinking: "minimal" };
export const FLASH: ControllerChoice = { provider: "google", model: "gemini-3.5-flash", thinking: "minimal" };
export const PAIR: VoicePair = {
  stt: { provider: "google", model: "gemini-3.5-transcribe-live" },
  tts: { provider: "fish", model: "s2.1-pro-free" },
};

/** The roles the model tests start from, fixed here so the tests do not depend on a distribution's defaults
 * (k-public-export-1); the defaults themselves are proved by config/distribution.test.ts. */
export const FIXTURE_ROLES: Record<RoleName, RoleConfig> = { vision: { model: "magpie/minimax-cn/MiniMax-M3", allowlist: ["magpie/minimax-cn/MiniMax-M3", "magpie/codex/gpt-6.1-terra", "magpie/group/deepseek-flash"] } };
/** The persisted mouth, judge and roles a store-backed model test starts from, for the same reason. */
export const FIXTURE_CONFIG = {
  controller: {
    mouth: { provider: "magpie", model: "minimax-cn/MiniMax-M3.1-Flash", thinking: "low" as const, enabled: true },
    judge: { model: "typesafe/jev-1.14" },
  },
  roles: FIXTURE_ROLES,
};

export function modelRig(
  kind: "pi" | "claude" = "pi",
  options: {
    allowlist?: string[];
    current?: string;
    pairs?: VoicePair[];
    roles?: Record<RoleName, RoleConfig>;
    catalog?: ProviderModels;
    minds?: ModelChoiceDeps["minds"];
    localModels?: ModelChoiceDeps["localModels"];
    elevenLabsAvailable?: boolean;
  } = {},
) {
  const flight = { busy: false };
  const applied: string[] = [];
  const saved: Record<string, unknown>[] = [];
  const stages: string[] = [];
  const stageFields: Record<string, unknown>[] = [];
  const events: string[] = [];
  const pairs = options.pairs ?? [PAIR];
  let mouthEnabled = true;
  const choice: ModelChoice = createModelChoice({
    controller: { choices: [LITE, FLASH], active: LITE },
    task: {
      kind,
      allowlist: options.allowlist ?? ["magpie/group/deepseek-flash", "magpie/auto/gpt-6.1-sol"],
      current: options.current ?? "magpie/group/deepseek-flash",
    },
    voice: { pairs, active: pairs[0]! },
    elevenLabsAvailable: options.elevenLabsAvailable ?? true,
    // Every model is known by default, so `mindChoices()` is the whole controller list.
    minds: options.minds ?? {
      read: () => ({ mouth: LITE, mouthEnabled }),
      known: () => true,
    },
    roles: options.roles ?? FIXTURE_ROLES,
    catalog: options.catalog,
    ...(options.localModels === undefined ? {} : { localModels: options.localModels }),
    save: (patch) => {
      saved.push(patch);
      const enabled = getPath(patch, "controller.mouth.enabled");
      if (typeof enabled === "boolean") mouthEnabled = enabled;
    },
    onStage: (stage, fields) => {
      stages.push(stage);
      stageFields.push(fields ?? {});
    },
  });
  // The conversation the holder switches through (d-nolater-1): the rig's fake records the events.
  choice.attachController({
    apply: async (next) => void (applied.push(next.model), events.push("apply")),
    busy: () => flight.busy,
  });
  return { choice, applied, saved, stages, stageFields, flight, events };
}
