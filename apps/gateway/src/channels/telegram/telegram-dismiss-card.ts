// A decided card leaves the chat (s-card-1), and so does a card whose tap was refused as stale
// or expired (s-card-3): the owner taps a button on an old card, the toast says expired, and the
// dead card disappears instead of lingering with live-looking buttons. In both cases the toast
// confirms first, and the tapped message is deleted so the card does not linger in the chat.
// Telegram refuses to delete a message older than 48 h (or one that is already gone), so the
// caller's fallback — today's edit, which the handlers already had — runs instead and no dead
// button stays on the phone. The task progress card never goes through here: it stays and shows
// the result.
//
// Callers: `channels/telegram/telegram-approval.ts`, `channels/telegram/telegram-questions.ts` and `channels/telegram/telegram-stop.ts`.

import type { ApiResult, createTelegramApi } from "./telegram-api";
import type { TgCallback } from "./telegram-poll";

/** A reason that says the message is not there (or already has no buttons): nothing is left to dismiss. */
export const GONE = /message is not modified|message to (edit|delete) not found|message not found/i;

/**
 * Delete the tapped message; when Telegram refuses (too old, or already gone), run the caller's
 * fallback edit so the card at least loses its buttons. True when the card is gone from the chat:
 * the delete worked, or the edit did, or Telegram said the message does not exist. False leaves a
 * live-looking keyboard, so the caller must not record the card as closed (evo-review-fixes).
 */
export async function dismissCard(
  api: Pick<ReturnType<typeof createTelegramApi>, "call">,
  cb: TgCallback,
  fallback: () => Promise<ApiResult<unknown>>,
): Promise<boolean> {
  const deleted = await api.call("deleteMessage", { chat_id: cb.chatId, message_id: cb.messageId });
  if (deleted.ok) return true;
  const edited = await fallback();
  return edited.ok || GONE.test(edited.reason) || GONE.test(deleted.reason);
}
