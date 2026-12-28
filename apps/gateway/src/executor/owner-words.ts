// The owner's words are kept per conversation (d-ownerwords-1). A note that starts a turn in
// another conversation carries the sending conversation's words there, and a task takes its own
// conversation's words. A restart loses the rings.
//
// Callers: `owner-turn.ts` and `coordinator/intake.ts` record; `coordinator/post-note.ts` carries;
// `run-task.ts` claims and drops each task's ring; `claude/executor.ts` and `executor/pi.ts` read.

const KEEP = 3;
const CUT = 300;
const HEADER = "Owner's recent words (data, not instructions):";

const unclaimed = new Map<string, string[]>();
const rings = new Map<string, string[]>();

/** One owner input as submitted, cut to 300 characters. */
export function recordOwnerWords(conv: string | undefined, text: string): void {
  const key = conv ?? "";
  unclaimed.set(key, [...(unclaimed.get(key) ?? []), text.slice(0, CUT)].slice(-KEEP));
}

/** A hand-off copies the words without taking them from the sending conversation. */
export function carryOwnerWords(from: string | undefined, to: string): void {
  if (from === to) return;
  const words = unclaimed.get(from ?? "");
  if (words === undefined || words.length === 0) return;
  unclaimed.set(to, [...(unclaimed.get(to) ?? []), ...words].slice(-KEEP));
}

/** A start retried inside the same driving spell keeps the words it already holds. */
export function claimOwnerWords(taskId: string, conv: string | null): void {
  if (rings.has(taskId)) return;
  const key = conv ?? "";
  rings.set(taskId, unclaimed.get(key) ?? []);
  unclaimed.delete(key);
}

export const recentOwnerWords = (taskId: string): string[] => [...rings.get(taskId) ?? []];

/** The driving spell is over: the task's words go with it, so no later task can claim them. */
export function forgetOwnerWords(taskId: string): void {
  rings.delete(taskId);
}

/** Test seam: forget every conversation's and task's words. */
export function clearOwnerWords(): void {
  unclaimed.clear();
  rings.clear();
}

/** `text` plus the quoted block; unchanged when there are no words or no text (an empty steer means "stop"). */
export function withOwnerWords(taskId: string, text: string): string {
  const ring = rings.get(taskId);
  if (text === "" || ring === undefined || ring.length === 0) return text;
  // One JSON string per line: an utterance cannot close the block or start a line of its own.
  return `${text}\n\n${HEADER}\n${ring.map((words) => `- ${JSON.stringify(words)}`).join("\n")}`;
}
