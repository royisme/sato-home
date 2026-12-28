// Startup stage 5 of `run.ts`: the persona, the device channel and the turns (d-runsplit-1). It builds the
// home card's inputs, the controller turn with its intake, and the one owner-turn path the page and Telegram
// share. Only `run.ts` imports it; a test builds `controllerOf` alone, with a temp persona directory.

import { join } from "node:path";
import { readHistory } from "../agent/history";
import { buildInstructions, membersOf, readBot, readThread } from "../agent/persona";
import { buildHomeCard, startPersona } from "../agent/home-card";
import { createIntake } from "../coordinator/intake";
import { thinkRowId } from "../coordinator/asked-questions";
import type { Conv } from "../coordinator/journal";
import { createBrainJudge } from "../coordinator/brain-judge";
import { createController, type Mind } from "../controller/turn";
import { createCompactTurn } from "../controller/compact-turn";
import type { ContextDeps } from "../controller/context";
import { createToolRuntime } from "../controller/tool-runtime";
import { createActiveToolStore } from "../controller/active-tools";
import { createStagedCompactor } from "../ops/staged-compact";
import { questionSnapshots } from "../agent/questions";
import { isControllerTool } from "../controller/tool-list";
import { config, configRepair, persisted } from "../config";
import { createOwnerTurns } from "../owner-turn";
import { tasksLineFrom } from "../agent/tasks-line";
import { createSpeech } from "../voice/speech";
import { speechCardLine } from "../voice/tts-provider";
import { homeDir, refreshLiveConfig } from "../config/store";
import { deviceOptions } from "../ops/device-config";
import { createDeviceChannel } from "../channels/device/device-channel";
import { createVoiceRooms } from "../channels/voice/wire";
import { repairNote } from "../config/repair";
import { featureIndex, listFeatures } from "../agent/features";
import { skillIndex } from "../agent/skill-index";
import { topicIndex } from "../agent/topic-index";
import { skillLibraryRoot } from "../agent/skill-loop";
import { backfillLibraryUse, createLibraryRecorder } from "../agent/library-use";
import { refreshIndex, reindexFile } from "../agent/search-index";
import { traceArchiveOf } from "../ops/trace-note";
import { envSecretValues } from "../agent/memory";
import { createOverflowStore } from "../agent/overflow-store";
import { wakeAgendaLine } from "../ops/wake";
import { createStageLog } from "../ops/log";
import { createRecallCue } from "../coordinator/recall-cue";
import { pageCard } from "../channels/page/gateway";
import type { LlmRef, MindName } from "../agent/model-choice";
import { CONTROLLER_CHOICES } from "../config/model-lists";
import type { Base } from "./base";
import type { Main } from "./conversation";
import type { Jobs } from "./jobs";
import type { Tasks } from "./tasks";

type ModelRef = { provider: string; model: string };

/**
 * The model of the agent's own turns (`controller.strong`) must be in the controller catalog; else
 * one stage line and the turn falls back to the owner's `/model` choice, so a typo never breaks a
 * turn (r-judge-1). Known means in the registry the turn reads (`models`, filled at start from the
 * live list), not the provider catalog's fallback lookup, which also accepts built-in ids
 * (d-strongknown-1). `choice.mind` reads the mouth live at the start of each mouth turn (k-mouthpick-1).
 */
export function mindModels(
  controller: { strong?: LlmRef },
  known: (ref: ModelRef) => boolean,
  onStage: (stage: string, fields?: Record<string, unknown>) => void,
): { strong?: LlmRef } {
  const strongRef = controller.strong;
  const strong = strongRef === undefined || !known(strongRef) ? undefined : strongRef;
  if (strongRef !== undefined && strong === undefined) onStage("strong_model_unknown", { provider: strongRef.provider, model: strongRef.model });
  return { strong };
}

/**
 * The model of one mind of a conversation, read at the start of each turn. The mouth runs on
 * `controller.mouth` through `deps.mind` (the holder's live read, k-mouthpick-1);
 * `self` on `controller.strong`, and a brain turn of a
 * thread on the model its own file names in its `model:` header line (`threads/<name>.md`, k-thread-1), with
 * the thinking level of the brain's `/model` choice. Everything else, and a thread whose model is
 * not in the model registry the turn reads (one `thread_model_unknown` stage line, as
 * `strong_model_unknown`), runs on that choice. A bot's turn (k-bot-1) runs on its own file's `model:`
 * when the registry knows it (else one `bot_model_unknown` stage line) or else on the brain's choice
 * (owner: 「q7先用当前配置的默认模型」), at its `thinking:` level when it names one; a thread's own
 * `model:` line is not used in a bot's turn.
 */
