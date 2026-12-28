// Telegram's model-facing turn facts (k-chan-2), owned by the channel and called by
// `telegram-chat.ts`, and the strip of those facts that leaves the owner's own words, which the page's
// door gets through `wiring/channels.ts` (d-pagetext-1). Pure text builders; tests pin the exact text
// without transport or a model.
import type { OwnerChannel } from "../../agent/conversation-prompts";
import type { VoiceNoteReply } from "../../config/schema";
import type { TgReplyTo } from "./telegram-poll";
import type { SentReply } from "./telegram-sent";
import { VOICE_REPLY_MAX_CHARS } from "./telegram-voice-reply";

/** Maximum characters of the replied-to message's text included in `[reply_to]` (k-tgreplyto-1). */
export const REPLY_TEXT_CUT = 300;

/** The first line of a Telegram text turn: the reply is read as text, not spoken (s-tg-4). */
export const TELEGRAM_TAG = "[telegram] The owner typed this on the phone; your reply is read as text.";

/** The first line of a Telegram voice-note turn in `text_and_voice` mode (s-tg-6, k-tgreply-2): STT transcribed the note; the reply goes as text plus a voice note. */
export const TELEGRAM_VOICE_TAG =
  `[telegram voice note] The owner said this in a voice note on the phone (transcribed by speech-to-text); your reply is sent as text, and the host also sends it as a voice note when it is at most ${VOICE_REPLY_MAX_CHARS} characters.`;

/** The first line of a Telegram voice-note turn in `text` mode (k-tgreply-2): no voice note is sent. */
export const TELEGRAM_VOICE_TEXT_TAG =
  `[telegram voice note] The owner said this in a voice note on the phone (transcribed by speech-to-text); your reply is sent as text.`;

/** The first line of a Telegram voice-note turn in `voice` mode (k-tgreply-2): one voice note, text in the cases `telegram-chat.ts` spells below. */
export const TELEGRAM_VOICE_ONLY_TAG =
  `[telegram voice note] The owner said this in a voice note on the phone (transcribed by speech-to-text); your reply is sent as one voice note when it is at most ${VOICE_REPLY_MAX_CHARS} characters. It is sent as text instead when it is longer or the voice note fails, and as text as well when it holds a link or a code block.`;

/** The whole input of an agent-made button tap (k-chan-1): the owner typed nothing. */
export const telegramTapInput = (label: string, messageId: number) =>
  `[telegram button] The owner tapped the button "${label}" on message ${messageId} on the phone; your reply is read as text.`;

/** The owner's own message, so a Telegram tool can answer or react to it (k-chan-1). */
export const telegramMessageLine = (messageId: number) => `[message_id ${messageId}]`;

/**
 * The reply fact line placed directly after `[message_id N]` when the owner replied to a message
 * (k-tgreplyto-1): three forms (by bot + recorded, by bot + unrecorded, by owner).
 */
export function telegramReplyLine(reply: TgReplyTo, found?: SentReply): string {
  const text = !reply.text ? "(no text)" : JSON.stringify(reply.text.slice(0, REPLY_TEXT_CUT));
  if (!reply.byBot) return `[reply_to] The owner replied to their own message ${reply.messageId}: ${text}`;
  if (found === undefined) return `[reply_to] The owner replied to message ${reply.messageId} sent in this chat: ${text}`;
  const meta = [`line #${found.seq}`, ...found.tasks.map((task) => `task ${task.id} "${task.title}"`)].join("; ");
  return `[reply_to] The owner replied to message ${reply.messageId} sent in this chat (${meta}): ${text}`;
}

/** The page shows the owner's own words with it; the model still reads the row whole (d-pagetext-1). */
export function telegramOwnerWords(text: string): string {
  const [first, ...rest] = text.split("\n");
  // The whole first line in `telegramMessageLine`'s form, an integer id: `[message_id x]` (not an integer) and a line that merely holds `[message_id 5]` inside other words must not match.
  if (!/^\[message_id \d+\]$/.test(first)) return text;
  // A reply line is one line (its quoted text is `JSON.stringify`'d), so `startsWith` finds the whole of it.
  if (rest[0]?.startsWith("[reply_to] ")) rest.shift();
  return rest.join("\n");
}

/** A tap already carries its whole tag in the input; text and voice supply a separate tag. A voice note's tag follows the reply mode (d-tgvoicetag-1). */
export function telegramChannel(kind: "text" | "voice" | "tap", mode: VoiceNoteReply = "text_and_voice"): OwnerChannel {
  if (kind === "tap") return { name: "telegram" };
  const tag = kind === "text" ? TELEGRAM_TAG : mode === "voice" ? TELEGRAM_VOICE_ONLY_TAG : mode === "text" ? TELEGRAM_VOICE_TEXT_TAG : TELEGRAM_VOICE_TAG;
  return { name: "telegram", tag };
}
