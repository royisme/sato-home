// A model holder over a real config store in a temporary HOMEAGENT_HOME (k-models-control-1): every switch is saved
// by `saveConfig` and every live read loads the file again, as the gateway's live reads do. No model, no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelChoice, type ModelChoice, type ModelChoiceDeps } from "../src/agent/model-choice";
import { loadConfig, saveConfig } from "../src/config/store";
import { FIXTURE_CONFIG, FLASH, LITE, PAIR } from "./model-fixture";

export function storeRig(options: { judge?: string[]; localModels?: ModelChoiceDeps["localModels"] } = {}) {
  const home = mkdtempSync(join(tmpdir(), "ha-models-"));
  const env = { HOMEAGENT_HOME: home };
  // The store starts from the fixture models, not the distribution's defaults (k-public-export-1).
  saveConfig(FIXTURE_CONFIG, env);
  const read = () => loadConfig(env).config;
  const applied: { model: string; thinking: string }[] = [];
  const flight = { busy: false };
  const judgeModels = options.judge ?? ["typesafe/jev-1.14", "google/gemini-decision-1"];
  const choice: ModelChoice = createModelChoice({
    controller: { choices: [LITE, FLASH], active: LITE },
    task: { kind: "pi", current: "magpie/group/deepseek-flash", allowlist: ["magpie/group/deepseek-flash", "magpie/auto/gpt-6.1-sol"] },
    voice: { pairs: [PAIR], active: PAIR, read: () => ({ stt: read().voice.stt, tts: read().voice.tts }) },
    elevenLabsAvailable: true,
    roles: read().roles,
    minds: { read: () => ({ mouth: read().controller.mouth, mouthEnabled: read().controller.mouth.enabled }), known: () => true },
    strong: { read: () => read().controller.strong },
    webSearch: { read: () => read().webSearch },
    judge: { read: () => read().controller.judge.model, models: { refresh: async () => {}, list: () => judgeModels } },
    ...(options.localModels === undefined ? {} : { localModels: options.localModels }),
    save: (patch) => void saveConfig(patch, env),
  });
  choice.attachController({
    apply: async (next) => void applied.push({ model: next.model, thinking: next.thinking }),
    busy: () => flight.busy,
  });
  return { choice, env, read, applied, flight, clean: () => rmSync(home, { recursive: true, force: true }) };
}
