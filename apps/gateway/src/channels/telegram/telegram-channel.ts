// The Telegram channel wiring (s-tg-2 and s-tg-3, moved out of `run.ts` by s-tg-4): one module
// builds everything Telegram — the send client, the approval buttons and the long poll — so later
// Telegram slices extend this file, not `run.ts`. Without a token or an allowed chat there is no
// channel: `telegram` is undefined and start and stop do nothing.
//
// A private-chat topic is the address of a thread (k-tgtopic-1): the channel reads topic mode with
// `getMe` at start, routes each message by its topic (`telegram-topics.ts`, through the chat),
// gives the delivery a port for each thread's topic, and makes a thread's topic when it opens
// (k-tgopen-1), so the owner sees it whatever the thread's turn replies.
//
// Callers: `run.ts` (which passes `telegram` on to `createEscalation`, starts the poll after
// recovery and stops it on shutdown) and `test/m2-telegram-chat.test.ts`.

import type { TaskController } from "../../agent/tools";
import type { QuestionCard, Questions } from "../../agent/questions";
import type { ImageRefs } from "../../agent/image-refs";
import type { EnvKey } from "../../config";
import { config } from "../../config";
import type { VoiceNoteReply } from "../../config/schema";
import type { Intake } from "../../coordinator/intake";
import { isThread, type Conv, type Journal, type ThreadConv } from "../../coordinator/journal";
import type { Threads } from "../../coordinator/threads";
import type { Picked } from "../../coordinator/recover";
import type { DeliveryPort } from "../../coordinator/delivery";
import type { ProviderModels } from "../../config/provider-models";
import { decodeToPcm16k, encodeOggOpus } from "../../voice/ffmpeg-audio";
import type { Lang } from "../../voice/host-lines";
import type { Speech } from "../../voice/speech";
import type { History } from "../../agent/history";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Conversation } from "../../agent/conversation";
import type { Presence } from "../../reach/presence";
import { quietEnd } from "../../reach/quiet";
import { createTelegramChat } from "./telegram-chat";
import { createTelegramCommands } from "./telegram-commands";
import { createTelegramVerdicts } from "./telegram-verdicts";
import { createTaskCards } from "./telegram-cards";
import { createTelegram, parseAllowedChats, type SendTopic, type Telegram } from "./telegram";
import { createTopicPorts, createTopics, readTopicMode } from "./telegram-topics";
import { createTelegramApproval } from "./telegram-approval";
import { routeCallback } from "./telegram-callbacks";
import { createTelegramImage } from "./telegram-image";
import { createTelegramDocument } from "./telegram-document";
import { createModelPicker, taskLabel, type StageFacts } from "./telegram-model";
import { voicePairId, type ModelChoice } from "../../agent/model-choice";
import { createTelegramApi, type ApiResult } from "./telegram-api";
import { createTelegramPoll, type TelegramPoll } from "./telegram-poll";
import { createReplyModeMenu } from "./telegram-reply-mode";
import { createRoutineList } from "./telegram-routines";
import type { Routines } from "../../reach/routines";
import { createTaskButtons } from "./telegram-task-buttons";
import { createCommandButtons } from "./telegram-command-buttons";
import { subscribeAttentionChanged } from "../page/attention-events";
import { createTelegramQuestions } from "./telegram-questions";
import { createStopButtons } from "./telegram-stop";
import { createSessionCommands } from "./telegram-session";
import { createTelegramVoice } from "./telegram-voice";
import { AGENT_BUTTON_TAG, createTelegramTools, taskRootOf } from "./telegram-tools";
import { createSentLog, findSentReply } from "./telegram-sent";
import type { ChannelTools } from "../channel-tools";
import { telegramCard } from "./telegram-card";
import { createVoiceReply } from "./telegram-voice-reply";
import { COMMAND_MENU } from "./telegram-commands";
import type { ContextReading } from "./telegram-context";
import { t } from "../../i18n/catalog";
import { readCanary } from "../../ops/canary-state";
import { readVerifyStates } from "../../verify/run";

