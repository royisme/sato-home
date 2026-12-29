// Startup stage 6 of `run.ts`: the voice loop and the Telegram channel (d-runsplit-1). It builds the channels the
// owner talks through. The escalation to the phone and the contact task are built after the delivery, in
// `delivery.ts` (d-nolater-1). Only `run.ts` imports it.

import { join } from "node:path";
import { config, persisted } from "../config";
import { messageOf, startVoiceLoop } from "../voice-loop";
import { refreshLiveConfig, saveConfig, homeDir } from "../config/store";
import { resolveKey } from "../config/env-store";
import { SEARCH_MODEL } from "../agent/web-tools";
import { promptCalls } from "../ops/prompt-record";
import { createBench } from "../ops/bench-run";
import { localStamp } from "../ops/wake";
import { probeBlock } from "../ops/provider-probes";
import { startTelegramChannel } from "../channels/telegram/telegram-channel";
import { createSentLog } from "../channels/telegram/telegram-sent";
import { telegramOwnerWords } from "../channels/telegram/telegram-tags";
import { SERVER_PORT } from "../channels/page/gateway";
import { createBotsDoor } from "../channels/page/bots";
import { createConversationsDoor } from "../channels/page/conversations";
import { createLibraryDoor } from "../channels/page/library";
import { createProvidersDoor } from "../channels/page/providers";
import { createPageFiles } from "../channels/page/page-files";
import { capabilitySummary } from "../channels/page/workdesk";
import { historyChars } from "../controller/context";
import { membersOf } from "../agent/persona";
import { skillLibraryRoot } from "../agent/skill-loop";
import { createInputDoor } from "../coordinator/input-door";
import { saidText } from "../coordinator/journal";
import { createStageLog } from "../ops/log";
import { saveTiming } from "../voice/timing-store";
import type { Base } from "./base";
import type { Main } from "./conversation";
import type { Jobs } from "./jobs";
import type { Tasks } from "./tasks";
import type { Turns } from "./controller";

/** The Telegram poll's seen-update ids, so a restart replays no old tap (s-tg-2). */
const TELEGRAM_SEEN = ".local/telegram-updates.json";

