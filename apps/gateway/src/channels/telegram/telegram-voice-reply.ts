// A voice note is answered with text plus a voice note (s-tg-10, docs/telegram-design.md "Voice",
// owner decision T5): the text went first so the owner can read at once, and this module sends the
// same reply spoken. The TTS (raw PCM16 mono 16 kHz, `voice/tts.ts`) is collected whole, encoded to
// Ogg Opus by ffmpeg (`voice/ffmpeg-audio.ts`) and sent as a voice note threaded on the owner's
// note — in memory, never a file. A reply over the length limit gets no voice note and no TTS
// call. A failure is one stage line: the text reply already went.
//
// The voice synthesis and sending also backs the agent's Telegram voice note tool via `speak` (k-tgvoice-1).
// A voice reply is never an approval (RULES): nothing here reaches the approval surface.
// Callers: `channels/telegram/telegram-chat.ts` (through `channels/telegram/telegram-channel.ts`), `telegram-tools.ts`, and the tests.

import { speakable } from "../../voice/speakable";
import type { SendTopic, Telegram } from "./telegram";
import type { createTelegramApi } from "./telegram-api";

/** A reply longer than this is read, not spoken. */
export const VOICE_REPLY_MAX_CHARS = 600;

/** TTS may take this long for the whole reply. */
const TTS_TIMEOUT_MS = 30_000;

/** PCM16 mono 16 kHz is 2 bytes a sample, 16000 samples a second. */
const PCM_BYTES_PER_SECOND = 32_000;

export type VoiceReplyDeps = {
  telegram: Telegram;
  api: Pick<ReturnType<typeof createTelegramApi>, "call">;
  chatId: number;
  /** `VoiceLoop.tts`: raw PCM16 mono 16 kHz chunks. */
  tts(text: string, signal: AbortSignal): AsyncIterable<Uint8Array>;
  /** `encodeOggOpus`. */
  encode(pcm: Uint8Array): Promise<Uint8Array>;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export type VoiceReplyResult =
  | { ok: true; messageId: number }
  | { ok: false; reason: string };

/** `topic` is the thread's private-chat topic the note goes into (k-tgtopic-1); absent, the chat outside every topic. */
export type VoiceReply = {
  speak(text: string, replyTo?: number, topic?: SendTopic): Promise<VoiceReplyResult>;
  send(reply: string, replyTo: number, topic?: SendTopic): Promise<void>;
};

export function createVoiceReply(deps: VoiceReplyDeps): VoiceReply {
  const { telegram, api, chatId, onStage } = deps;
  const speak = async (text: string, replyTo?: number, topic?: SendTopic): Promise<VoiceReplyResult> => {
    if (text.length > VOICE_REPLY_MAX_CHARS) {
      return { ok: false, reason: `the text is over ${VOICE_REPLY_MAX_CHARS} characters` };
    }
    // The text message went as written; the voice note says only what is speakable.
    const spoken = speakable(text);
    if (spoken === "") {
      return { ok: false, reason: "nothing in the text can be spoken" };
    }
    // The indicator is a courtesy: a failed call is ignored.
    await api.call("sendChatAction", { chat_id: chatId, action: "record_voice", ...(topic === undefined ? {} : { message_thread_id: topic.id }) }).catch(() => undefined);
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of deps.tts(spoken, AbortSignal.timeout(TTS_TIMEOUT_MS))) chunks.push(chunk);
      const pcm = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        pcm.set(chunk, offset);
        offset += chunk.length;
      }
      const bytes = await deps.encode(pcm);
      // Not silent: it answers the owner's own message.
      const sent = await telegram.sendFile(
        "voice",
        { name: "reply.ogg", bytes, type: "audio/ogg" },
        {
          ...(replyTo === undefined ? {} : { replyTo }),
          ...(topic === undefined ? {} : { topic }),
          durationS: Math.round(pcm.length / PCM_BYTES_PER_SECOND),
        },
      );
      if (!sent.ok) return { ok: false, reason: sent.reason };
      return { ok: true, messageId: sent.messageIds[0]! };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  };
  return {
    speak,
    async send(reply, replyTo, topic) {
      const result = await speak(reply, replyTo, topic);
      if (result.ok) return;
      if (result.reason === `the text is over ${VOICE_REPLY_MAX_CHARS} characters`) {
        onStage?.("telegram_voice_reply_skipped", { reason: "too_long" });
        return;
      }
      if (result.reason === "nothing in the text can be spoken") return;
      onStage?.("telegram_voice_reply_failed", { message: result.reason });
    },
  };
}