export type TelegramChannelDeps = {
  /** The env allowlist from `config.ts`: the token and the chat id are read here, nothing else. */
  env: Partial<Record<EnvKey, string>>;
  /** The env secret values a task detail's tool lines are scrubbed of (K12, k-tg-cards-1). */
  envValues?(): readonly string[];
  controller: TaskController;
  /** The coordinator's intake (k-coord-1): every Telegram message is its own turn on `telegram`, or on the thread of its topic (k-tgtopic-1). */
  intake: Pick<Intake, "owner" | "abort">;
  /** The agent's threads (k-thread-1): a topic opens one, a tool call names its own, the card lists them, and `openedThrough` hears one open (k-tgopen-1). */
  threads: Pick<Threads, "open" | "openedThrough" | "renamedThrough" | "convOf" | "list" | "keyOf" | "nameOf" | "label">;
  /** A text or file sent outside a turn reached the phone (k-coord-1): `run.ts` journals it in `conv`, the thread of its topic or `telegram`. */
  onSent?(full: string, source: string, messageIds: number[], task: string | undefined, conv: Conv): void;
  /** The speech service (d-peers-1): the voice note's STT and the voice reply's TTS. */
  speech: Speech;
  /**
   * A tap answered a request (s-tg-3): `run.ts` closes the page's spoken window on it, so this
   * channel never takes the page.
   */
  onApprovalAnswered(requestId: string): void;
  /** `.local/telegram-updates.json`: the last completed update ids, so a restart replays nothing. */
  seenPath: string;
  /** `readHistory`'s store: `/status` and `/tasks` read today's rows from it. */
  database: SqliteDatabase;
  /** The page's own reading: `/status` says whether it is open. */
  presence: Pick<Presence, "reading" | "onOwnerInput">;
  /** The old durable conversation: `/compact` acts on it (s-tg-11). */
  conversation: Pick<Conversation, "compact">;
  /** The coordinator's journal (k-coord-1): `/new` appends the Telegram conversation's `reset` row. */
  journal: Pick<Journal, "add">;
  /** The /context reading of a conversation (k-ctxview-1). */
  context?(conv: Conv): Promise<ContextReading>;
  /** Today's rows for the task cards (s-tg-7): `run.ts` passes `readHistory` over the database. */
  history(nowMs: number): Promise<History>;
  /** The three model layers (s-tg-12): `/model`'s picker and the /status line. */
  models: ModelChoice;
  catalog?: ProviderModels;
  /** Read-only configured stages and newest calls, refreshed for each /model redraw (k-modelview-1). */
  stages?: () => StageFacts;
  /**
   * The routines (s-routine-2): `/routines` lists the rows and its buttons enable, disable and
   * delete them. Absent, the command falls back to /help and an `rt:` tap is answered as expired.
   */
  routines?: Pick<Routines, "list" | "setEnabled" | "delete" | "describe">;
  /**
   * The question bridge (s-ask-2): its card is sent the moment a task asks, and a `ch:` tap is
   * the owner's choice. Absent, no card is sent and a `ch:` tap is answered as expired.
   */
  questions?: Pick<Questions, "pending" | "answer"> & {
    through(send: (card: QuestionCard) => Promise<boolean>): void;
  };
  /** Shared with ask_role; the durable conversation receives only the ref line. */
  imageRefs: ImageRefs;
  /**
   * The language of every fixed line the phone shows (s-i18n-tg): the owner's configured language.
   * The voice keeps its own rule (the language the owner last spoke), so this is never the spoken
   * one.
   */
  language: Lang;
  /** How a voice note is answered (k-tgreply-2); read per turn, so a saved change applies to the next reply. */
  voiceNoteReply(): VoiceNoteReply;
  /** The `/voicereply` menu's save: the gateway's own in-process write of `voiceNoteReply`. */
  saveVoiceNoteReply(mode: VoiceNoteReply): void;
  /** The agent's features directory: `telegram_send_file` checks a path against it when no task is named (k-chan-1). */
  featuresRoot?: string;
  /** Where the owner's files are saved (`<workspace>/downloads`); absent, a file gets the fixed line. */
  downloadsRoot?: string;
  /** Injected by a test: the fake Bot API's `http://127.0.0.1:<port>`. */
  baseUrl?: string;
  /** Injected by a test (s-tg-6): the voice note's decoder. */
  voice?: { decode(bytes: Uint8Array): Promise<Int16Array> };
  /** Mints a 10-minute single-use mobile sign-in URL for `/web` when `web.publicUrl` is set (k-webauth-1). */
  issueWebLink?(nextPath?: string): string | undefined;
  onStage(stage: string, fields?: Record<string, unknown>): void;
};

