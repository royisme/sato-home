// Startup stage 1 of `run.ts`: supervision, keys and the models (d-runsplit-1). It builds
// what every later stage reads and the stage logger whose origin is `run.ts`. Only `run.ts` imports it.

import { createModels } from "@earendil-works/pi-ai/models";
import { configureModels } from "../agent/configure-models";
import { followPiFile } from "../agent/pi-providers";
import { envSecretValues } from "../agent/memory";
import { ROLE_NAMES } from "../config/schema";
import { config, configRepair, persisted, resolveEnv } from "../config";
import { loadSharedKeys } from "../config/shared-keys";
import { KEYS_REQUIRED } from "../voice-loop";
import { homeDir } from "../config/store";
import { startLifecycle } from "../ops/lifecycle";
import { createStageLog, startGatewayLog } from "../ops/log";
import { startStartupWatchdog } from "../ops/watchdog";
import { FATAL_CONFIG, OK } from "../ops/exit-codes";
import { mindModels } from "./controller";

export async function startBase() {
  const logStage = createStageLog("ops/run.ts");
  const supervised = process.env.HOMEAGENT_SUPERVISED === "1";
  const stopStartupWatchdog = supervised ? startStartupWatchdog({ exit: (code) => process.exit(code) }) : undefined;
  const env = resolveEnv();
  const shared = loadSharedKeys();
  // What this process uses until it restarts, and what the files hold now, without doubles (k-scrub-1).
  const secretValues = (): string[] => [...new Set([...envSecretValues(env, shared.keys), ...envSecretValues()])];
  const lifecycle = await startLifecycle({ env, supervised, language: config.language, ...(configRepair === undefined ? {} : { repaired: configRepair }), onStage: createStageLog("ops/lifecycle.ts") });
  if (lifecycle === undefined) process.exit(OK);
  // s-log-1: the ndjson mirror and the run-<pid>.json record start with this run.
  const gatewayLog = await startGatewayLog({ home: homeDir(), pid: process.pid, envValues: secretValues });
  logStage("shared_keys", shared.broken ? { broken: true } : { names: Object.keys(shared.keys).sort() });
  if (env.GEMINI_API_KEY === undefined || env.FISH_AUDIO_API_KEY === undefined) {
    console.error(KEYS_REQUIRED);
    process.exit(FATAL_CONFIG);
  }
  const registry = createModels();
  const { choice, catalog, sync } = await configureModels(registry, env.GEMINI_API_KEY, {
    onStage: createStageLog("agent/configure-models.ts"),
    ...(env.ELEVENLABS_API_KEY === undefined ? {} : { elevenLabsKey: env.ELEVENLABS_API_KEY }),
  });
  // k-provall-1: every getModel (each controller turn, `known`) follows pi's models.json from its start.
  const models = followPiFile(registry, sync);
  const known = (ref: { provider: string; model: string }) => models.getModel(ref.provider, ref.model) !== undefined;
  // One startup line per role model (s-role-1): the name and the model, never a key.
  for (const role of ROLE_NAMES) logStage("role_model", { role, model: choice.roleModel(role) });
  // k-mouthpick-1: the mouth and the one voice mind are read live at the start of each turn
  // (choice.mind, agent/model-choice.ts), so only the agent's own turns' model is fixed at start-up.
  const { strong } = mindModels(persisted.controller, known, logStage);
  return { logStage, supervised, stopStartupWatchdog, env, geminiKey: env.GEMINI_API_KEY, shared, secretValues, lifecycle, gatewayLog, models, choice, catalog, known, strong };
}

export type Base = Awaited<ReturnType<typeof startBase>>;
