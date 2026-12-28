// The texts the host writes into the conversation: an owner turn as the model reads it, a task
// report batch, and the rotation's handoff request.
//
// Called by `conversation.ts` (`submit`, `announce`, the handoff turn).
import type { Notification } from "../types";

/** The internal turn that writes the handoff; its reply is never returned to the caller. */
export const HANDOFF_INPUT =
  "[handoff] In under 1200 characters, in the language the owner used, write a handoff for yourself: what the owner is working on, open questions, decisions made. No task ids, no secrets.";

/** The channel an owner turn came in on, and its own line before the owner's words (k-chan-2). */
export type OwnerChannel = { name: string; tag?: string };

export const userInput = (text: string, heard: string | undefined, channel?: OwnerChannel, tasks?: string) => {
  const body = heard === undefined ? text : `[${heard}]\n${text}`;
  const tag = channel?.tag;
  const tagged = tag === undefined ? body : `${tag}\n${body}`;
  return tasks === undefined ? tagged : `${tasks}\n${tagged}`;
};

/**
 * The line every turn carries in place of the old features line (k-chan-1): the names of the
 * tools not offered yet (`agent.deferred`). It names no tool for loading them: the mouth reads
 * the same line and has no tools (d-mouthsearch-1). A fact with no steps; undefined when
 * nothing is deferred.
 */
export const deferredLine = (names: readonly string[]): string | undefined =>
  names.length === 0 ? undefined : `Tools not loaded yet: ${names.join(", ")}.`;

export const reportInput = (batch: Notification[]) =>
  [
    "[task report] The host is delivering these task results to the owner now; your reply is spoken aloud to the owner at the Mac. These lines are all the host knows about them. An approval in this list is asked by the host in its own words, and the owner answers it with 可以 or 不行. A question in this list is answered by the owner on the phone.",
    ...batch.map((item) => {
      // A question's own words and its options never reach the model: the host speaks the
      // question's line (s-ask-3), and the owner answers it on the phone.
      if (item.kind === "question") {
        const asked = item.requestId === undefined ? "" : `, request_id=${item.requestId}`;
        return `- question, task ${item.taskId}, revision ${item.revision}${asked}: the owner answers this on the phone`;
      }
      const request = item.kind === "approval_needed" && item.requestId !== undefined;
      const id = request ? `, request_id=${item.requestId}` : "";
      return `- ${item.kind}, task ${item.taskId}, revision ${item.revision}${id}: ${item.text}`;
    }),
  ].join("\n");
