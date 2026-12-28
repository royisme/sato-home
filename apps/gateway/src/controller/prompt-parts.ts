// The parts of one controller turn's prompt, in the order the turn gives them to pi-ai, and a mark for
// each against the same conversation's previous turn (k-ctxview-1): the system text cut at the markers the
// host wrote into it (`buildInstructions`, `agent/persona.ts`), the tool declarations, the history
// messages as one part, then the facts message's named parts (`buildContext`, `controller/context.ts`).
// A mark is computed from a SHA-256 of each part's text: the same as the previous turn, appended (history
// only), changed, or new. It says what the host sent and never what a provider cached: this module knows
// nothing of any provider's cache.
//
// Caller: `controller/turn.ts`, which keeps one shape per conversation in memory. Pure: a test passes texts.

import { createHash } from "node:crypto";
import { HOST_PREFIX, PERSONA_FILES } from "../agent/persona";

/** One part of the prompt: its group, its name inside the group, its length in characters and a SHA-256 of its text. `lines` is the history's message count. */
export type PromptPart = { group: "system" | "tools" | "history" | "facts"; name: string; chars: number; hash: string; lines?: number };

/** A part against the previous turn: `first` is the conversation's first reading, `added` is a history that kept its earlier messages and gained more. */
export type PartMark = "first" | "same" | "added" | "changed" | "new";

export type MarkedPart = PromptPart & { mark: PartMark };

/** A turn's parts in join order, and the hash of each history message, which the next turn's history mark compares. */
export type PromptShape = { parts: PromptPart[]; history: string[] };

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * The markers `buildInstructions` writes before each persona file (`\n\n## <stem>\n\n`, in `PERSONA_FILES`
 * order) and before a thread's own text (`\n\n[thread] `). A persona file's own text that holds a later
 * marker is cut there too: one part is then misnamed, and nothing sent changes.
 */
const SYSTEM_MARKERS = [
  ...PERSONA_FILES.map((file) => {
    const stem = file.replace(/\.md$/, "");
    return { name: stem, text: `\n\n## ${stem}\n\n` };
  }),
  { name: "thread", text: "\n\n[thread] " },
];

/**
 * The system text cut into its named parts: `prefix` (`HOST_PREFIX`), `tree` (up to the first marker found), then
 * one part per marker found, searching forward in order, each starting at its marker. A text that does not start with
 * `HOST_PREFIX` is one part, `system`. Empty parts are dropped; the texts joined are the input exactly.
 */
export function systemParts(system: string): { name: string; text: string }[] {
  if (!system.startsWith(HOST_PREFIX)) return [{ name: "system", text: system }];
  const starts = [{ name: "prefix", at: 0 }, { name: "tree", at: HOST_PREFIX.length }];
  let from = HOST_PREFIX.length;
  for (const marker of SYSTEM_MARKERS) {
    const at = system.indexOf(marker.text, from);
    if (at < 0) continue;
    starts.push({ name: marker.name, at });
    from = at + marker.text.length;
  }
  return starts
    .map((start, index) => ({ name: start.name, text: system.slice(start.at, starts[index + 1]?.at ?? system.length) }))
    .filter((part) => part.text !== "");
}

/**
 * The turn's parts in join order: the system parts, the tool declarations' text, the history as one part
 * (characters summed, `lines` its message count, its hash that of the message hashes joined), then each fact.
 * A part of 0 characters is dropped.
 */
export function promptShape(input: { system: string; tools: string; history: string[]; facts: { name: string; text: string }[] }): PromptShape {
  const hashes = input.history.map(sha);
  const part = (group: PromptPart["group"], name: string, text: string): PromptPart => ({ group, name, chars: text.length, hash: sha(text) });
  const parts: PromptPart[] = [
    ...systemParts(input.system).map(({ name, text }) => part("system", name, text)),
    part("tools", "tools", input.tools),
    { group: "history", name: "history", chars: input.history.reduce((sum, text) => sum + text.length, 0), hash: sha(hashes.join("")), lines: input.history.length },
    ...input.facts.map(({ name, text }) => part("facts", name, text)),
  ];
  return { parts: parts.filter((entry) => entry.chars > 0), history: hashes };
}

/**
 * Each part of `now` marked against the conversation's previous turn. With none, every part is `first`. The
 * history is `changed` unless the previous messages are the start of the new ones, then `added` when there are
 * more and `same` when not; any other part is matched by group and name: absent is `new`, an equal hash `same`.
 */
export function markParts(now: PromptShape, before?: PromptShape): MarkedPart[] {
  if (before === undefined) return now.parts.map((part): MarkedPart => ({ ...part, mark: "first" }));
  return now.parts.map((part): MarkedPart => {
    if (part.group === "history") {
      const kept = before.history.length <= now.history.length && before.history.every((hash, index) => now.history[index] === hash);
      return { ...part, mark: !kept ? "changed" : now.history.length > before.history.length ? "added" : "same" };
    }
    const earlier = before.parts.find((entry) => entry.group === part.group && entry.name === part.name);
    return { ...part, mark: earlier === undefined ? "new" : earlier.hash === part.hash ? "same" : "changed" };
  });
}