export type TelegramChannel = {
  /** The send client for `createEscalation`; undefined when the channel is not configured. */
  telegram: Telegram | undefined;
  /** Telegram's registration for the catalog (k-chan-1, d-nolater-2): its tools (none when not configured) and its card, which says "not configured" then. */
  tools: ChannelTools;
  lastPoll(): number | undefined;
  /** When the poll's wire last ANSWERED a getUpdates: undefined before the first answer or with
   * no channel (the home card reads this instead of guessing, s-home-1a). */
  lastSuccess(): number | undefined;
  /** Starts the long poll; call after recovery, so a replayed tap cannot answer a recovered request. */
  start(): void;
  stop(): Promise<void>;
  /** Answers a Telegram message recovered at start (k-coord-1) in its `topic` (k-tgtopic-1); nothing without a channel. */
  retake(seq: number, text: string, tag: string | undefined, topic?: number, picked?: Picked): Promise<void>;
  /**
   * Reads the topic table and the topic mode (`getMe`, bounded); called once at start and awaited,
   * before recovery and before the delivery starts, so a thread's pending result finds its port.
   */
  load(): Promise<void>;
  /** Every thread with a live topic (k-tgtopic-1); `[]` with no channel. */
  lives(): { conv: ThreadConv; topic: number }[];
  /** The delivery's port for a thread (`ports.thread`, k-tgtopic-1); none with no channel. */
  threadPort(conv: ThreadConv): DeliveryPort | undefined;
  /** The live topic of a task's thread, for the escalation's text (k-tgtopic-1). */
  taskTopic(taskId: string): Promise<SendTopic | undefined>;
};

/** How long the start waits for `getMe`'s topic mode before it reads topics off (k-tgtopic-1). */
const TOPIC_MODE_TIMEOUT_MS = 10_000;

