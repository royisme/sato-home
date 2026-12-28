// One in-place edit of a host card with its entities (k-tg-cards-1): `editMessageText` with the
// entities, the same text plain once when Telegram refuses them (400), and "message is not
// modified" read as success. The task cards, the detail's Refresh and `/status`'s Refresh share it.
// Seam a test replaces: the api (the fake Bot API server).

import type { MessageEntity } from "grammy/types";
import type { ApiResult } from "./telegram-api";

type EditApi = { call<T>(method: string, params: object): Promise<ApiResult<T>> };

export type EditParams = { chat_id: number; message_id: number; text: string; reply_markup?: object };

/** Hermes counts this 400 as success (adapter.py:3916-3917): the message already shows the text. */
export const NOT_MODIFIED = "message is not modified";
/** The 400 of a message the owner deleted; a plain retry cannot help it. */
export const NOT_FOUND = "message to edit not found";

/** `unchanged` is true when the message already showed this text and keyboard. */
export async function editFormatted(
  api: EditApi,
  params: EditParams,
  entities: readonly MessageEntity[],
  onStage?: (stage: string, fields?: Record<string, unknown>) => void,
): Promise<{ ok: true; unchanged: boolean } | { ok: false; status: number | "network"; reason: string }> {
  let result = await api.call("editMessageText", entities.length === 0 ? params : { ...params, entities });
  if (!result.ok && result.status === 400 && entities.length > 0
    && !result.reason.includes(NOT_MODIFIED) && !result.reason.includes(NOT_FOUND)) {
    onStage?.("telegram_format_fallback", { reason: "telegram_400" });
    result = await api.call("editMessageText", params);
  }
  if (result.ok) return { ok: true, unchanged: false };
  if (result.status === 400 && result.reason.includes(NOT_MODIFIED)) return { ok: true, unchanged: true };
  return { ok: false, status: result.status, reason: result.reason };
}
