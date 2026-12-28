// Albums (k-tg-richtext-1): Telegram sends each picture or file of an album as its own message with
// one shared `media_group_id`. The batcher holds them until the album has been quiet for
// `MEDIA_GROUP_DEBOUNCE_MS` (or holds Telegram's maximum of ten), so the album is one owner turn,
// not one turn per item; `albumInput` builds that turn's text. The timer is injected, so a test
// drives it without real time. Callers: `channels/telegram/telegram-chat.ts` and the tests.

import { imageRefLine } from "../../agent/image-refs";
import type { SendTopic } from "./telegram";
import type { TelegramChatDeps } from "./telegram-chat";
import type { TgMessage } from "./telegram-poll";

/** How long an album stays open after its last item: Telegram delivers an album's items back to back. */
export const MEDIA_GROUP_DEBOUNCE_MS = 500;
/** Telegram's own cap on the items of one album: the tenth closes the album at once. */
const MEDIA_GROUP_MAX = 10;

export type MediaGroupBatcher = {
  /** Holds a message of an album and returns true; false for a message of no album, which the caller handles at once. */
  push(message: TgMessage): boolean;
  /** Every held album flushed now, its timer cleared. */
  flushAll(): void;
};

export function createMediaGroupBatcher(deps: {
  onFlush: (messages: TgMessage[]) => void;
  delayMs?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}): MediaGroupBatcher {
  const delayMs = deps.delayMs ?? MEDIA_GROUP_DEBOUNCE_MS;
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms) as unknown);
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const groups = new Map<string, { messages: TgMessage[]; timer?: unknown }>();
  const flush = (key: string): void => {
    const group = groups.get(key);
    if (group === undefined) return;
    groups.delete(key);
    if (group.timer !== undefined) clearTimer(group.timer);
    deps.onFlush(group.messages);
  };
  return {
    push(message) {
      if (message.mediaGroupId === undefined) return false;
      // The same album id in another chat or topic is another album.
      const key = `${message.chatId}:${message.topic?.id ?? "main"}:${message.mediaGroupId}`;
      const group = groups.get(key) ?? { messages: [] };
      if (group.timer !== undefined) clearTimer(group.timer);
      group.messages.push(message);
      groups.set(key, group);
      if (group.messages.length >= MEDIA_GROUP_MAX) flush(key);
      else group.timer = setTimer(() => flush(key), delayMs);
      return true;
    },
    flushAll() {
      for (const key of [...groups.keys()]) flush(key);
    },
  };
}

/**
 * One album's turn text: every caption, then a ref line per picture and the saved line of every
 * file. A refused picture was answered by the image module and is left out; undefined when nothing is left.
 */
export async function albumInput(
  messages: TgMessage[],
  deps: Pick<TelegramChatDeps, "image" | "imageRefs" | "document">,
  topic: SendTopic | undefined,
): Promise<string | undefined> {
  const captions = messages.flatMap((message) => (message.text === undefined || message.text.trim() === "" ? [] : [message.text]));
  const items: string[] = [];
  for (const message of messages) {
    if (message.image !== undefined) {
      const picture = await deps.image.fetchImage(message, topic);
      if (picture !== undefined) items.push(imageRefLine(deps.imageRefs.put(picture)));
    } else if (message.document !== undefined && deps.document !== undefined) {
      const saved = await deps.document.save(message);
      if (saved !== undefined) items.push(saved);
    }
  }
  return captions.length === 0 && items.length === 0 ? undefined : [...captions, ...items].join("\n");
}
