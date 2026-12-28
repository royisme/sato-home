// `/voicereply` (k-tgreply-2): the owner's Telegram menu for how a voice note is answered. A tap
// saves the choice in the gateway's own process, so the next voice note sees it at once. Taps reach
// here only from the owner's chat (the poll drops every other chat and sender).
//
// Callers: `channels/telegram/telegram-channel.ts` (the command in `extra` and the `vr` callback route).

import type { VoiceNoteReply } from "../../config/schema";
import type { Lang } from "../../voice/host-lines";
import type { createTelegramApi } from "./telegram-api";
import { REPLY_MODE_LINES } from "./telegram-lines";
import type { TgCallback } from "./telegram-poll";

type CommandAnswer = { text: string; replyMarkup?: object };

/** The three modes in menu order, each with its `callback_data`. */
const MODES: { mode: VoiceNoteReply; data: string }[] = [
  { mode: "text_and_voice", data: "vr:b" },
  { mode: "voice", data: "vr:v" },
  { mode: "text", data: "vr:t" },
];

export type ReplyModeDeps = {
  api: Pick<ReturnType<typeof createTelegramApi>, "call">;
  current(): VoiceNoteReply;
  save(mode: VoiceNoteReply): void;
  language(): Lang;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export function createReplyModeMenu(deps: ReplyModeDeps): {
  show(): Promise<CommandAnswer>;
  onCallback(cb: TgCallback): Promise<void>;
} {
  const { api } = deps;

  const answerQuery = (id: string, text: string): Promise<unknown> =>
    api.call("answerCallbackQuery", { callback_query_id: id, text });

  const editTo = (cb: TgCallback, answer: CommandAnswer): Promise<unknown> =>
    api.call("editMessageText", {
      chat_id: cb.chatId,
      message_id: cb.messageId,
      text: answer.text,
      reply_markup: answer.replyMarkup ?? { inline_keyboard: [] },
    });

  async function show(): Promise<CommandAnswer> {
    const lines = REPLY_MODE_LINES[deps.language()];
    const current = deps.current();
    return {
      text: `${lines.header.replace("{label}", lines.labels[current])}\n${lines.note}`,
      replyMarkup: {
        inline_keyboard: [
          ...MODES.map(({ mode, data }) => [
            { text: `${mode === current ? "✓ " : ""}${lines.labels[mode]}`, callback_data: data },
          ]),
          [{ text: lines.cancel, callback_data: "vr:x" }],
        ],
      },
    };
  }

  async function onCallback(cb: TgCallback): Promise<void> {
    const lines = REPLY_MODE_LINES[deps.language()];
    if (cb.data === "vr:x") {
      await editTo(cb, { text: lines.closed });
      return;
    }
    const tapped = MODES.find((entry) => entry.data === cb.data)?.mode;
    if (tapped === undefined) {
      await answerQuery(cb.id, lines.expired);
      return;
    }
    if (tapped === deps.current()) {
      await answerQuery(cb.id, lines.same);
      return;
    }
    deps.save(tapped);
    await editTo(cb, await show());
    deps.onStage?.("telegram_reply_mode", { mode: tapped });
    await answerQuery(cb.id, lines.set.replace("{label}", lines.labels[tapped]));
  }

  return { show, onCallback };
}