export function controllerOf(deps: {
  choice(): LlmRef;
  /** The mouth's model, live from the holder (k-mouthpick-1). */
  mind(name: MindName): LlmRef;
  /** The agent's own turns' model: a fixed ref, or a live read per turn (k-models-control-1). */
  strong?: LlmRef | (() => LlmRef | undefined);
  known(ref: ModelRef): boolean;
  personaDir: string;
  /** A thread's name (`threads.nameOf`, k-spaceid-1); undefined for a fixed conversation. */
  nameOf(conv: Conv): string | undefined;
  onStage(stage: string, fields?: Record<string, unknown>): void;
}) {
  return (conv: Conv, mind: Mind, identity?: string): LlmRef => {
    if (identity !== undefined) {
      const choice = deps.choice();
      const bot = readBot(deps.personaDir, identity, deps.onStage);
      const thinking = bot?.thinking ?? choice.thinking;
      const ref = bot?.model;
      if (ref !== undefined && deps.known(ref)) return { ...ref, thinking };
      if (ref !== undefined) deps.onStage("bot_model_unknown", { bot: identity, provider: ref.provider, model: ref.model });
      return { ...choice, thinking };
    }
    if (mind === "mouth") return deps.mind("mouth");
    const strong = typeof deps.strong === "function" ? deps.strong() : deps.strong;
    if (conv === "self" && strong !== undefined) return strong;
    const thread = deps.nameOf(conv);
    const ref = thread === undefined ? undefined : readThread(deps.personaDir, thread)?.model;
    if (ref === undefined) return deps.choice();
    if (deps.known(ref)) return { ...ref, thinking: deps.choice().thinking };
    deps.onStage("thread_model_unknown", { thread, provider: ref.provider, model: ref.model });
    return deps.choice();
  };
}