export function startTelegramChannel(deps: TelegramChannelDeps): TelegramChannel {
  const { env, controller, speech, onStage, database, presence, conversation } = deps;
  /** The one language of the fixed lines; every module below reads it through this seam. */
  const language = (): Lang => deps.language;
  const token = env.TELEGRAM_BOT_TOKEN;
  const allowedChats = parseAllowedChats(env.TELEGRAM_CHAT_ID);
  const telegram = createTelegram({
    token,
    allowedChats,
    ...(deps.baseUrl === undefined ? {} : { baseUrl: deps.baseUrl }),
    ...(deps.onSent === undefined ? {} : { onSent: deps.onSent }),
    onStage,
  });
  if (telegram === undefined || token === undefined) {
    return {
      telegram: undefined,
      tools: { channel: "telegram", tools: () => [], card: () => telegramCard(undefined) },
      lastPoll: () => undefined,
      lastSuccess: () => undefined,
      start: () => {},
      stop: async () => {},
      retake: async () => {},
      load: async () => {},
      lives: () => [],
      threadPort: () => undefined,
      taskTopic: async () => undefined,
    };
  }
  const topics = createTopics({ database, threads: deps.threads });
  /** Topic mode as `getMe` said in `load()`; off before it, and off when it failed or timed out (k-tgtopic-1). */
  let topicsOn = false;
  const api = createTelegramApi({
    token,
    ...(deps.baseUrl === undefined ? {} : { baseUrl: deps.baseUrl }),
    onStage,
  });
  // The approval buttons (s-tg-3): a tap answers through the controller and the spoken window
  // hears it is gone.
  const approval = createTelegramApproval({
    api,
    controller,
    onAnswered: (requestId) => deps.onApprovalAnswered(requestId),
    language,
    now: () => Date.now(),
    onStage,
  });
  // The voice notes (s-tg-6): the note's bytes are fetched, decoded and transcribed, and the
  // transcript is an owner turn on its own channel.
  const voice = createTelegramVoice({
    api,
    telegram,
    language,
    decode: deps.voice?.decode ?? decodeToPcm16k,
    transcribe: speech.transcribe,
    onStage,
  });
  // The owner's pictures (s-tg-16): the picture's bytes are fetched into memory and handed to the
  // chat's in-memory ref store.
  const image = createTelegramImage({
    api,
    telegram,
    language,
    onStage,
  });
  // The owner's files: saved under the workspace, and the turn reads where.
  const document = deps.downloadsRoot === undefined ? undefined : createTelegramDocument({ api, dir: deps.downloadsRoot, onStage });
  // The voice note answered as a voice note (s-tg-10) and the voice tool (k-tgvoice-1).
  const voiceReply = createVoiceReply({
    telegram,
    api,
    chatId: allowedChats[0]!,
    tts: (text, signal) => speech.tts(text, signal),
    encode: encodeOggOpus,
    onStage,
  });
  const sentLog = createSentLog(database);
  // The turns (s-tg-4, s-tg-6, k-coord-1): each message is a turn of the `telegram` conversation
  // through intake, which never waits for the page; the reply is read as text on the phone.
  const chat = createTelegramChat({
    api,
    chatId: allowedChats[0]!,
    telegram,
    route: (topic) => topics.route(topic),
    turn: (conv, text, options) => deps.intake.owner(conv, text, options),
    recordSent: (messageIds, seq) => sentLog.record(messageIds, seq),
    replied: (messageId) => findSentReply(database, messageId),
    voice,
    image,
    imageRefs: deps.imageRefs,
    ...(document === undefined ? {} : { document }),
    voiceReply,
    voiceNoteReply: deps.voiceNoteReply,
    abort: (conv) => deps.intake.abort(conv),
    language,
    // The owner wrote: the moment is kept for the night rule (s-quiet-1).
    onOwnerInput: (atMs) => presence.onOwnerInput(atMs),
    // The commands (s-tg-5): answered by code, at once, never by the model.
    command: (name, messageId, arg, at) => commands.run(name, messageId, arg, at),
    onStage, streamPreview: true, ackReaction: true,
  });
  // The task buttons (s-tg-14): `/tasks` answers with a keyboard, and a tap reads the task's rows.
  const buttons = createTaskButtons({
    api,
    telegram,
    database,
    controller,
    history: deps.history,
    topic: (taskId) => topics.ofTask(taskId),
    now: () => Date.now(),
    timeZone: config.quietHours.timeZone,
    language,
    envValues: () => deps.envValues?.() ?? [],
    onStage,
  });
  // The question cards (s-ask-2): the task's own question goes to the phone at once, and a `ch:`
  // tap is the owner's choice. The bridge gets the card sender here; without a channel a question
  // waits for its clock and expires into a running task.
  const bridge = deps.questions;
  const questionCards =
    bridge === undefined
      ? undefined
      : createTelegramQuestions({
        database, chatId: allowedChats[0]!, now: () => Date.now(), api, telegram, questions: bridge,
        topic: (taskId) => topics.ofTask(taskId), language, onStage,
      });
  if (bridge !== undefined && questionCards !== undefined) bridge.through(questionCards.sendCard);
  // /new (k-coord-1) on the Telegram conversation and /compact (s-tg-11) on the old one; never on the executor.
  const session = createSessionCommands({
    conversation,
    journal: deps.journal,
    language,
    onStage,
  });
  const stopButtons = createStopButtons({ api, database, controller, now: () => Date.now(), language });
  const picker = createModelPicker({ api, choice: deps.models, catalog: deps.catalog, stages: deps.stages, controls: true, language, onStage });
  // `/routines` (s-routine-2): the rows with Enable, Disable and Delete; a tap is checked against
  // the row's own enabled value.
  const routineList = deps.routines === undefined
    ? undefined
    : createRoutineList({ api, routines: deps.routines, language, onStage, timeZone: config.quietHours.timeZone });
  // `/voicereply` (k-tgreply-2): the owner's menu for how a voice note is answered.
  const replyMode = createReplyModeMenu({
    api,
    current: deps.voiceNoteReply,
    save: deps.saveVoiceNoteReply,
    language,
    onStage,
  });
  const commands = createTelegramCommands({
    telegram,
    controller,
    history: deps.history,
    pageVisible: () => presence.reading().pageVisible,
    quietUntil: (nowMs) => quietEnd(nowMs, config.quietHours),
    stopReply: (conv) => chat.stopReply(conv),
    now: () => Date.now(),
    timeZone: config.quietHours.timeZone,
    language,
    models: () => ({ voice: voicePairId(deps.models.voice()), controller: deps.models.controller().model, task: taskLabel(deps.models, language()) }),
    canary: () => readCanary(),
    verify: () => readVerifyStates(),
    ...(deps.context === undefined ? {} : { context: deps.context }),
    nameOf: deps.threads.nameOf,
    statusControls: true,
    extra: {
      // The `/tasks` answer comes from the task buttons (s-tg-14), with its own keyboard.
      tasks: () => buttons.show(),
      new: (_arg, conv) => session.newSession(conv),
      compact: () => session.compact(),
      model: () => picker.show(),
      voicereply: () => replyMode.show(),
      ...(routineList === undefined ? {} : { routines: () => routineList.show() }),
      verdicts: createTelegramVerdicts({ database, language }),
      web: (_arg, conv) => {
        const spaceName = deps.threads.nameOf(conv);
        const nextPath = spaceName === undefined ? "/chat/" : `/chat/#thread:${encodeURIComponent(spaceName)}`;
        const url = deps.issueWebLink?.(nextPath);
        if (url === undefined) return t(language(), "telegram.web.disabled");
        return {
          text: t(language(), "telegram.web.link", { url }),
          disableLinkPreview: true,
          journalText: null,
        };
      },
    },
    onStage,
  });
  // `/status`'s Refresh, Tasks and Approvals (k-tg-cards-1); a tap in a topic answers in that topic.
  const commandButtons = createCommandButtons({
    api, status: () => commands.status(), language, onStage,
    run: (name, messageId, at) => commands.run(name, messageId, undefined, at),
    at: async (topic) => {
      if (topic === undefined) return { conv: "telegram" };
      const conv = await topics.route({ id: topic });
      return { conv, topic: { conv, id: topic } };
    },
  });
  // The task status cards (s-tg-7): one silent message per task, edited in place on a 15 s tick,
  // with Detail and Cancel while it lives (k-tg-cards-1). Silent, so quiet hours never hold them.
  const cards = createTaskCards({
    api, telegram, chatId: allowedChats[0]!, history: deps.history, topic: (taskId) => topics.ofTask(taskId),
    now: () => Date.now(), language, onStage, replyMarkup: (task) => buttons.cardMarkup(task), formatEntities: true,
  });
  // The delivery's port of each thread (k-tgtopic-1): into its topic. The topic is made when the
  // thread opens (k-tgopen-1) — the listener below starts the create — and a send that finds none
  // makes it first, so a failed or late create is retried by the thread's own first send.
  const topicPorts = createTopicPorts({
    topics,
    nameOf: deps.threads.nameOf,
    on: () => topicsOn,
    api,
    telegram,
    chatId: allowedChats[0]!,
    sent: sentLog,
    now: () => Date.now(),
    onStage,
    onRecordFailed: (error) => onStage("telegram_sent_record_failed", { message: error instanceof Error ? error.message : String(error) }),
  });
  // The thread index's one opened listener (k-tgopen-1): a thread the agent opens with `post_note`
  // gets its topic at once, whatever its turn replies. Given once, here, after the ports are built.
  deps.threads.openedThrough(topicPorts.open);
  // Its one renamed listener (k-spaceid-1): a space the owner renames on the page renames its live topic.
  deps.threads.renamedThrough(topicPorts.rename);
  let poll: TelegramPoll | undefined;
  // The callback router: `tk:` is the task buttons' (s-tg-14), `m:` the model picker's (s-tg-17),
  // `rt:` the routine list's (s-routine-2), `vr:` the voice-reply menu's (k-tgreply-2), `ch:` the question cards' (s-ask-2), `cmd:` /status's (k-tg-cards-1), `ag:` a button the
  // agent made (k-chan-1), every other tap is the approval's (an old `sr:` Revert is answered expired).
  const onCallback = routeCallback(
    {
      ap: approval.onCallback,
      m: picker.onCallback,
      tk: buttons.onCallback,
      cmd: commandButtons.onCallback,
      vr: replyMode.onCallback,
      ...(routineList === undefined ? {} : { rt: routineList.onCallback }),
      ...(questionCards === undefined ? {} : { ch: questionCards.onCallback }),
      st: stopButtons.onCallback,
      [AGENT_BUTTON_TAG]: chat.onTap,
    },
    approval.onCallback,
  );
  const tools: Omit<ChannelTools, "card"> = deps.featuresRoot === undefined
    ? { channel: "telegram", tools: () => [] }
    : createTelegramTools({
        api,
        chatId: allowedChats[0]!,
        telegram,
        voice: voiceReply,
        // The calling turn's conversation, per call (k-tgtopic-1): its thread's live topic, if any.
        topic: (conversationId) => {
          const conv = deps.threads.convOf(conversationId);
          const id = conv === undefined ? undefined : topics.live(conv);
          return conv === undefined || id === undefined || !isThread(conv) ? undefined : { conv, id };
        },
        taskRoot: taskRootOf(database),
        featuresRoot: deps.featuresRoot,
        ...(deps.onSent === undefined ? {} : { onSent: deps.onSent }),
      });
  let stopDismissing: (() => void) | undefined;
  return {
    telegram,
    tools: {
      ...tools,
      card: () => telegramCard({
        telegram,
        lastSuccess: () => poll?.lastSuccess(),
        topics: () => ({ on: topicsOn, threads: deps.threads.list().map((thread) => ({ label: deps.threads.label(thread.conv), ...(topics.topicOf(thread.conv) === undefined ? {} : { topic: topics.topicOf(thread.conv)! }) })), timeZone: config.quietHours.timeZone }),
      }),
    },
    lastPoll: () => poll?.lastPoll(),
    lastSuccess: () => poll?.lastSuccess(),
    start() {
      // The phone's command menu, once, after connect; a failure is one stage line and the channel
      // goes on (hermes logs and continues).
      void api.call("setMyCommands", { commands: COMMAND_MENU }).then((result) => {
        if (!result.ok) onStage("telegram_commands_failed", { reason: result.reason });
      });
      poll = createTelegramPoll({
        api,
        allowedChats,
        handlers: { onCallback, onMessage: chat.onMessage },
        seenPath: deps.seenPath,
        onStage,
      });
      poll.start();
      cards.start();
      // A question that ended while the gateway was down, and every one that ends from now on (evo-a2).
      void questionCards?.dismissClosed();
      stopDismissing = subscribeAttentionChanged(() => void questionCards?.dismissClosed());
    },
    async stop() {
      stopDismissing?.();
      cards.stop();
      await poll?.stop();
    },
    retake: (seq, text, tag, topic, picked) => chat.retake(seq, text, tag, topic, picked),
    async load() {
      await topics.load();
      // Topic mode, once and awaited (k-tgtopic-1): the delivery starts after this, so a thread's
      // pending result is never kept for want of a port. A call that times out is topics off.
      // `getMe` takes no payload: grammY reads its first argument as the abort signal, so `{}` there
      // fails every time and a signal cannot be passed beside it. The call is made with none, and the
      // wait is bounded by a timer instead.
      topicsOn = await readTopicMode({
        async call<T>(method: string): Promise<ApiResult<T>> {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const late = new Promise<ApiResult<T>>((resolve) => {
            timer = setTimeout(() => resolve({ ok: false, status: "network", reason: `${method} timed out` }), TOPIC_MODE_TIMEOUT_MS);
          });
          try {
            return await Promise.race([api.call<T>(method, undefined as never), late]);
          } finally {
            clearTimeout(timer);
          }
        },
      }, onStage);
    },
    lives: () => topics.lives(),
    threadPort: topicPorts.port,
    taskTopic: (taskId) => topics.ofTask(taskId),
  };
}
