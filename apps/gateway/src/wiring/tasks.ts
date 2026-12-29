// Startup stage 2 of `run.ts`: the database, the registry and the task side (d-runsplit-1). It builds
// the real tasks, the tool catalog, the host actions the tools read, and the one writer of pi's models.json
// the page and the brain's provider tools share (k-provtools-1). Only `run.ts` imports it.

import { createWebFetch, createWebSearch } from "../agent/web-tools";
import { createBrowserTools, type BrowserToolHost } from "../agent/browser-tools";
import { createOverflowStore } from "../agent/overflow-store";
import { createPromptRecordExtension } from "../agent/prompt-record";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { join, sep } from "node:path";
import { realpathSync } from "node:fs";
import { createImageRefs } from "../agent/image-refs";
import { createRoleActions } from "../agent/role-tools";
import { createHeldCommands } from "../agent/held-commands";
import { createRecentNotesExtension } from "../agent/recent-notes";
import { createCompactConversation } from "../coordinator/compact";
import { createConversationRead } from "../coordinator/conversation-read";
import { createConversationSearch } from "../coordinator/conversation-search";
import { createJournal } from "../coordinator/journal";
import { createNextWake } from "../coordinator/next-wake";
import { createPostNote } from "../coordinator/post-note";
import { createThreads } from "../coordinator/threads";
import { createTaskTools, type HostActions, type TaskController } from "../agent/tools";
import { config, persisted } from "../config";
import { liveConfig, refreshLiveConfig } from "../config/store";
import { createPiModelsStore, piAuthLogout } from "../config/pi-models-store";
import { piModelsPath } from "../agent/pi-providers";
import { probeBlock } from "../ops/provider-probes";
import { piSkipReasons } from "../channels/page/providers";
import { openDb } from "../db/open";
import { ensureFeaturesRoot, featuresRoot, featureResultText, runFeature } from "../agent/features";
import { startToolCatalog } from "../agent/tool-catalog";
import { executorHealth } from "../executor/health";
import { runProbes, taskProbes } from "../ops/health";
import { createStageLog } from "../ops/log";
import { liveTaskDirs, migrateLayout, moveThreadFolders, personaDirOf, repointMovedTasks } from "../agent/layout";
import { createRealTasks } from "../real-tasks";
import { createPtcTool } from "../agent/ptc-tool";
import { createGenUiTools } from "../agent/genui-tools";
import { createWidgetGuidelinesTool } from "../agent/widget-guidelines";
import { createSkillRead } from "../agent/skill-read";
import { skillLibraryRoot } from "../agent/skill-loop";
import type { Base } from "./base";

/** Where the server keeps its one SQLite file; `.local/` is git-ignored. */
const SERVER_DB = ".local/homeagent.sqlite";

