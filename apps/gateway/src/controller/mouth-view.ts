// The mouth's view of a voice conversation (k-mouthroute-1, section 2a "What they share"): the one ledger, read for the
// mouth's role. It holds the talk without the host's `wake` rows, and one last message with only the facts a mouth can
// use: this channel's live facts, the time, the tasks, the speech engine, what the brain is doing, and the contract of
// the three marks that `controller/mouth-route.ts` reads. No tool, index, note or other conversation is in it. The
// labels are host facts, never steps.
//
// Caller: `controller/context.ts` `buildContext`, for a mouth turn. A test passes rows and fixed lines.

import type { Conv, JournalEvent } from "../coordinator/journal";
import { isSilentReply, saidText, SILENT_MARKER, SILENT_SENDS_NOTHING } from "../coordinator/journal";
import { unheardLine } from "../coordinator/heard";
import { localStamp } from "../ops/wake";
import type { TurnContext } from "./context";

/** What the brain of a voice conversation does now, as intake holds it in memory: since when it works (absent when no turn works, and then only `queued` is told), the owner's words it works on (none for a turn the host started for another reason), whether its text has ended, and the words that wait for its next turn. */
export type BrainState = { since?: number; words: string[]; finished: boolean; queued: string[] };

/** Characters of each of the owner's texts in a `[brain]` line. */
export const BRAIN_WORDS_CUT = 300;

/** The mouth's contract (k-mouthroute-1): the marks are enforced by the host, the limits are facts. */
export const MOUTH_MARKS = [
  "[mind] You are answering as your mouth: at once, with no tools. You see this conversation and the facts in this message, and nothing else. Your brain has your tools, notes, tasks and other conversations. Start every reply with one of three markers; the host removes it and speaks the words after it to the owner.",
  "[SILENT] The words were not said to you: people talking to each other, a lesson, a call, a video, a stray sound. The microphone hears the whole room, and much of it is not for you. Nothing is spoken.",
  "[FAST] Talk that you can finish yourself, from this conversation and the facts here. You can do, change, play and keep nothing: if he wants anything done, played, changed or remembered, however small, it is [BRAIN].",
  "[BRAIN] Everything else said to you: a request to do, play, change, send, keep, remember or look something up, a change to such a request, the state of a task, a fact that is not here, an answer to something your brain asked. Your brain gets the owner's words, begins only when you have finished speaking, and speaks after you. Say now, to the owner, one short sentence of your own about what you are going to do. It has not happened yet, so never say it as done; nothing is done, found or saved until your brain has said so here.",
].join("\n");

export type MouthViewDeps = {
  system(conv: Conv, identity: string | undefined, mind: "mouth"): string;
  /** The live facts of this conversation's own channel and the quiet hours (`agent/home-card.ts` `buildMouthCard`). */
  mouthCard?(conv: Conv): string;
  tasksLine(): Promise<string | undefined>;
  speech?(): string;
  timeZone: string;
  now(): number;
};

/** The owner's words as a `[brain]` line quotes them. */
const quoted = (words: string[]): string => words.map((text) => `«${text.slice(0, BRAIN_WORDS_CUT)}»`).join(", ");

/** The `[brain]` lines of one state: what its turn does, if one works, then the words that wait. */
export function brainLines(brain: BrainState, now: number): string {
  const working = brain.since === undefined ? undefined : `[brain] Your brain has been working for ${Math.floor((now - brain.since) / 1000)} s on`;
  const turn = working === undefined ? undefined : brain.words.length === 0
    ? `${working} something that is not these words: the end of a task, a reminder or a note.`
    : brain.finished
      ? `[brain] Your brain has finished these words of the owner: ${quoted(brain.words)}. Its answer is told in a turn of its own, right after this reply.`
      : `${working} these words of the owner: ${quoted(brain.words)}. It has not finished; when it has, its answer is told by itself, in a turn of its own.`;
  return [...(turn === undefined ? [] : [turn]), ...(brain.queued.length === 0 ? [] : [`[brain] These words of the owner wait for your brain's next turn: ${quoted(brain.queued)}.`])].join("\n");
}

/** The mouth's own row, led by its mark: `[BRAIN]` when it handed over (`handed` in a row from before the marks), else `[FAST]`, or `[SILENT]` when nothing of it was heard. */
const ownLine = (event: JournalEvent): string => {
  const said = saidText(event);
  const silent = isSilentReply(said);
  if (event.payload.route === "brain" || event.payload.handed === true) return silent ? "[BRAIN]" : `[BRAIN] ${said}`;
  return silent ? SILENT_MARKER : `[FAST] ${said}`;
};

/** One line of the talk as the mouth reads it, and what the owner missed of a brain line after it (k-cutwork-1); none for a `wake` row, a silent brain line, and one still `unspoken`: the `[brain]` line states it while it waits, and nothing does once it was withdrawn (k-oldanswer-1). */
const talkLine = (event: JournalEvent, asUser: (event: JournalEvent) => string, timeZone: string): TurnContext["messages"] => {
  if (event.kind === "wake") return [];
  if (event.kind !== "agent_said") return [{ role: "user", text: asUser(event) }];
  if (event.payload.mind === "mouth") return [{ role: "assistant", text: ownLine(event) }];
  if (event.payload.unspoken === true) return [];
  const said = saidText(event);
  const unheard = unheardLine(event, "mouth", localStamp(event.at, timeZone).slice(-16));
  const lines = [...(isSilentReply(said) ? [] : [`[your brain, spoken to the owner] ${said}`]), ...(unheard === undefined ? [] : [unheard])];
  return lines.map((text) => ({ role: "user", text }));
};

/** `history` is the window `buildContext` read and cut at the trigger; `asUser` writes an owner row or a summary as every turn reads it, and `tone` is the judge's line. */
export async function buildMouthContext(
  deps: MouthViewDeps,
  conv: Conv,
  trigger: { text: string; tag?: string; tone?: string; brain?: BrainState; identity?: string },
  history: JournalEvent[],
  asUser: (event: JournalEvent) => string,
): Promise<TurnContext> {
  const tasks = await deps.tasksLine();
  const now = deps.now();
  const named: [string, string | undefined][] = [
    ["card", deps.mouthCard?.(conv)],
    ["now", `[now] ${localStamp(now, deps.timeZone)} (${deps.timeZone})`],
    ["tasks", tasks],
    ["speech", deps.speech?.()],
    ["brain", trigger.brain === undefined ? undefined : brainLines(trigger.brain, now)],
    ["mind", MOUTH_MARKS],
    // The contract above says what a silent reply is, so the channel's tag does not say it again.
    ["tag", trigger.tag?.replace(` ${SILENT_SENDS_NOTHING}`, "")],
    ["tone", trigger.tone],
    ["trigger", trigger.text],
  ];
  const facts = named.flatMap(([name, text]) => text === undefined || text === "" ? [] : [{ name, text }]);
  return {
    system: deps.system(conv, trigger.identity, "mouth"),
    messages: [...history.flatMap((event) => talkLine(event, asUser, deps.timeZone)), { role: "user", text: facts.map((fact) => fact.text).join("\n") }],
    facts,
  };
}
