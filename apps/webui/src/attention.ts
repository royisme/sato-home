// What waits for the owner, arranged for the page (k-pageview-1), from the attention route: the requests
// that belong to one room, and the waiting group for what no listed room shows (k-webui-shell-1). A `question` is
// answered by typing in its room (`agent/tasks.ts`), never by allow or deny, so it is its own group.
//
// Callers: `WaitingGroup.tsx` for the sidebar's waiting group, `Sidebar.tsx` for a row's line, `Room.tsx` and `RoomCards.tsx` for a
// room's activity and cards. A test calls the functions with a fixed `Attention`.
import type { AskingRequest, Attention, WaitingTask } from "./api";

/** One item of the waiting group. */
export type WaitingItem =
  | { kind: "approval"; request: AskingRequest }
  | { kind: "question"; request: AskingRequest }
  | { kind: "task"; task: WaitingTask };

/** The kind of a request that is answered by typing, not by a decision. */
const QUESTION = "question";

/**
 * The waiting group: approvals (every request whose kind is not `question`), then questions, then
 * the tasks in `needs_attention`, each group in the route's order, which is oldest first. A request of a
 * listed thread is not here: its row says so and its room has the card. No room has a card for a task.
 */
export function waitingItems(attention: Attention, listed: readonly string[]): WaitingItem[] {
  const inRooms = new Set(listed.flatMap((conv) => forRoom(attention, conv)));
  const requests = attention.requests.filter((request) => !inRooms.has(request));
  return [
    ...requests
      .filter((request) => request.kind !== QUESTION)
      .map((request): WaitingItem => ({ kind: "approval", request })),
    ...requests
      .filter((request) => request.kind === QUESTION)
      .map((request): WaitingItem => ({ kind: "question", request })),
    ...attention.tasks.map((task): WaitingItem => ({ kind: "task", task })),
  ];
}

/** The requests of one thread, for the cards in its room; the main `chat` room also surfaces proactive `self` proposals. */
export function forRoom(attention: Attention, conv: string): AskingRequest[] {
  return attention.requests.filter((request) => request.conv === conv || (conv === "chat" && request.conv === "self"));
}

/** How many items of the waiting group belong to one thread. */
export function waitingCount(attention: Attention, conv: string): number {
  return forRoom(attention, conv).length + attention.tasks.filter((task) => task.conv === conv).length;
}