export function wireChannels(base: Base, tasks: Tasks, main: Main, jobs: Jobs, turns: Turns) {
  const { logStage, env, choice, catalog, known, secretValues } = base;
  const { db, journal, real, controller, imageRefs, featuresDir, toolCatalog, threads, personaDir, piModels, settings } =
    tasks;
  const { conversation } = main;
  const { health, quota, verify, reminders, routines } = jobs;
  const { device, deviceChannel, voiceStage, history, speech, intake, ownerTurns, contextOf, runCompactTurn, cancelCompactThrough } = turns;
  // The page's text door reads threads and `chat` from the same journal (k-pagechat-1, k-pagemain-1).
  // Telegram's strip of model-facing fact lines is passed in because channels are peers (d-pagetext-1).
  const conversations = createConversationsDoor({ intake, threads, journal, database: db.database, now: () => Date.now(), ownerWords: telegramOwnerWords,
    files: createPageFiles({ runDir: config.workspace.root, imageRefs, nameOf: threads.nameOf, onStage: createStageLog("channels/page/page-files.ts") }),
    // A thread's bots (k-bot-1): the list shows them, and a send may pick only them or the butler. Its file is found by its name (k-spaceid-1).
    members: (conv) => { const name = threads.nameOf(conv); return name === undefined ? [] : membersOf(personaDir, name); },
    // A space's rename (k-spaceid-1): its file in the persona directory, and one `self` input through the notifier.
    spaces: { personaDir, notifier: real.notifier, announce: (row) => controller.announce?.(row), onStage: createStageLog("channels/page/page-spaces.ts") },
  });
  // The model door already passes through the voice loop to the HTTP gateway.
  const modelDoor = {
    choice, catalog, defaultSearchModel: SEARCH_MODEL, hasKey: (key: string) => resolveKey(key) !== undefined,
    reviewer: () => settings().reviewer,
    bench: createBench({ database: db.database, models: base.models, promptDir: homeDir(), secretValues }),
  };
  const loop = startVoiceLoop({
    ...device, livekit: env,
    health: health === undefined ? undefined : () => health.report(),
    env, ownerTurns, speech, database: db.database, conversation, controller, contextOf, port: SERVER_PORT, label: threads.label,
    // Plan B silent compaction fallback (k-compactplanb-1): the isolated maintenance turn (d-compact-isolation-1) writes no
    // wake row and never runs `talk()`; intake's owner input cancels it through `cancelThrough`.
    compactTurn: {
      isBusy: (conv) => intake.isBusy(conv),
      runCompactTurn: (conv, input, signal) => runCompactTurn({ conv, input, signal }),
      cancelThrough: cancelCompactThrough,
    },
    ...(deviceChannel === undefined ? {} : { deviceDoor: deviceChannel.door }),
    // The input door (k-input-1, k-taps-1): a program on this Mac gives `self` one input through `/input`.
    inputDoor: createInputDoor({
      database: db.database,
      notifier: real.notifier, announce: (row) => controller.announce?.(row), now: () => Date.now(),
      timeZone: config.quietHours.timeZone, onStage: createStageLog("coordinator/input-door.ts"),
    }),
    conversations,
    // The owner's bot routes (k-botstore-1), beside the conversations door: they write the bot and thread files
    // through the one writer `memory_edit` uses, with the same key scan. k-chatmodel-1: a space's model and the
    // main session's are the brain's own switch (`/model` on Telegram), and the models the owner may pick are the
    // ones the registry knows.
    bots: createBotsDoor({
      personaDir, threads, known, models: () => choice.mindChoices(),
      controller: () => choice.controller(), switchController: (provider, model) => choice.switchController(provider, model),
      envValues: secretValues,
      now: () => Date.now(), onStage: createStageLog("channels/page/bots.ts"),
    }),
    // The owner's read-only library routes (k-libread-1): routines, memory files and skills, beside the bots door.
    library: createLibraryDoor({
      routines,
      threads,
      personaDir,
      skillRoot: skillLibraryRoot(config.workspace.root),
      timeZone: config.quietHours.timeZone,
    }),
    // The owner's provider routes (k-provstore-1): every write through the one writer of pi's models.json, by: "owner".
    // The brain's five provider tools (k-provtools-1) write through that same store as the agent (`wiring/tasks.ts`).
    providers: createProvidersDoor({
      store: piModels,
      keysPage: () => settings().keys.page,
      probe: (view, key, signal) => probeBlock(view, key, signal),
    }),
    // The page's questions door (evo-a2): its answer is the claim a Telegram tap makes, with `via: "page"`.
    questions: { database: db.database, questions: real.questions, now: () => Date.now() },
    // A task's read-only tool stream (k-execstream-1): summaries scrubbed of the owner's keys, read per request.
    taskStream: { database: db.database, envValues: secretValues, now: () => Date.now() },
    // A space's read-only files, diff and tasks (k-webui-artifact-1), confined to its folder and scrubbed of the owner's keys.
    workspace: { runDir: config.workspace.root, database: db.database, addressable: conversations.addressable,
      nameOf: threads.nameOf, envValues: secretValues },
    // The agent's named work across every conversation (k-artifacts-1).
    artifacts: { runDir: config.workspace.root, database: db.database, nameOf: threads.nameOf,
      envValues: secretValues },
    // The palette's read-only search and the owner-only capability status (k-webui-workdesk-1): facts, never a key or argv.
    workdesk: { runDir: config.workspace.root, personaDir, database: db.database, envValues: secretValues,
      capabilities: () => capabilitySummary(settings(), (key) => resolveKey(key) !== undefined) },
    models: modelDoor,
    doorTokenHome: homeDir(),
    webAuth: {
      bind: () => settings().web.bind,
      allowedHosts: () => settings().web.allowedHosts,
      publicUrl: () => settings().web.publicUrl,
      password: () => resolveKey("HOMEAGENT_WEB_PASSWORD"),
      onStage: createStageLog("channels/page/page-auth.ts"),
    },
    onStage: voiceStage, quota, verify,
    history, notes: main.notes,
    // One timing row per user turn (s-lat-1): the insert is never awaited by the turn, and a
    // failure is one stage line.
    saveTiming: (timing) => {
      void saveTiming(db.database, timing).catch((error) => logStage("timing_failed", { message: messageOf(error) }));
    },
    approvals: real.approvals, notifier: real.notifier, presence: real.presence, reminders, routines,
  });

  const sentLog = createSentLog(db.database);
  const telegramChannel = startTelegramChannel({
    env,
    controller: real.controller,
    envValues: secretValues,
    // The task's own questions (s-ask-2): the card the bridge sends and the `ch:` taps it takes.
    questions: real.questions,
    // The one fact that crosses the channels: a tap closes the page's spoken window on it (s-tg-3).
    speech, onApprovalAnswered: (requestId) => loop.oralApprovalGone(requestId),
    // Each message is its own turn through intake, and what the phone gets outside a turn is an `agent_said` row (k-coord-1)
    // of the conversation it landed in: a thread's topic, or `telegram` (k-tgtopic-1).
    intake, threads, onSent: (full, source, ids, task, conv) => void journal.add({ kind: "agent_said", conv, payload: { full, source } })
      .then((seq) => sentLog.record(ids, seq, task)).catch((error) => logStage("journal_failed", { message: messageOf(error) })),
    seenPath: TELEGRAM_SEEN,
    // The commands (s-tg-5): today's rows, the page's reading, and the turn a /stop aborts.
    database: db.database,
    presence: real.presence,
    conversation,
    journal,
    // The /context reading (k-ctxview-1): the newest turn's count, and the history window of the conversation's next brain turn (k-histmind-1).
    context: async (conv) => {
      const budget = historyChars(false);
      const [kept, pending] = await Promise.all([journal.history(conv, budget), journal.pending(conv)]);
      return {
        use: contextOf(conv),
        history: {
          lines: kept.filter((row) => row.kind !== "summary").length,
          chars: kept.reduce((sum, row) => sum + saidText(row).length, 0),
          budget,
          through: pending.through,
          pending: pending.lines,
        },
      };
    },
    models: choice,
    catalog,
    // The self reference is the one controllerOf runs; other configured stages read live (k-modelview-1).
    stages: () => {
      refreshLiveConfig();
      return {
        self: choice.strong(),
        reviewer: persisted.reviewer.models,
        search: `${settings().webSearch.engine} · ${settings().webSearch.model || SEARCH_MODEL}`,
        ...promptCalls(),
        time: (ms) => localStamp(ms, config.quietHours.timeZone).slice(-11),
        label: threads.label,
      };
    },
    // `/routines` and its buttons (s-routine-2): the channel reads the same rows the host job fires.
    routines,
    imageRefs, featuresRoot: featuresDir, downloadsRoot: join(config.workspace.root, "downloads"),
    // The language of every fixed line the phone shows (s-i18n-tg): the owner's own setting.
    language: config.language,
    // How a voice note is answered (k-tgreply-2): a function, so the owner's change applies to the next reply.
    voiceNoteReply: () => config.voiceNoteReply,
    // The `/voicereply` menu saves in this process, as `/model` does, so the getter sees it at once.
    saveVoiceNoteReply: (mode) => void saveConfig({ voiceNoteReply: mode }),
    // The task cards poll today's rows (s-tg-7) on the same history the page's Today sheet reads.
    history,
    issueWebLink: (nextPath) => loop.issueWebLink?.(nextPath),
    onStage: createStageLog("channels/telegram/telegram-channel.ts"),
  });
  // The health is built before the channel (the card needs it first), so the channel names its last poll to it (d-nolater-1).
  health?.watchTelegram(() => telegramChannel.lastPoll());
  // The catalog lists each channel's tools and card; the home card reads the cards from it (d-nolater-2).
  toolCatalog.installChannels(deviceChannel === undefined ? [telegramChannel.tools] : [telegramChannel.tools, deviceChannel.tools]);
  return { loop, sentLog, telegramChannel, conversations };
}

export type Channels = ReturnType<typeof wireChannels>;
