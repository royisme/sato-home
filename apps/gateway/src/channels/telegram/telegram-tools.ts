// Telegram's tools in the tool catalog (k-chan-1): the first `ChannelTools`. The agent decides when
// and what; this module decides the safety. Every call goes to the owner's chat only (`chat_id` is
// forced), a file passes `checkDeliverable` against the task's directory or the features root, and
// a button exists only through `telegram_send_message`, whose callback data the host makes
// (`ag:<row>:<col>`), so the model can never put an approval or task callback behind a button. The
// transport methods the host's own poll and menu use are refused.
//
// A tool called by a thread's turn whose topic lives sends into that topic, and what it sent is
// journaled in that thread (k-tgtopic-1). The conversation is read per call from the call's own
// `conversationId`, so turns in main and in a topic at once share no field.
//
// A tap on such a button comes back as an owner turn: `channels/telegram/telegram-chat.ts` (`onTap`), routed by
// the tag in `channels/telegram/telegram-channel.ts`. Callers: `channels/telegram/telegram-channel.ts` (built when the token
// and the chat id resolve) and the tests.

import { join } from "node:path";
import { defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, bool, int, map, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { checkDeliverable } from "../../agent/deliverables";
import type { ChannelTools } from "../channel-tools";
import type { Conv } from "../../coordinator/journal";
import type { SendTopic, Telegram } from "./telegram";
import type { ApiResult } from "./telegram-api";
import { formatMarkdown, type FormattedText } from "./telegram-format";
import { VOICE_REPLY_MAX_CHARS, type VoiceReply } from "./telegram-voice-reply";

/** The callback tag of a button the agent made: `ag:<row>:<col>`; the label is read back from the tapped message. */
export const AGENT_BUTTON_TAG = "ag";

/** Keys `telegram_call_api` refuses in `params`: another chat, a business or inline target, or a keyboard. */
const REFUSED_KEYS = ["from_chat_id", "business_connection_id", "inline_message_id", "reply_markup"] as const;

/** The host's own transport: its poll, its webhook state, its session and its command menu. */
const TRANSPORT_METHODS = ["getupdates", "setwebhook", "deletewebhook", "logout", "close", "setmycommands", "deletemycommands"];

/** A Bot API method name: letters only, so it is one URL path segment. */
const METHOD = /^[A-Za-z]{1,64}$/;

const RESULT_CAP = 4000;

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

export type TelegramToolsDeps = {
  api: { call<T>(method: string, params: object): Promise<ApiResult<T>> };
  /** The owner's chat (`TELEGRAM_CHAT_ID`'s first id): the only chat any tool writes to. */
  chatId: number;
  telegram: Pick<Telegram, "sendFile">;
  /** Speech synthesis and voice note delivery to the owner's chat (k-tgvoice-1). */
  voice: Pick<VoiceReply, "speak">;
  /** The live topic of the calling turn's thread (`threads.convOf`, then `topics.live`; k-tgtopic-1); undefined in main or with no live topic. */
  topic(conversationId: ConversationId): SendTopic | undefined;
  /** The directory of a task's files (the directory it ran in), or undefined for an unknown task. */
  taskRoot(taskId: string): Promise<string | undefined>;
  /** The root a file is checked against when no task is named: the agent's features directory. */
  featuresRoot: string;
  /**
   * A message or voice note a tool sent through the Bot API directly (k-coord-1): told like a send
   * client's `onSent`, so the history of `conv` (the thread of its topic, or `telegram`) holds it. A
   * file goes through the client.
   */
  onSent?(full: string, source: string, messageIds: number[], task: string | undefined, conv: Conv): void;
};

/** A task's directory, resolved as `agent/deliverables.ts` `namedFiles` resolves the executor's `FILE:` lines. */
export const taskRootOf = (database: SqliteDatabase) => async (taskId: string): Promise<string | undefined> => {
  const task = await database.get<{ worktree_path: string | null }>(
    "SELECT worktree_path FROM ha_tasks WHERE id = ?",
    taskId,
  );
  return task?.worktree_path ?? undefined;
};

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

const refusedBy = (result: ApiResult<unknown> & { ok: false }) => text(`Telegram refused: ${result.reason}`);

/** The answer of a call whose result is a message: its `message_id`, or the Bot API error. */
const messageAnswer = (result: ApiResult<{ message_id?: number }>, verb: string) =>
  result.ok ? text(`${verb}, message_id ${result.result.message_id ?? "unknown"}.`) : refusedBy(result);

const PARSE_MODE = opt(oneOf(["HTML", "MarkdownV2"] as const, { description: "Telegram formatting of the text; plain text when absent." }));

/** Why `telegram_call_api` will not send these params, or undefined when it will. */
export function refusedParams(method: string, params: Record<string, unknown>): string | undefined {
  if (!METHOD.test(method)) return `"${method}" is not a Bot API method name.`;
  if (TRANSPORT_METHODS.includes(method.toLowerCase())) return `${method} belongs to the host's own connection.`;
  const key = REFUSED_KEYS.find((name) => Object.hasOwn(params, name));
  if (key !== undefined) return `params.${key} is not accepted here.`;
  const reply = params.reply_parameters;
  if (typeof reply === "object" && reply !== null && Object.hasOwn(reply, "chat_id")) return "params.reply_parameters.chat_id is not accepted here.";
  return undefined;
}

export function createTelegramTools(deps: TelegramToolsDeps): Omit<ChannelTools, "card"> {
  const { api, chatId, telegram } = deps;
  const tools = (): ToolRegistration[] => [
    defineTool({
      name: "telegram_send_message",
      description:
        "Sends a message to the owner's Telegram chat and returns its message_id, or the Bot API error. Each label in `buttons` becomes an inline button, one inner list per row; a tap on one reaches you as an owner turn that names the label and the message. Not available in self.",
      parameters: obj({
        text: str(),
        parse_mode: PARSE_MODE,
        reply_to_message_id: opt(int({ description: "A message in the owner's chat this one replies to." })),
        buttons: opt(arr(arr(str()), { description: "Button labels, one inner list per row." })),
        markdown: opt(bool({ description: "Render Markdown as Telegram entities with automatic plain-text fallback on 400. Ignored if parse_mode is set." })),
      }),
      replay: "unsafe",
      execute: async (input: { text: string; parse_mode?: "HTML" | "MarkdownV2"; reply_to_message_id?: number; buttons?: string[][]; markdown?: boolean }, call) => {
        const keyboard = input.buttons?.filter((row) => row.length > 0);
        const topic = deps.topic(call.conversationId);
        // Markdown goes as entities (k-tg-richtext-1); a text the formatter cannot read goes plain.
        let formatted: FormattedText | undefined;
        if (input.markdown === true && input.parse_mode === undefined) {
          try {
            formatted = formatMarkdown(input.text);
          } catch {
            formatted = undefined;
          }
        }
        const send = (body: { text: string; entities?: FormattedText["entities"] }) => api.call<{ message_id: number }>("sendMessage", {
          chat_id: chatId,
          ...(topic === undefined ? {} : { message_thread_id: topic.id }),
          ...body,
          ...(input.parse_mode === undefined ? {} : { parse_mode: input.parse_mode }),
          ...(input.reply_to_message_id === undefined
            ? {}
            : { reply_parameters: { message_id: input.reply_to_message_id, allow_sending_without_reply: true } }),
          ...(keyboard === undefined || keyboard.length === 0
            ? {}
            : {
                reply_markup: {
                  inline_keyboard: keyboard.map((row, r) =>
                    row.map((label, c) => ({ text: label, callback_data: `${AGENT_BUTTON_TAG}:${r}:${c}` })),
                  ),
                },
              }),
        });
        const entities = formatted === undefined || formatted.entities.length === 0 ? undefined : formatted.entities;
        let result = await send(formatted === undefined ? { text: input.text } : { text: formatted.text, ...(entities === undefined ? {} : { entities }) });
        // Telegram refused the entities (a 400): the same message once more as the plain text.
        if (!result.ok && result.status === 400 && entities !== undefined) result = await send({ text: input.text });
        if (result.ok) deps.onSent?.(input.text, "telegram_send_message", [result.result.message_id], undefined, topic?.conv ?? "telegram");
        return messageAnswer(result, "Sent");
      },
    }),
    defineTool({
      name: "telegram_send_file",
      description:
        "Sends a file to the owner's Telegram chat as a photo or a document and returns its message_id. `path` is relative to the task's directory when `task_id` is given, else to your features directory. A path outside that directory, a secret-looking file or one over 20 MB is not sent, and the answer says why. Not available in self.",
      parameters: obj({ path: str(), task_id: opt(str()), caption: opt(str()) }),
      replay: "unsafe",
      execute: async (input: { path: string; task_id?: string; caption?: string }, call) => {
        const root = input.task_id === undefined ? deps.featuresRoot : await deps.taskRoot(input.task_id);
        if (root === undefined) return text(`No directory for task "${input.task_id}"; nothing was sent.`);
        const checked = checkDeliverable(root, input.path);
        if ("refused" in checked) return text(`Not sent: ${checked.refused}.`);
        const bytes = await Bun.file(join(root, checked.path)).bytes();
        const extension = checked.name.split(".").pop()?.toLowerCase() ?? "";
        const topic = deps.topic(call.conversationId);
        const sent = await telegram.sendFile(
          checked.as,
          { name: checked.name, bytes, type: MIME[extension] ?? "application/octet-stream" },
          {
            ...(input.caption === undefined ? {} : { caption: input.caption }),
            ...(input.task_id === undefined ? {} : { task: input.task_id }),
            ...(topic === undefined ? {} : { topic }),
            source: "telegram_send_file",
          },
        );
        return sent.ok ? text(`Sent, message_id ${sent.messageIds[0]}.`) : text(`Telegram refused: ${sent.reason}`);
      },
    }),
    defineTool({
      name: "telegram_react",
      description: "Sets an emoji reaction on a message in the owner's Telegram chat. Not available in self.",
      parameters: obj({ message_id: int(), emoji: str() }),
      replay: "unsafe",
      execute: async (input: { message_id: number; emoji: string }) => {
        const result = await api.call<boolean>("setMessageReaction", {
          chat_id: chatId,
          message_id: input.message_id,
          reaction: [{ type: "emoji", emoji: input.emoji }],
        });
        return result.ok ? text(`Reacted on message_id ${input.message_id}.`) : refusedBy(result);
      },
    }),
    defineTool({
      name: "telegram_edit_message",
      description: "Replaces the text of a message in the owner's Telegram chat; returns its message_id, or the Bot API error. Not available in self.",
      parameters: obj({ message_id: int(), text: str(), parse_mode: PARSE_MODE }),
      replay: "unsafe",
      execute: async (input: { message_id: number; text: string; parse_mode?: "HTML" | "MarkdownV2" }) => {
        const result = await api.call<{ message_id?: number } | true>("editMessageText", {
          chat_id: chatId,
          message_id: input.message_id,
          text: input.text,
          ...(input.parse_mode === undefined ? {} : { parse_mode: input.parse_mode }),
        });
        return result.ok ? text(`Edited, message_id ${input.message_id}.`) : refusedBy(result);
      },
    }),
    defineTool({
      name: "telegram_delete_message",
      description: "Deletes a message in the owner's Telegram chat. Not available in self.",
      parameters: obj({ message_id: int() }),
      replay: "unsafe",
      execute: async (input: { message_id: number }) => {
        const result = await api.call<boolean>("deleteMessage", { chat_id: chatId, message_id: input.message_id });
        return result.ok ? text(`Deleted message_id ${input.message_id}.`) : refusedBy(result);
      },
    }),
    defineTool({
      name: "telegram_call_api",
      description:
        "Calls any other Telegram Bot API method (for example sendPoll, pinChatMessage, sendLocation) in the owner's chat and returns its JSON result, or the Bot API error. `chat_id` is always the owner's chat. Buttons (`reply_markup`), another chat (`from_chat_id`, `reply_parameters.chat_id`), `business_connection_id`, `inline_message_id` and the host's own connection methods (getUpdates, webhooks, logOut, close, the command menu) are refused. Not available in self.",
      parameters: obj({ method: str(), params: opt(map(unknown())) }),
      replay: "unsafe",
      execute: async (input: { method: string; params?: Record<string, unknown> }) => {
        const params = input.params ?? {};
        const refused = refusedParams(input.method, params);
        if (refused !== undefined) return text(`Not sent: ${refused}`);
        const result = await api.call<unknown>(input.method, { ...params, chat_id: chatId });
        if (!result.ok) return refusedBy(result);
        const json = JSON.stringify(result.result) ?? "null";
        return text(json.length > RESULT_CAP ? `${json.slice(0, RESULT_CAP)}... (cut)` : json);
      },
    }),
    defineTool({
      name: "telegram_send_voice",
      description:
        `Speaks \`text\` with the host's speech synthesis and sends it to the owner's Telegram chat as a voice note; returns its message_id, or why it was not sent. \`text\` is at most ${VOICE_REPLY_MAX_CHARS} characters, and only what can be spoken is spoken: links, code and markup are left out. Not available in self.`,
      parameters: obj({
        text: str(),
        reply_to_message_id: opt(int({ description: "A message in the owner's chat this one replies to." })),
      }),
      replay: "unsafe",
      execute: async (input: { text: string; reply_to_message_id?: number }, call) => {
        const topic = deps.topic(call.conversationId);
        const result = await deps.voice.speak(input.text, input.reply_to_message_id, topic);
        if (result.ok) {
          deps.onSent?.(input.text, "telegram_speak", [result.messageId], undefined, topic?.conv ?? "telegram");
          return text(`Sent, message_id ${result.messageId}.`);
        }
        const reason = result.reason.replace(/\.*$/, "");
        return text(`Not sent: ${reason}.`);
      },
    }),
  ];
  return {
    channel: "telegram",
    tools,
  };
}