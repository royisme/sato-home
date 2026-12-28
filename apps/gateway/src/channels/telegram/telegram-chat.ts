// The owner's side of a Telegram turn (s-tg-4, docs/telegram-design.md "Conversation over
// Telegram"): each message is answered at once by its own turn through the coordinator's intake
// (k-coord-1), which queues it behind the Telegram conversation's reply in arrival order; a page
// turn on its own conversation never holds it. The typing indicator covers the wait; each message
// of the reply is threaded on the owner's own message and sent in order; with `streamPreview` a
// segment shows as a throttled preview edited in place (`telegram-stream.ts`, k-tg-stream-1). The words
// before a tool call go out when the tool starts, not glued to what follows it (d-seg-1).
//
// A voice note (s-tg-6): the typing indicator, then the note's transcript
// (`channels/telegram/telegram-voice.ts`, which answers the owner itself only when there is none),
// then the turn. A note still being transcribed may reach intake after a text sent later,
// and is then answered after it (an accepted limit, k-coord-1).
//
// A picture (s-tg-16): the typing indicator, then the picture's bytes
// (`channels/telegram/telegram-image.ts`, which refuses a picture too big or of a type the model does not take
// and answers the owner itself when it does), then a text-only turn with a ref and its caption.
//
// A file (any other document, an audio file or a video; sent or forwarded): the typing indicator, then the file saved under
// the workspace (`channels/telegram/telegram-document.ts`), then a turn with its caption and one line
// that says where the file is, or why it was not saved.
//
// An album (several pictures or files with one `media_group_id`, k-tg-richtext-1) is held by
// `channels/telegram/telegram-media-group.ts` until it is complete, then answered as one turn with every
// caption, picture ref and saved file line, threaded on its first message.
//
// A command (s-tg-5, `channels/telegram/telegram-commands.ts`) is not a turn: a `/stop` must not wait
// behind the turn it stops, and a `/status` answers while a turn is still running (hermes
// intercepts a command before any model call).
//
// A voice-note turn's text reply is followed by the same reply as a voice note
// (`channels/telegram/telegram-voice-reply.ts`, s-tg-10). The owner's
// `voiceNoteReply` setting (k-tgreply-2, read once per voice-note turn) can instead keep the text
// back and answer with one voice note, or send the text only; a typed turn never reads it.
//
// Every turn's input starts with the owner's `message_id` (k-chan-1), so a Telegram tool can answer
// or react to it. A tap on a button the agent made (`telegram_send_message`, k-chan-1) is one owner
// turn too, with its own button tag: its input names the tapped label and message, and the reply
// is threaded on that message. A message recovered at start (`retake`) is answered the same way,
// threaded on the message id inside its text.
//
// A message in a private-chat topic (k-tgtopic-1) is a turn of that topic's thread: `route` reads the
// topic id alone, in arrival order, for a message, a tap on an agent's button and a recovered message
// alike; a message with no topic is main's (`telegram`). A message that only carries the topic's
// creation opens or binds the thread and starts no turn. Every send that answers a message in a topic
// (the replies, the typing action, the voice reply, a fixed line, a command's answer) goes into that
// topic. Each conversation has its own turns in flight, so a turn in a topic and one in main run at
// once (K6), and `/stop` stops only its own.
//
// A text is data (RULES): the turn goes to the conversation, never to `interceptFinal`, the oral
// approval window or `controller.answer`. Callers: `channels/telegram/telegram-channel.ts` and the tests.