export async function wireTasks(base: Base) {
  const { supervised, geminiKey, shared, choice, logStage, env, secretValues } = base;
  // The agent's persona moves from `persona/` to `home/` once here, before any stage reads it (k-rundir-1).
  migrateLayout(config.workspace.root, logStage);
  const db = await openDb(SERVER_DB);
  // A failed live-task query skips the move, never risks a task's files (k-space-1).
  try {
    const live = await liveTaskDirs(db.database);
    moveThreadFolders(config.workspace.root, logStage, (dir) => {
      const real = realpathSync(dir);
      return live.some((path) => path === real || path.startsWith(real + sep));
    });
  } catch (error) {
    logStage("thread_folder_failed", { name: "threads", message: error instanceof Error ? error.message : String(error) });
  }
  // d-taskpaths-1: ended tasks follow their moved folders.
  await repointMovedTasks(db.database, config.workspace.root, logStage);
  // A save by another process (the CLI) reaches the live object only through this read (k-mouthswitch-1).
  const oneMind = (): boolean => { refreshLiveConfig(); return !persisted.controller.mouth.enabled; };
  const journal = createJournal(db.database, Date.now, oneMind); // The coordinator's one journal (k-coord-1).
  // The agent's threads and every conversation id (k-thread-1): built once here and passed on; `run.ts` loads the table.
  const threads = createThreads(db.database);
  const registry = createRegistry();
  // Tasks run in the agent's home (config.workspace.root), so the real task side is always there.
  const preflight = taskProbes(db.database, () => executorHealth(config.executor.kind));
  const real = createRealTasks(db.database, {
    models: choice,
    approvalMinutes: config.caps.approvalMinutes,
    // One audit line per write grant (s-sbx-2), like every other stage line.
    onStage: createStageLog("agent/real-tasks.ts"),
    health: supervised
      ? async () => {
          // The cause in plain words, so the refusal tells the owner what is wrong
          // (s-quiet-1).
          const results = await runProbes(preflight);
          const bad = results.find((result) => result.status !== "ok");
          if (bad === undefined) return undefined;
          return bad.reason ?? `${bad.name} is not ready`;
        }
      : undefined,
  });
  const controller: TaskController = real.controller;
  // The background task is resolved by name from the registry, next to the voice tools.
  registry.install(defineExtension({ name: "homeagent-exec", tasks: [real.execTask] }));
  // One request_key namespace per process; the tools read host actions at call time.
  const imageRefs = createImageRefs();
  const featuresDir = ensureFeaturesRoot(featuresRoot(config.workspace.root));
  const featuresSandbox = () => (config.executor.sandbox === "srt" ? { allowedDomains: config.executor.allowedDomains } : undefined);
  const toolCatalog = startToolCatalog(
    registry,
    featuresDir,
    featuresSandbox,
    {
      runDir: config.workspace.root,
      executor: () => config.executor,
      onStage: createStageLog("agent/mcp-brain.ts"),
    },
    () => shared.keys,
  );
  // The owner's settings now (D3): a `homeagent config set` or a page change applies with no restart.
  const settings = () => {
    refreshLiveConfig();
    return liveConfig.current ?? persisted;
  };
  // The one writer of pi's models.json (k-provstore-1): the page's routes and the brain's five provider tools
  // (k-provtools-1) write through this store, so their writes run in one lane.
  const piModels = createPiModelsStore({
    path: piModelsPath(), config: settings, skips: piSkipReasons, logout: piAuthLogout,
    onStage: createStageLog("config/pi-models-store.ts"),
  });
  // k-webtools-1: a long page is saved under the run directory, where the brain's `read` can open it.
  const host: HostActions = { models: choice, questions: real.questions,
    webFetch: createWebFetch({ overflow: createOverflowStore({ root: config.workspace.root, envValues: secretValues }) }),
    webSearch: createWebSearch({ googleKey: geminiKey, timeZone: config.quietHours.timeZone, cache: true, envValues: secretValues,
      engine: () => settings().webSearch.engine, defaultBlockedDomains: () => settings().webSearch.defaultBlockedDomains,
      keys: () => ({ TAVILY_API_KEY: env.TAVILY_API_KEY ?? shared.keys.TAVILY_API_KEY, BRAVE_API_KEY: env.BRAVE_API_KEY ?? shared.keys.BRAVE_API_KEY,
        EXA_API_KEY: env.EXA_API_KEY ?? shared.keys.EXA_API_KEY, GEMINI_API_KEY: env.GEMINI_API_KEY ?? shared.keys.GEMINI_API_KEY }),
      model: () => { const id = settings().webSearch.model.trim(); return id === "" ? undefined : id; } }),
    runFeature: async (name, args) => featureResultText(await runFeature(featuresDir, name, args, { keys: shared.keys, sandbox: featuresSandbox() })),
    held: createHeldCommands({ database: db.database, now: () => Date.now() }), threads, roles: createRoleActions({ refs: imageRefs, model: (role) => choice.roleModel(role), language: () => config.language }),
    // The brain's five provider tools (k-provtools-1): the same store and probe the page's routes read.
    providers: {
      store: piModels,
      keys: () => { const { page, telegram } = settings().keys; return { page, telegram }; },
      probe: (view, key, signal) => probeBlock(view, key, signal),
    },
    proposals: {
      database: db.database,
      root: config.workspace.root,
      notifier: real.notifier,
      announce: (row) => controller.announce?.(row),
      now: () => Date.now(),
    } };
  // `<root>/home`, or `<root>/persona` while it is still a real directory (agent/layout.ts); its
  // `memory/` is the notes' dir the turns' section reads.
  const personaDir = personaDirOf(config.workspace.root);
  // k-browsertools-1: the browser preview's host, attached by `wiring/start.ts` once the extensions started.
  let browserHost: BrowserToolHost | undefined;
  registry.install(
    defineExtension({
      name: "homeagent-tools",
      tools: [...createTaskTools(controller, "gateway", host), // post_note: the agent's note to another conversation (k-self-1)
        createPostNote({ database: db.database, notifier: real.notifier, threads, announce: (row) => controller.announce?.(row), now: () => Date.now(), timeZone: config.quietHours.timeZone }),
        // set_next_wake: when `self` wants its next timer wake (k-wakenext-1).
        createNextWake({ database: db.database, now: () => Date.now(), timeZone: config.quietHours.timeZone, everyMinutes: () => config.wake.everyMinutes }),
        createCompactConversation({ database: db.database, threads, now: () => Date.now() }),
        // conversation_read: the lines of any conversation, read from the journal (k-convread-1).
        createConversationRead({ database: db.database, threads, timeZone: config.quietHours.timeZone, envValues: secretValues }),
        // conversation_search and skill_read (k-almatools-1): read-only, scrubbed like every other answer.
        createConversationSearch({ database: db.database, threads, timeZone: config.quietHours.timeZone, envValues: secretValues }),
        createSkillRead({ skillRoot: skillLibraryRoot(config.workspace.root), envValues: secretValues }),
        // run_tool_batch (k-ptc-1): declared deferred in every conversation, so the prefix stays one (k-crossprefix-1);
        // a controller turn swaps in a guarded copy only while ptc.enabled is on (k-wave4wire-1).
        createPtcTool(() => undefined),
        // render_widget and render_chart (k-webui-genui-1): one page-only journal row each, secrets scrubbed.
        ...createGenUiTools({ database: db.database, convOf: (id) => threads.convOf(id), envValues: secretValues, now: () => Date.now() }),
        // widget_guidelines (k-almatools-1): the frame's facts, deferred beside the widget tools.
        createWidgetGuidelinesTool(),
        // browser_* (k-browsertools-1): deferred; each refuses until a host is attached and browser.enabled is on.
        ...createBrowserTools(() => browserHost)],
    }),
  );
  registry.install(createPromptRecordExtension());
  // Every turn carries the notes of today and the two days before, one section of its own (k-mem-3).
  registry.install(createRecentNotesExtension({ memoryDir: join(personaDir, "memory"), onStage: createStageLog("agent/recent-notes.ts") }));
  // The agent's own wait lines (k-filler-1) live there; the tool reads the dir at call time.
  host.waitLinesDir = personaDir;
  return { db, journal, oneMind, threads, registry, preflight, real, controller, imageRefs, featuresDir, toolCatalog, host,
    personaDir, piModels, settings, attachBrowser: (next: BrowserToolHost | undefined) => { browserHost = next; } };
}

export type Tasks = Awaited<ReturnType<typeof wireTasks>>;