export async function wireController(base: Base, tasks: Tasks, main: Main, jobs: Jobs) {
  const { logStage, env, geminiKey, models, choice, known, shared } = base;
  // k-models-control-1: `self`'s model is read per turn, so a switch needs no restart; an unknown one follows the controller.
  const strong = (): LlmRef | undefined => { const ref = choice.strong(); return ref !== undefined && known(ref) ? ref : undefined; };
  const { db, journal, threads, registry, real, controller, featuresDir, toolCatalog, personaDir, host } = tasks;
  const { conversation } = main;
  const { api, health } = jobs;
  // The live persona is plain Markdown the owner edits: `<root>/persona`, copied from the repo
  // template on first start, then loaded every turn under the fixed host prefix and the home card.
  // The health holder is built above, so the card reads it (s-home-1b); the channels are built after
  // it, so the first configure is the `await refreshPersona();` after them, not one here (d-cardfirst-1).
  const device = deviceOptions(env, homeDir());
  // The voice rooms are built here and started in wiring/start.ts: the sound, the card and the delivery ports read the object (d-nolater-1).
  const voiceRooms = createVoiceRooms();
  // k-boardtools-1: the device channel owns its wake, card, door, channel tools and board-tools bridge.
  const deviceChannel = device.device === undefined ? undefined : createDeviceChannel({ registry, home: homeDir(), timeZone: () => config.quietHours.timeZone, sound: () => voiceRooms.device?.sound(), homeRoot: config.workspace.root });
  // d-toolsready-1: the board's tools are asked when its link is ready, not when it joins the room.
  if (device.device !== undefined && deviceChannel !== undefined) device.device.onLinkReady = (name, ask) => deviceChannel.linkReady(name, ask);
  // The card's inputs, shared by the old conversation's persona and the controller turn's (k-coord-1).
  // The speech line reads the provider createTts reads for each sentence, so a /model Voice switch changes it (k-voicetag-1); the controller turn gives it only to a spoken turn, and the old path's card still ends with it (k-speechfacts-1).
  const cardDeps = { choice, config, health, speech: () => speechCardLine(config.providers.tts.provider, config.providers.tts.model),
    channels: () => [pageCard(() => voiceRooms.page?.port() !== undefined), ...toolCatalog.cards()] };
  const refreshPersona = await startPersona({ personaDir, conversation, ...cardDeps, logStage });
  const voiceStage = createStageLog("voice/voice-loop.ts");
  // k-libuse-1: the memory tools and `library_facts` reach the library use records through the recorder,
  // and the task log fills an empty table once, before any turn or task can write a row; the backfill never fails start-up (E3).
  host.library = createLibraryRecorder({ database: db.database, runDir: config.workspace.root, timeZone: config.quietHours.timeZone, convOf: (id) => threads.convOf(id) });
  await backfillLibraryUse(db.database, config.workspace.root, logStage);
  // k-ftssearch-1: the first index of the journal and the notes is built now, beside start-up, not in the first
  // memory_search; a failure is one stage line and the next search refreshes again.
  void refreshIndex(db.database, config.workspace.root, personaDir).then(
    (done) => logStage("search_index_ready", done),
    (error) => logStage("search_index_failed", { step: "start", message: error instanceof Error ? error.message : String(error) }),
  );
  const deferredLine = () => toolCatalog.deferredLine(() => conversation.deferredNames());
  const history = (nowMs: number) => readHistory(db.database, nowMs, config.quietHours.timeZone, config.workspace.root, (id) => real.deps.handles.get(id)?.live);
  // Speech and the one owner turn are built once; the page and Telegram take them as peers (d-peers-1).
  const speech = createSpeech(env, voiceStage, { recordingsDir: join(homeDir(), "stt-recordings") });
  // The coordinator (k-coord-1): a Telegram message is a stateless controller turn over the journal,
  // through intake; the page and the board keep the old conversation below.
  const personaLog = createStageLog("agent/persona.ts");
  // A save by another process (the CLI) reaches the live object only through this read (k-mouthswitch-1).
  const oneMind = (): boolean => { refreshLiveConfig(); return !persisted.controller.mouth.enabled; };
  const openQuestions = () => questionSnapshots(db.database);
  // k-turntrace-1: a brain turn's scrubbed tool trace under turns/, indexed at once, and the factual trace note to self.
  const traceStage = createStageLog("agent/turn-trace.ts");
  const trace = traceArchiveOf({ personaDir, label: threads.label, notifier: real.notifier, announce: (row) => controller.announce?.(row), onStage: traceStage,
    envValues: () => envSecretValues(env, shared.keys), reindex: (path) => reindexFile(db.database, config.workspace.root, path, traceStage, personaDir) });
  // k-toolrepair-1: oversized tool results and cleared in-turn results go whole to the run directory's overflow store.
  const overflow = createOverflowStore({ root: config.workspace.root, envValues: () => envSecretValues(env, shared.keys) });
  const controllerContext: ContextDeps = { journal, oneMind, system: (conv, identity) => buildInstructions(personaDir, personaLog, undefined, threads.nameOf(conv), identity),
      // The agent names a thread `thread:<name>` (k-spaceid-1): the list and every other conversation's line through `label`.
      threads: () => threads.list().map((thread) => threads.label(thread.conv)), label: threads.label, card: () => buildHomeCard(cardDeps).text, speech: cardDeps.speech,
      // The bots of a thread's `members:` line (k-bot-1), read at each turn.
      members: (conv) => { const thread = threads.nameOf(conv); return thread === undefined ? [] : membersOf(personaDir, thread); },
      // Brain-only daily notes window (d-recentnotes-1); a mouth turn skips reading it.
      memoryDir: join(personaDir, "memory"),
      tasksLine: tasksLineFrom(history, () => Date.now()), features: () => listFeatures(featuresDir),
      // The brain's bounded index (evo-a3); a mouth turn keeps the name-only `features` line above.
      featureIndex: () => featureIndex(featuresDir, envSecretValues(env, shared.keys)),
      // The brain's skill index beside it (k-skillindex-1).
      skillIndex: () => skillIndex(skillLibraryRoot(config.workspace.root)),
      topicIndex: () => topicIndex(join(personaDir, "memory")),
      // Out-of-window recall cues on brain owner turns (k-recall-cue-1): the existing index only, never a refresh here.
      recallCue: createRecallCue({ database: db.database, timeZone: config.quietHours.timeZone, envValues: () => envSecretValues(env, shared.keys), onStage: createStageLog("coordinator/recall-cue.ts") }),
      wakeAgenda: (conv) => (conv === "self" ? wakeAgendaLine(db.database, config.quietHours.timeZone) : Promise.resolve(undefined)),
      timeZone: config.quietHours.timeZone, now: () => Date.now(),
      deferredLine: (conv) => toolCatalog.deferredLine(async () => (await conversation.deferredNames()).filter((name) => isControllerTool(name, conv))) };
  const controllerModel = controllerOf({ choice: () => choice.controller(), mind: (name) => choice.mind(name), strong, known, personaDir, nameOf: threads.nameOf, onStage: logStage });
  // One store of loaded deferred tools, shared by the turn's tools and staged compaction's commit (k-compact-stage-1).
  const activeTools = createActiveToolStore();
  const controllerTurn = createController({
    context: controllerContext,
    tools: createToolRuntime({ registry, threads, rootDeferred: () => conversation.deferredNames(), createTask: api.createTask,
      openQuestions, activeTools, onReset: (conv) => staged.clear(conv),
      brain: { root: config.workspace.root, database: db.database, get executor() { return config.executor; }, envValues: () => envSecretValues(env, shared.keys) },
      // Tool batches run only while the owner's ptc.enabled is on, read live (k-wave4wire-1).
      ptc: { enabled: () => tasks.settings().ptc.enabled, envValues: () => envSecretValues(env, shared.keys) },
      overflow, onStage: createStageLog("controller/tool-runtime.ts") }),
    journal, controller: controllerModel, models,
    fallback: { ...CONTROLLER_CHOICES[0]! }, promptDir: homeDir(), trace, overflow, now: () => Date.now(), onStage: createStageLog("controller/turn.ts"),
    beforeBrainContext: (conv) => staged.maybeCommitBeforeTurn(conv), afterBrainTurn: (conv) => void staged.onTurnEnd(conv),
  });
  // Plan B's silent maintenance turn (d-compact-isolation-1): the same context and model, never `talk()`, two tools bound to its conversation.
  const compactTurn = createCompactTurn({ context: controllerContext, database: db.database, threads, controller: controllerModel, models,
    fallback: { ...CONTROLLER_CHOICES[0]! }, promptDir: homeDir(), envValues: () => envSecretValues(env, shared.keys), onStage: createStageLog("controller/compact-turn.ts"), peek: journal });
  // Staged hot-cache compaction (k-compact-stage-1): a candidate in memory after a turn, committed where the window moves anyway.
  const staged = createStagedCompactor({ database: db.database, journal, isBusy: (conv) => intake.isBusy(conv),
    generateCandidate: (conv, input, signal, maxThrough) => compactTurn.generateCandidate({ conv, input, signal, maxThrough }).then((result) => result.candidate),
    onCommitted: (conv) => activeTools.clear(conv), onStage: createStageLog("ops/staged-compact.ts") });
  // Bound once the idle compaction job exists (`voice-background.ts`, through `cancelThrough`).
  let cancelCompact: (conv: Conv) => void = () => {};
  const ownerTurns = createOwnerTurns({
    deferredLine, onOwnerTurn: refreshPersona,
    conversation: { submit: (text, options) => conversation.submit(text, options) },
    tasksLine: tasksLineFrom(history, () => Date.now()), timeZone: config.quietHours.timeZone, onStage: voiceStage,
    ...(configRepair === undefined ? {} : { repairNote: repairNote(configRepair) }),
  });
  // The model holder is built first and switches through the conversation built since (d-nolater-1).
  choice.attachController({
    apply: (next) => conversation.setModel({ provider: next.provider, modelId: next.model, thinking: next.thinking }),
    busy: () => conversation.busy(),
  });
  const intake = createIntake({ journal, oneMind, talk: controllerTurn.talk, openQuestions,
    // A bot the owner picked takes its turn only while the thread's members: line names it and its file is there (k-bot-1).
    isMember: (conv, name) => { const thread = threads.nameOf(conv); return thread !== undefined && membersOf(personaDir, thread).includes(name); },
    think: async (conv, seq, text, tone) => { await controller.announce?.(await real.notifier.enqueue({ id: thinkRowId(seq), taskId: `think:${seq}`, revision: 0, kind: "think", priority: 2, conv, text, ...(tone === undefined ? {} : { tone }) })); },
    judge: createBrainJudge({ database: db.database, geminiKey, model: () => {
      // A save by another process (the CLI) reaches the live object only through this read (k-toolthrow-1).
      refreshLiveConfig();
      return persisted.controller.judge.model;
    }, onStage: createStageLog("coordinator/brain-judge.ts") }),
    onOwnerInput: (conv) => { cancelCompact(conv); staged.cancelGeneration(conv); },
    onStage: createStageLog("coordinator/intake.ts") });
  return { device, deviceChannel, voiceRooms, refreshPersona, voiceStage, history, speech, intake, ownerTurns, oneMind, contextOf: controllerTurn.contextOf, talk: controllerTurn.talk,
    runCompactTurn: compactTurn.run, cancelCompactThrough: (cancel: (conv: Conv) => void) => { cancelCompact = cancel; } };
}

export type Turns = Awaited<ReturnType<typeof wireController>>;