import { telegramChannel, telegramMessageLine, telegramReplyLine, telegramTapInput } from "./telegram-tags";
import { imageRefLine, type ImageRefs, type RoleImage } from "../../agent/image-refs";
import type { Lang } from "../../voice/host-lines";
import { parseCommandCall } from "./telegram-commands";
import { withoutLinks } from "../../voice/speakable";
import type { VoiceNoteReply } from "../../config/schema";
import type { SendTopic, Telegram } from "./telegram";
import type { SentReply } from "./telegram-sent";
import type { createTelegramApi } from "./telegram-api";
import type { VoiceReplyResult } from "./telegram-voice-reply";
import { CHAT_LINES } from "./telegram-lines";
import { classifyTurnError } from "./telegram-error";
import type { TgCallback, TgMessage } from "./telegram-poll";
import type { Conv, ThreadConv } from "../../coordinator/journal";
import type { Picked } from "../../coordinator/recover";
import type { TgTopic } from "./telegram-topics";
import { albumInput, createMediaGroupBatcher, MEDIA_GROUP_DEBOUNCE_MS } from "./telegram-media-group";
import { createStreamSegment, startReactionAck } from "./telegram-stream";

/** The indicator lasts about 5 s; one refresh every 4 s keeps it alive (hermes refreshes at 2 s). */
const TYPING_INTERVAL_MS = 4000;

export type TelegramChatDeps = {
  api: Pick<ReturnType<typeof createTelegramApi>, "call">;
  chatId: number;
  telegram: Telegram;
  /**
   * Intake's `owner(conv, ...)` (k-coord-1): the turn's text as it arrives. `conv` is `telegram`, or the
   * thread of the message's topic (k-tgtopic-1). `tag` is the
   * channel's line before the owner's words (`telegramChannel(kind).tag`); `seq` is a recovered
   * message's own row, which is answered without writing a new one.
   */
  turn(conv: Conv, text: string, options: { onSegmentEnd: () => void; onAttemptFailed?(): void; tag?: string; spoken?: true; seq?: number; onSeq?(seq: number): void; replyTask?: string } & Picked): AsyncIterable<string>;
  /** Records sent reply message ids against the trigger `owner_said` row's seq (k-tgreplyto-1). */
  recordSent?(messageIds: number[], seq: number): Promise<void>;
  /** Looks up the journal seq and tasks of a bot-sent message the owner replied to (k-tgreplyto-1). */
  replied?(messageId: number): Promise<SentReply | undefined>;
  /** The thread of a topic (`topics.route`, k-tgtopic-1): read from the topic id only. */
  route(topic: TgTopic): Promise<ThreadConv>;
  /** The voice note's transcript (s-tg-6); it answers the owner itself when there is none. */
  voice: { transcribe(message: TgMessage, topic?: SendTopic): Promise<string | undefined> };
  /** The owner's picture (s-tg-16); it answers the owner itself when it refuses the picture. */
  image: { fetchImage(message: TgMessage, topic?: SendTopic): Promise<RoleImage | undefined> };
  imageRefs: ImageRefs;
  /** The owner's file; absent, a file gets the fixed line like a sticker. */
  document?: { save(message: TgMessage): Promise<string | undefined> };
  /** The text reply spoken as a voice note (s-tg-10); only a voice-note turn calls it. */
  voiceReply?: {
    send(reply: string, replyTo: number, topic?: SendTopic): Promise<void>;
    speak(text: string, replyTo?: number, topic?: SendTopic): Promise<VoiceReplyResult>;
  };
  /** How a voice note is answered (k-tgreply-2); absent means "text_and_voice". */
  voiceNoteReply?(): VoiceNoteReply;
  /** `intake.abort(conv)`: a `/stop` stops that conversation's turn in flight. */
  abort(conv: Conv): Promise<void>;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  /**
   * The owner wrote: the moment is kept, so a result they are waiting for can go to the phone at
   * night (s-quiet-1).
   */
  onOwnerInput(atMs: number): void;
  /** Epoch milliseconds; a test pins the clock. */
  now?(): number;
  /** One command answered by code (`createTelegramCommands().run`), outside the queue, in the conversation and topic it was sent in. */
  command(name: string, messageId: number, arg: string | undefined, at: { conv: Conv; topic?: SendTopic }): Promise<void>;
  /** The typing refresh's timer, injected so a test drives it without real time. */
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  /** How long an album stays open after its last item; absent, `MEDIA_GROUP_DEBOUNCE_MS`. */
  mediaGroupDelayMs?: number;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
  /** A text reply streams as a throttled preview edited in place (k-tg-stream-1); absent, each segment is one send. */
  streamPreview?: boolean;
  /** A 👀 reaction on the owner's message while its turn runs (k-tg-stream-1). */
  ackReaction?: boolean;
};

