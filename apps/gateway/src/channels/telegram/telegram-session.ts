// `/new` and `/compact` (s-tg-11): the owner's two buttons on a conversation. Neither touches the
// executor: no task is cancelled, aborted or steered here.
//
// /new starts the conversation it was sent in over (k-coord-1): one `reset` row in the coordinator's
// journal, so that conversation's next turn's history starts after it; sent in a topic, it is the
// topic's thread that starts over (k-tgtopic-1); the page's old conversation is not
// touched. It costs no model call: every turn reads the running tasks from the store anyway.
// /compact is the old conversation's rotation, forced now (it moves with step C). Neither reads the
// speech cap: a command is typed, and the cap stops speech only (d-cap-1).
//
// Caller: `channels/telegram/telegram-channel.ts`, through the `extra` map of `telegram-commands.ts`.

import type { Conversation } from "../../agent/conversation";
import type { Conv, Journal } from "../../coordinator/journal";
import type { Lang } from "../../voice/host-lines";
import { SESSION_LINES } from "./telegram-lines";

export type SessionCommandsDeps = {
  conversation: Pick<Conversation, "compact">;
  /** The coordinator's journal: /new appends the Telegram conversation's `reset` row. */
  journal: Pick<Journal, "add">;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export function createSessionCommands(deps: SessionCommandsDeps): {
  newSession(conv?: Conv): Promise<string>;
  compact(): Promise<string>;
} {
  const lines = () => SESSION_LINES[deps.language()];

  async function newSession(conv: Conv = "telegram"): Promise<string> {
    await deps.journal.add({ kind: "reset", conv, payload: {} });
    deps.onStage?.("telegram_new_session");
    return lines().newStarted;
  }

  async function compact(): Promise<string> {
    const { outcome, beforeTokens, afterTokens } = await deps.conversation.compact();
    deps.onStage?.("telegram_compact", { outcome, before: beforeTokens, after: afterTokens });
    if (outcome === "rotated") return lines().compacted(beforeTokens, afterTokens);
    if (outcome === "busy") return lines().busy;
    if (outcome === "fresh") return lines().fresh;
    if (outcome === "off") return lines().off;
    return lines().failed;
  }

  return { newSession, compact };
}
