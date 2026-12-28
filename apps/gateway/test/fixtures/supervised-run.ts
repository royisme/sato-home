// Exercise run.ts in a child so module mocks, signals and exits cannot affect other tests.
import { mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../../src/config";
import { openDb } from "../../src/db/open";
import type { Clock } from "../../src/voice/turn";
import { PERSONA_CAP, PERSONA_FILES } from "../../src/agent/persona";
import { createHealth, runProbes, taskProbes, TELEGRAM_FRESH_MS } from "../../src/ops/health";
import { SERVICE_LABEL } from "../../src/ops/launchd";
import { startStartupWatchdog, startWatchdog } from "../../src/ops/watchdog";
import { createRealTasks } from "../../src/real-tasks";
import { modelRig } from "../model-fixture";

const implementation = { openDb, createHealth, startStartupWatchdog, startWatchdog, createRealTasks };
const mode = process.argv[2]!;
process.env.HOMEAGENT_SUPERVISED = mode === "manual" ? "0" : "1";
const trace = { preflight: false, health: false, startup: false, disarmed: false, watchdog: false, bootout: false, workspace: config.workspace.root };
process.on("exit", () => console.log(`fixture ${JSON.stringify(trace)}`));
let clock: Clock;
let closeDb = async () => {};
let reachedConversation: () => void;
const atConversation = new Promise<void>((resolve) => { reachedConversation = resolve; });

if (mode === "guard") {
  mkdirSync(process.env.HOMEAGENT_HOME!, { recursive: true });
  writeFileSync(join(process.env.HOMEAGENT_HOME!, "starts.json"), JSON.stringify(Array(4).fill(Date.now())));
}
mock.module("../../src/config", () => ({
  config, configRepair: undefined,
  resolveEnv: () => mode === "keys" ? {} : { GEMINI_API_KEY: "test-only", FISH_AUDIO_API_KEY: "test-only" },
}));
mock.module("../../src/agent/configure-models", () => ({ configureModels: async () => ({
  choice: modelRig().choice,
  // `get` answers as the real `ProviderModels.get` does for an empty catalog; run.ts reads the mouth's model at every start (k-mind-1).
  catalog: { refresh: async () => true, list: () => [], get: () => undefined, source: () => "builtin" as const },
  sync: () => {},
}) }));
mock.module("../../src/db/open", () => ({ openDb: async () => {
  const db = await implementation.openDb(":memory:");
  closeDb = () => db.close();
  return db;
} }));
mock.module("../../src/agent/conversation", () => ({ openConversation: async () => {
  reachedConversation();
  if (mode === "startup") await new Promise(() => {});
  return { configure: async () => {}, reset: () => {}, setModel: async () => {}, busy: () => false, resume: () => {}, close: () => closeDb() };
} }));
mock.module("../../src/agent/persona", () => ({
  HOST_PREFIX: "test", PERSONA_TEMPLATE_DIR: "test", PERSONA_CAP, PERSONA_FILES,
  ensurePersona: () => [], buildInstructions: () => "test", createPersonaRefresher: () => async () => {},
}));
mock.module("../../src/agent/open-notes", () => ({ readOpenNotes: async () => null }));
mock.module("../../src/real-tasks", () => ({ createRealTasks: (...args: Parameters<typeof createRealTasks>) => {
  trace.preflight = typeof args[1]?.health === "function";
  return implementation.createRealTasks(...args);
} }));
mock.module("../../src/voice-loop", () => ({
  KEYS_REQUIRED: "provider keys required", messageOf: (error: Error) => error.message,
  startVoiceLoop: () => ({ port: 0, state: () => ({}), stop: async () => {} }),
}));
mock.module("../../src/executor/health", () => ({ executorHealth: async () => ({ status: mode === "watchdog" ? "failed" : "ok" }) }));
mock.module("../../src/ops/health", () => ({
  runProbes, taskProbes, TELEGRAM_FRESH_MS,
  createHealth: (deps: Parameters<typeof createHealth>[0]) => {
    trace.health = true;
    return implementation.createHealth({ ...deps, clock });
  },
}));
mock.module("../../src/ops/launchd", () => ({ SERVICE_LABEL, runCommand: async () => { trace.bootout = true; return 0; } }));
mock.module("../../src/ops/watchdog", () => ({
  startStartupWatchdog: (deps: Parameters<typeof startStartupWatchdog>[0]) => {
    trace.startup = true;
    const disarm = implementation.startStartupWatchdog({ ...deps, clock });
    return () => { trace.disarmed = true; disarm(); };
  },
  startWatchdog: (deps: Parameters<typeof startWatchdog>[0]) => {
    trace.watchdog = true;
    return implementation.startWatchdog({ ...deps, clock });
  },
}));
const { FakeClock } = await import("../harness");
const fakeClock = new FakeClock();
clock = fakeClock;
const { run } = await import("../../src/run");
const running = run();
if (mode === "startup") {
  await atConversation;
  await fakeClock.advance(300_000);
  throw new Error("startup watchdog did not exit");
}
await running;
if (mode === "watchdog") {
  await fakeClock.advance(90_000);
  throw new Error("heartbeat watchdog did not exit");
}
await fakeClock.advance(300_000);
process.emit("SIGTERM");