export type TelegramChat = {
  onMessage(message: TgMessage): void;
  /** A tap on a button the agent made (`ag:<row>:<col>`): answered at once, then one owner turn. */
  onTap(callback: TgCallback): Promise<void>;
  /**
   * The conversation's turn in flight is stopped: marked so it sends no reply and no error line,
   * and the turn is aborted. `false` when no turn of that conversation is running.
   */
  stopReply(conv: Conv): Promise<boolean>;
  /** An unanswered message recovered at start (k-coord-1): its row's seq, text and tag, answered as a turn in its `topic` (k-tgtopic-1) by what is left of its picks (`picked`, evo-0a). */
  retake(seq: number, text: string, tag: string | undefined, topic?: number, picked?: Picked): Promise<void>;
  /** Every answer in flight has ended. */
  idle(): Promise<void>;
};

/**
 * The message a recovered text is threaded on: its `[message_id N]` line, or the tapped message of a
 * button's input. It must not match a number in the owner's own words: both lines come first.
 */
const THREADED_ON = /\[message_id (\d+)\]|on message (\d+)/;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createTelegramChat(deps: TelegramChatDeps): TelegramChat {
  const { api, chatId, telegram, turn } = deps;
  const now = deps.now ?? (() => Date.now());
  const setTimer =
    deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms) as unknown);
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const onStage = deps.onStage;

  /**
   * The chat indicator (`typing`, or `record_voice` for a voice-only reply): sent at once, then every
   * interval until the caller stops it. A failed call is ignored — no retry — and at most one
   * `telegram_typing_failed` stage is recorded.
   */
  const startTyping = (action: "typing" | "record_voice", topic: SendTopic | undefined): (() => void) => {
    let stopped = false;
    let toldFailure = false;
    let handle: unknown;
    const send = () => {
      void api.call("sendChatAction", { chat_id: chatId, action, ...(topic === undefined ? {} : { message_thread_id: topic.id }) }).then((result) => {
        if (result.ok || toldFailure) return;
        toldFailure = true;
        onStage?.("telegram_typing_failed", { reason: result.reason });
      });
    };
    const tick = () => {
      if (stopped) return;
      send();
      handle = setTimer(tick, TYPING_INTERVAL_MS);
    };
    send();
    handle = setTimer(tick, TYPING_INTERVAL_MS);
    return () => {
      stopped = true;
      clearTimer(handle);
    };
  };

  /**
   * For each conversation, the answers whose turn has reached intake, in the order it did (intake
   * runs a text conversation's turns in that order), until the answer ends: `/stop` marks the oldest
   * whose turn is still running, which is the one intake runs now, so it sends nothing more; with
   * none running, the oldest still delivering its reply. A message still being transcribed is not here.
   */
  const inFlight = new Map<Conv, Set<{ stopped: boolean; turning: boolean; stop?(): void }>>();
  /** Every answer not ended yet, for `idle`. */
  const pending = new Set<Promise<void>>();
  const track = (work: Promise<void>): void => {
    pending.add(work);
    // `answer` catches its own failures; `idle` is where a rejection would surface.
    const done = () => void pending.delete(work);
    void work.then(done, done);
  };

  /**
   * One message answered: the turn, then the reply threaded on the owner's message. A tap's input is
   * `given` already, and so is a recovered message's, which carries its row's tag and `seq`.
   */
  async function answer(message: TgMessage, conv: Conv, topic: SendTopic | undefined, given?: { input: string; tag?: string; seq?: number; picked?: Picked }, album?: TgMessage[]): Promise<void> {
    const voice = message.voice;
    const image = message.image;
    const file = deps.document === undefined ? undefined : message.document;
    // Every send that answers a message in a topic goes into that topic (k-tgtopic-1).
    const inTopic = topic === undefined ? {} : { topic };
    if (given === undefined && voice === undefined && image === undefined && file === undefined && message.text === undefined) {
      await telegram.send(CHAT_LINES[deps.language()].textOnly, { replyTo: message.messageId, source: "chat", ...inTopic });
      return;
    }
    // How a voice note is answered is read once, here, so the indicator can follow it from the start
    // of the turn; a typed, tapped or picture turn never reads it (k-tgreply-2).
    const mode: VoiceNoteReply = voice === undefined ? "text_and_voice" : (deps.voiceNoteReply?.() ?? "text_and_voice");
    const voiceOnly = voice !== undefined && mode === "voice";
    // The indicator runs until the reply has been sent, so it outlives the turn itself.
    const stopTyping = startTyping(voiceOnly ? "record_voice" : "typing", topic);
    const state: { stopped: boolean; turning: boolean; stop?(): void } = { stopped: false, turning: false };
    let mine: Set<typeof state> | undefined;
    let clearReaction: (() => void) | undefined;
    let segment: ReturnType<typeof createStreamSegment> | undefined;
    try {
      let input: string | undefined;
      const kind = given !== undefined ? "given" : voice === undefined ? "text" : "voice";
      if (given !== undefined) {
        input = given.input;
      } else if (album !== undefined) {
        input = await albumInput(album, deps, topic);
      } else if (voice === undefined) {
        if (image === undefined && file === undefined) {
          input = message.text;
        } else if (image === undefined) {
          // The file saved under the workspace, or why not: one line of facts after the caption.
          input = [message.text, await deps.document!.save(message)].filter(Boolean).join("\n");
        } else {
          // The picture's bytes: fetched into memory, never a file (s-tg-16). The image module
          // answered the owner itself when it refused the picture.
          const picture = await deps.image.fetchImage(message, topic);
          if (picture === undefined) return;
          const ref = deps.imageRefs.put(picture);
          input = [message.text, imageRefLine(ref)].filter(Boolean).join("\n");
        }
      } else {
        // The note's transcript; the voice module answered the owner itself when there is none.
        input = await deps.voice.transcribe(message, topic);
      }
      if (input === undefined) return;
      let replied: SentReply | undefined;
      if (kind !== "given" && message.replyTo?.byBot === true && deps.replied !== undefined) {
        try {
          replied = await deps.replied(message.replyTo.messageId);
        } catch (error) {
          onStage?.("telegram_reply_lookup_failed", { message_id: message.replyTo.messageId, message: messageOf(error) });
        }
      }
      // The owner wrote or spoke: a result of this turn may go to the phone at night (s-quiet-1).
      deps.onOwnerInput(now());
      if (deps.ackReaction === true && kind !== "given") clearReaction = startReactionAck({ api, chatId, messageId: message.messageId, onStage });
      let triggerSeq = given?.seq;
      const recordReply = async (ids: number[]): Promise<void> => {
        if (triggerSeq === undefined || deps.recordSent === undefined) return;
        try {
          await deps.recordSent(ids, triggerSeq);
        } catch (error) {
          onStage?.("telegram_sent_record_failed", { seq: triggerSeq, message: messageOf(error) });
        }
      };
      let reply = "";
      /** The trimmed texts this turn sent, in order; the voice note reads them all (s-tg-10). */
      const segments: string[] = [];
      /** The sends in flight, chained so each starts after the one before it (d-seg-1). */
      let sending: Promise<void> = Promise.resolve();
      // A streamed segment waits for the one before it, so the phone sees the segments in order (k-tg-stream-1).
      const nextSegment = () => createStreamSegment({ api, chatId, telegram, replyTo: message.messageId, ...inTopic, now, setTimer, clearTimer, onStage, after: sending });
      segment = deps.streamPreview === true && !voiceOnly ? nextSegment() : undefined;
      state.stop = () => segment?.stop();
      const sendSegment = () => {
        const text = reply.trim();
        reply = "";
        if (state.stopped || text === "") return segment?.reset();
        segments.push(text);
        // Voice only keeps the segment: one note needs the whole reply (k-tgreply-2).
        if (voiceOnly) return;
        if (segment !== undefined) {
          const current = segment;
          sending = sending.then(async () => {
            const ids = await current.finish(text);
            if (ids.length > 0) await recordReply(ids);
          });
          segment = nextSegment();
          return;
        }
        sending = sending.then(async () => {
          const result = await telegram.send(text, { markdown: true, replyTo: message.messageId, ...inTopic });
          if (result.ok) await recordReply(result.messageIds);
        });
      };
      const header = [
        telegramMessageLine(message.messageId),
        ...(message.replyTo === undefined ? [] : [telegramReplyLine(message.replyTo, replied)]),
      ];
      const prefixed = kind === "given" ? input : `${header.join("\n")}\n${input}`;
      // The channel's tag before the owner's words: typed text or a transcribed voice note (k-chan-2).
      // A tap's input is its own tag, and a recovered message keeps the tag its row was written with.
      const tag = kind === "given" ? given?.tag : telegramChannel(kind, mode).tag;
      const seq = given?.seq;
      const replyTask = kind !== "given" && replied !== undefined && replied.tasks.length === 1 ? replied.tasks[0]!.id : undefined;
      state.turning = true;
      // From here intake holds the turn, in this order: `/stop` reads the set in it.
      mine = inFlight.get(conv) ?? new Set();
      mine.add(state);
      inFlight.set(conv, mine);
      const options = {
        onSegmentEnd: sendSegment,
        // A failed attempt's unsent text is not the agent's words; segments already handed to Telegram stay (k-agentloop-1).
        onAttemptFailed: () => { reply = ""; segment?.reset(); },
        onSeq: (next: number) => { triggerSeq = next; },
        ...(tag === undefined ? {} : { tag }),
        ...(seq === undefined ? {} : { seq }),
        ...given?.picked,
        ...(replyTask === undefined ? {} : { replyTask }),
        ...(voiceOnly ? { spoken: true as const } : {}),
      };
      for await (const delta of turn(conv, prefixed, options)) {
        reply += delta;
        segment?.push(delta);
      }
      state.turning = false;
      // The turn's end sends what no segment end carried; a stopped turn sends nothing more (d-seg-1).
      if (!state.stopped) sendSegment();
      await sending;
      // A stopped turn is silent: no empty-reply stage, no error line.
      if (state.stopped) return;
      if (segments.length === 0) {
        onStage?.("telegram_reply_empty");
        return;
      }
      if (voiceOnly) {
        // One voice note for the whole reply; the text goes whenever the note alone would lose words.
        const whole = segments.join("\n");
        const turnEndedAt = now();
        const spoken: VoiceReplyResult = (await deps.voiceReply?.speak(whole, message.messageId, topic))
          ?? { ok: false, reason: "no voice reply" };
        const ms = now() - turnEndedAt;
        if (state.stopped) return;
        const textSent = !spoken.ok || withoutLinks(whole) !== whole || whole.includes("```");
        if (textSent) {
          for (const text of segments) {
            // A /stop ends the delivery at the next segment; one already handed to Telegram stays.
            if (state.stopped) return;
            const result = await telegram.send(text, { markdown: true, replyTo: message.messageId, ...inTopic });
            if (result.ok) await recordReply(result.messageIds);
          }
          if (state.stopped) return;
        }
        onStage?.("telegram_voice_reply", {
          mode: "voice",
          ok: spoken.ok,
          ms,
          chars: whole.length,
          text_sent: textSent,
          ...(spoken.ok ? {} : { reason: spoken.reason }),
        });
      } else if (voice !== undefined && mode === "text_and_voice") {
        // A voice note is answered with a voice note after the text (s-tg-10); a typed turn is not.
        await deps.voiceReply?.send(segments.join("\n"), message.messageId, topic);
      }
    } catch (error) {
      if (state.stopped) return;
      onStage?.("telegram_turn_failed", { message: messageOf(error) });
      await telegram.send(classifyTurnError(error, deps.language()), { replyTo: message.messageId, source: "chat", ...inTopic });
    } finally {
      stopTyping();
      segment?.stop();
      clearReaction?.();
      mine?.delete(state);
      if (mine?.size === 0 && inFlight.get(conv) === mine) inFlight.delete(conv);
    }
  }

  /**
   * The routes of messages in a topic, chained, so the turns of one topic reach intake in the order
   * the messages arrived; a message with no topic needs no route and goes at once.
   */
  let routing: Promise<unknown> = Promise.resolve();
  /** Runs `work` in the message's conversation: main with no topic, else its topic's thread. A failed route is one stage line. */
  const routed = (message: TgMessage, work: (conv: Conv, topic: SendTopic | undefined) => Promise<void>): Promise<void> => {
    const topic = message.topic;
    if (topic === undefined) return work("telegram", undefined);
    const conv = routing.then(() => deps.route(topic));
    routing = conv.catch(() => undefined);
    return conv.then(
      (thread) => work(thread, { conv: thread, id: topic.id }),
      (error: unknown) => onStage?.("telegram_topic_failed", { topic: topic.id, message: messageOf(error) }),
    );
  };

  /** A complete album is one turn, in the conversation and topic of its first message. */
  const albums = createMediaGroupBatcher({
    onFlush: (messages) => track(routed(messages[0]!, (conv, topic) => answer(messages[0]!, conv, topic, undefined, messages))),
    delayMs: deps.mediaGroupDelayMs ?? MEDIA_GROUP_DEBOUNCE_MS,
    setTimer,
    clearTimer,
  });

  return {
    onMessage(message) {
      // The topic's creation only opens or binds its thread: no turn and no reply.
      if (message.topic?.created === true && message.text === undefined && message.voice === undefined && message.image === undefined) {
        void routed(message, async () => {});
        return;
      }
      const call = parseCommandCall(message.text ?? "");
      // A command goes out at once and is not a turn: it must not wait for the turn it stops.
      if (call !== undefined) {
        void routed(message, (conv, topic) => deps.command(call.name, message.messageId, call.arg, { conv, ...(topic === undefined ? {} : { topic }) }));
        return;
      }
      if (albums.push(message)) return;
      track(routed(message, (conv, topic) => answer(message, conv, topic)));
    },
    async onTap(callback) {
      // The spinner on the phone stops at once; the turn takes its place behind the reply in flight.
      void api.call("answerCallbackQuery", { callback_query_id: callback.id });
      const [, row, col] = callback.data.split(":");
      // The label is read from the tapped message's own keyboard: the button at that place carries this very data.
      const button = callback.keyboard?.[Number(row)]?.[Number(col)];
      const label = button?.callback_data === callback.data ? button.text : undefined;
      if (label === undefined) {
        onStage?.("telegram_tap_unknown", { message_id: callback.messageId });
        return;
      }
      // A tap in a topic is a turn of that topic's thread (k-tgtopic-1).
      const message: TgMessage = { chatId: callback.chatId, messageId: callback.messageId, text: undefined, ...(callback.topic === undefined ? {} : { topic: { id: callback.topic } }) };
      track(routed(message, (conv, topic) => answer(message, conv, topic, { input: telegramTapInput(label, callback.messageId) })));
    },
    async stopReply(conv) {
      const states = [...(inFlight.get(conv) ?? [])];
      const state = states.find((candidate) => candidate.turning) ?? states[0];
      if (state === undefined) return false;
      state.stopped = true;
      state.stop?.();
      await deps.abort(conv);
      return true;
    },
    async retake(seq, text, tag, topic, picked) {
      const found = THREADED_ON.exec(text);
      const messageId = Number(found?.[1] ?? found?.[2]);
      const message: TgMessage = { chatId, messageId, text: undefined, ...(topic === undefined ? {} : { topic: { id: topic } }) };
      const work = routed(message, (conv, sendTopic) => answer(message, conv, sendTopic, { input: text, seq, picked, ...(tag === undefined ? {} : { tag }) }));
      track(work);
      await work;
    },
    idle: async () => {
      while (pending.size > 0) await Promise.all(pending);
    },
  };
}