// The context of a controller turn (k-coord-1, design 6.1), built from the store at turn start:
// the system text is the host prefix and the persona; the messages are this conversation's history,
// then one user message with what changes each turn (the host card included) and the trigger
// (k-stableprefix-1). The labels below are the only host text and state facts, never steps.
//
// Caller: `controller/turn.ts`. A test passes a fake journal and fixed lines.

import type { Conv, EventKind, Journal, JournalEvent, OtherLine, PendingLines } from "../coordinator/journal";
import { isSilentReply, isThread, saidText } from "../coordinator/journal";
import type { NamedFile } from "../agent/deliverables";
import type { RecallCueInput } from "../coordinator/recall-cue";
import { recentNotes } from "../agent/recent-notes";
import { localStamp } from "../ops/wake";
import type { VoiceTone } from "../types";

/** The history budget in characters for the mouth alone (k-mouthswitch-1). */
export const VOICE_HISTORY_CHARS = 32000;
/** The history budget in characters for every other turn (k-histmind-1). */
export const BRAIN_HISTORY_CHARS = 64000;
/** Only a mouth turn gets the smaller history budget, regardless of conversation. */
export const historyChars = (mouth: boolean): number => mouth ? VOICE_HISTORY_CHARS : BRAIN_HISTORY_CHARS;
/** The record of the other conversations: rows and characters per row (design 6.1 part 4). */
export const OTHERS_ROWS = 12;
export const OTHERS_CUT = 200;
/** The task events since this conversation last spoke: the newest rows, and characters per row (part 5). */
export const SINCE_ROWS = 20;
export const SINCE_CUT = 200;

/** The fact of the turn's end (k-cmd-1 item 7): the turn runs no round after one that ends it. */
export const CONVERSATION_LINE = "[conversation] A turn ends after a round in which you wrote text and every command was applied or accepted.";
/** The header line of a brain turn's recent daily notes block (d-recentnotes-1). */
export const NOTES_LINE = "[notes] Your daily notes of today and the two days before, oldest first (memory/YYYY-MM-DD.md):";

/**
 * A wake's facts (k-deliver-1, k-self-1): a task's end with its title, its files and the files its
 * executor named (checked, none sent to the owner yet), or a row whose text is the event (a
 * reminder's text, a note, an input to `self`). Every text is kept verbatim.
 */
export type WakeSpoken = { conv: Conv; at: number; cause: "idle" | "left" | "restart" };

export type WakeLater = { conv: Conv; wakeSeq: number; at: number };

export type WakeEvent =
  | { kind: "completed" | "failed"; taskId: string; title: string | null; at: number; text: string; files: string[]; named: NamedFile[]; spoken?: WakeSpoken }
  | { kind: "finding"; taskId: string; title: string | null; at: number; text: string; spoken?: WakeSpoken }
  | { kind: "think"; at: number; ownerAt?: number; text: string; tone?: VoiceTone; mouth?: { text: string; cut: boolean; note?: string }; laterWake?: WakeLater; spoken?: WakeSpoken }
  | { kind: "reminder" | "note" | "self_input"; at: number; text: string; spoken?: WakeSpoken };

/** The first sentence of every wake turn's closing (d-pagetext-1): `wakeFacts` cuts a wake's facts at it, so the page shows the events without the instruction to the model. */
export const WAKE_HOST_START = "This turn was started by the host because of the events above, not by the owner.";

/** The closing line of a turn in `self` (k-self-1): nobody hears it, and its text is the history. */
const SELF_CLOSING = `${WAKE_HOST_START} This is your own conversation, self. Nobody hears or reads your reply; its text is kept as this conversation's history. Tool calls do not stay in the history; when this turn calls tools, a scrubbed trace of them is saved under turns/ and memory_search finds it.`;

/** The closing line of a thread's wake turn (k-thread-1): who reads the reply depends on whether a channel carries the thread. */
const THREAD_CLOSING = `${WAKE_HOST_START} Your reply goes to the owner wherever a channel carries this thread; with none, nobody reads it, and its text is kept as this thread's history. A reply that is empty or starts with [SILENT] sends nothing.`;

/** A size as the owner reads it: bytes below a kilobyte, kilobytes rounded up below a megabyte, else megabytes to one decimal. */
const sizeText = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** One named file: its path with its size, or why it cannot be sent. */
const namedText = (file: NamedFile): string =>
  "bytes" in file ? `${file.path} (${sizeText(file.bytes)})` : `${file.path} (not sendable: ${file.refused})`;

const SPOKEN_REASONS: Record<WakeSpoken["cause"], string> = {
  idle: "the owner said nothing there before it went to standby",
  left: "its client left the room before the owner said anything there",
  restart: "the host restarted before the owner said anything there",
};

/** Formats a perceived vocal tone as one fact line shared by both minds (k-geminidecision-1). */
export function toneLine(tone: VoiceTone): string {
  return `[tone] A classifier that heard the audio of these words rated the voice: ${tone.label} (confidence ${tone.confidence.toFixed(2)}).`;
}

/** One event's block: a note and an input to `self` are the whole text their writer made. */
const eventBody = (event: WakeEvent, timeZone: string): string => {
  const clock = localStamp(event.at, timeZone).slice(-5);
  if (event.kind === "completed" || event.kind === "failed") {
    return [
      `[event] Task ${event.taskId}${event.title === null ? "" : `, "${event.title}"`}, ended: ${event.kind}, at ${clock}. Its report, in the executor's own words:`,
      event.text,
      ...(event.files.length === 0 ? [] : [`Files: ${event.files.join(", ")}`]),
      ...(event.named.length === 0 ? [] : [`Files the executor named in task ${event.taskId}'s directory, none sent to the owner yet: ${event.named.map(namedText).join("; ")}.`]),
    ].join("\n");
  }
  if (event.kind === "finding") {
    return [`[event] Task ${event.taskId}${event.title === null ? "" : `, "${event.title}",`} reported this finding at ${clock}, while it ran, in its executor's own words:`, event.text].join("\n");
  }
  if (event.kind === "think") {
    // The owner's words and what the mouth answered of them (k-mind-1).
    const heardClock = localStamp(event.ownerAt ?? event.at, timeZone).slice(-5);
    const ending = event.mouth === undefined || isSilentReply(event.mouth.text)
      ? ["Your mouth said nothing."]
      : [event.mouth.cut ? "Your mouth's answer was cut by the owner after these words:" : "Your mouth answered at once, before your brain thought, in these words:", event.mouth.text];
    const laterLine =
      event.laterWake === undefined
        ? []
        : [
            `[event] After these words were recorded, wake #${event.laterWake.wakeSeq} started on ${event.laterWake.conv} at ${localStamp(event.laterWake.at, timeZone).slice(-5)} and its reply was delivered.`,
          ];
    return [`[event] Speech-to-text heard this at ${heardClock}:`, event.text,
      ...(event.tone === undefined ? [] : [toneLine(event.tone)]),
      ...ending,
      ...(event.mouth?.note === undefined ? [] : ["Your mouth handed these words to you with this note:", event.mouth.note]),
      ...laterLine,
    ].join("\n");
  }
  if (event.kind === "reminder") return [`[event] A reminder you kept is due, at ${clock}. Its text:`, event.text].join("\n");
  return event.text;
};

const eventBlock = (event: WakeEvent, timeZone: string): string => {
  const body = eventBody(event, timeZone);
  if (event.spoken === undefined) return body;
  const stamp = localStamp(event.spoken.at, timeZone);
  return `${body}\n[event] This was spoken on ${event.spoken.conv} at ${stamp}; ${SPOKEN_REASONS[event.spoken.cause]}.`;
};

/** The brain's line in an owner conversation's wake turn (k-mind-1): a fact of delivery, not a step. */
export const BRAIN_LINE = "[mind] You are answering as your brain: with your tools, after thinking. While you think, your mouth answers the owner at once; your reply is told when this conversation is next quiet, after anything said meanwhile.";

/** The mouth's line (k-mind-1). */
export const MOUTH_LINE = "[mind] You are answering as your mouth: at once, with no tools; the tools named here are your brain's. Your brain gets these words, with the same context, when this reply ends; what it says reaches the owner after this reply.";

/** The mouth's line when the brain is not woken for these words (k-jev-1). */
export const MOUTH_ALONE_LINE = "[mind] You are answering as your mouth: at once, with no tools; the tools named here are your brain's. Your brain is not woken for these words.";

/** The mouth's line when its hand-off tool is offered (k-handoff-1). */
export const MOUTH_HANDOFF_LINE = "[mind] You are answering as your mouth: at once; the tools named here are your brain's, and yours is only hand_to_brain. Your brain is not woken for these words; hand_to_brain gives them to it, and what it says reaches the owner after this reply.";

/** The one voice mind's line (k-onemind-1): how voice delivers words, a fact and not a step. */
export const VOICE_LINE = "[voice] Your reply is spoken aloud sentence by sentence as you write it: what you write before a tool call is heard while the tool runs, and while you only think or call tools the owner hears silence.";

/** Context part 7 for a host wake; neither the events nor the closing contract is persona text. */
export function wakeInput(conv: Conv, events: WakeEvent[], timeZone: string, oneMind = false): string {
  return [
    ...events.map((event) => eventBlock(event, timeZone)),
    conv === "self"
      ? SELF_CLOSING
      : isThread(conv) ? THREAD_CLOSING : `${WAKE_HOST_START} ${
        conv === "device" || conv === "page" ? `Your reply is spoken aloud to the owner on ${conv}.` : `Your reply goes to the owner on ${conv}.`
      } A reply that is empty or starts with [SILENT] sends nothing.`,
    // The mouth runs on voice only ("同意，嘴巴只给语音，Telegram 不要"), so only there is a wake turn the brain beside it.
    ...(!oneMind && (conv === "device" || conv === "page") ? [BRAIN_LINE] : []),
  ].join("\n");
}

/**
 * The facts of a wake row as the owner reads them (d-pagetext-1): the event blocks without their
 * `[event] ` tags, and none of the host's instruction, which starts at the closing line and holds
 * everything after it (such as the `[mind]` line). A wake row is stored cut at `WAKE_TEXT_CUT`
 * (`coordinator/delivery.ts`), and the cut can fall inside the closing sentence, so a last line of
 * at least 20 characters that is a prefix of the sentence is that cut and goes with it; a shorter
 * prefix is an ordinary line and stays, as does every line of a text cut before its closing by a
 * read's budget. The model still reads the row whole.
 */
export function wakeFacts(text: string): string {
  const lines = text.split("\n");
  const whole = lines.findIndex((line) => line.startsWith(WAKE_HOST_START));
  // A last line of at least 20 characters is more of the sentence than an ordinary line holds.
  const last = lines.at(-1) ?? "";
  const cutInside = whole === -1 && last.length >= 20 && WAKE_HOST_START.startsWith(last);
  const end = whole === -1 ? (cutInside ? lines.length - 1 : -1) : whole;
  return (end === -1 ? lines : lines.slice(0, end))
    .map((line) => (line.startsWith("[event] ") ? line.slice("[event] ".length) : line))
    .join("\n");
}

/** Who wrote a line of another conversation, as the [others] lines name it. */
const WHO: Partial<Record<EventKind, string>> = { owner_said: "owner", agent_said: "you", command: "command", note: "note" };

export type ContextDeps = {
  oneMind?(): boolean;
  /** `pending` is optional: with it, a summary row carries the gap fact of the lines between it and the window (k-idlefacts-1). */
  journal: Pick<Journal, "history" | "others" | "since"> & Partial<Pick<Journal, "pending">>;
  /** `buildInstructions(...)` with the arguments `run.ts` gives it, called once per turn; a thread's turn carries the thread's own text last (k-thread-1), and a bot's turn is given the bot (k-bot-1). */
  system(conv: Conv, identity?: string): string;
  /** The agent's threads, oldest first, each as it names one: `thread:<name>` (`threads.list()` through `label`, k-thread-1, k-spaceid-1). */
  threads(): string[];
  /** The text that names a conversation (`threads.label`, k-spaceid-1): a thread's key never reaches the turn. */
  label(conv: Conv): string;
  /** The bots that speak in this conversation (`membersOf`, k-bot-1): empty outside a thread or with none. */
  members?(conv: Conv): string[];
  /** The persona's `memory/` directory; a brain turn reads today's and the two prior local days' notes from it (d-recentnotes-1), and a mouth turn skips it. */
  memoryDir?: string;
  /** Today's `[tasks]` line (`agent/tasks-line.ts`); undefined for no tasks. */
  tasksLine(): Promise<string | undefined>;
  /** Today's deferred-tools line (`agent/tool-catalog.ts`) of the tools this conversation's turn may load; undefined when none. */
  deferredLine(conv: Conv): Promise<string | undefined>;
  /** The current feature catalog (`agent/features.ts`), read once per turn (k-ctltools-1). */
  features?(): string[];
  /**
   * The bounded feature index (`agent/features.ts` `featureIndex`), read once per brain turn:
   * when present it is the brain's `[features]` fact verbatim (undefined for no features), and a
   * mouth turn never calls it and keeps the name-only `features` line (evo-a3).
   */
  featureIndex?(): string | undefined;
  /** The bounded skill index (`agent/skill-index.ts` `skillIndex`), read once per brain turn and never by a mouth turn (k-skillindex-1); undefined for no skills. */
  skillIndex?(): string | undefined;
  /** The bounded topic-note index (`agent/topic-index.ts` `topicIndex`), read once per brain turn and never by a mouth turn (k-topicindex-1); undefined for no topic notes. */
  topicIndex?(): string | undefined;
  /** The host card (`agent/home-card.ts`), read once per turn: live state, so a fact of the turn and never system text (k-stableprefix-1). */
  card?(): string;
  /** The speech engine's facts (`speechCardLine`, `voice/tts-provider.ts`), read once per turn and given only to a turn whose reply is spoken (k-speechfacts-1). */
  speech?(): string;
  /** Scheduled wake agenda lines for `self` turns (`ops/wake.ts`, k-proactive-1); undefined elsewhere or when empty. */
  wakeAgenda?(conv: Conv): Promise<string | undefined>;
  /** The out-of-window recall cue (`coordinator/recall-cue.ts`, k-recall-cue-1), asked only on a brain owner turn; undefined for none. */
  recallCue?(input: RecallCueInput): Promise<string | undefined>;
  timeZone: string;
  now(): number;
};

export type TurnContext = {
  system: string;
  messages: { role: "user" | "assistant"; text: string }[];
  /** The last message's parts by name, in order: joined by `"\n"` they are that message (k-ctxview-1). */
  facts: { name: string; text: string }[];
};

/** The text a task row carries: its own text, a question, or the state it reached. */
const taskText = (event: JournalEvent): string => {
  const { text, question, state } = event.payload;
  const value = [text, question, state].find((part) => typeof part === "string");
  return typeof value === "string" ? value : "";
};

/** The host label on a `summary` row carried in a turn's history (k-compact-1). */
export const summaryLabel = (through: number, at: number, timeZone: string): string =>
  `[summary] Your own summary of the earlier lines of this conversation, through line #${through}, written ${localStamp(at, timeZone)}:`;

/** Who wrote an `agent_said` row (k-bot-1): the bot its `speaker` names, or the butler. */
const speakerName = (event: JournalEvent): string => (typeof event.payload.speaker === "string" ? event.payload.speaker : "butler");

/** A history row as a message: the turn's own identity's reply is its own, another member's a user message under its name (k-bot-1). */
const historyMessage = (event: JournalEvent, timeZone: string, identity: string): { role: "user" | "assistant"; text: string } => {
  if (event.kind === "agent_said") {
    const speaker = speakerName(event);
    return speaker === identity ? { role: "assistant", text: saidText(event) } : { role: "user", text: `[${speaker}] ${saidText(event)}` };
  }
  if (event.kind === "summary") {
    const through = typeof event.payload.through === "number" ? event.payload.through : 0;
    return { role: "user", text: `${summaryLabel(through, event.at, timeZone)}\n${saidText(event)}` };
  }
  return { role: "user", text: saidText(event) };
};

/**
 * The fact after a summary row of the lines between it and this history window (k-idlefacts-1): the summary
 * reaches line #N, the window starts at line #M, and the K lines between them are in no turn now. Undefined
 * with no summary, no pending count, or no such line. The window is the newest rows above the floor, so K is
 * the pending lines minus the window's rows.
 */
export function gapLine(history: JournalEvent[], pending: Pick<PendingLines, "through" | "first" | "lines"> | undefined): string | undefined {
  if (pending === undefined || history[0]?.kind !== "summary" || pending.through === undefined || pending.first === undefined) return undefined;
  const window = history.filter((event) => event.kind !== "summary");
  const missing = pending.lines - window.length;
  if (missing <= 0) return undefined;
  if (window[0] === undefined) return `[gap] Your summary reaches line #${pending.through}; none of the ${missing} lines after it, from line #${pending.first}, is in this turn now; conversation_read reads them.`;
  return `[gap] Your summary reaches line #${pending.through} and the lines after it here start at line #${window[0].seq}; the ${missing} lines between them, from line #${pending.first}, are in no turn now; conversation_read reads them.`;
}

/**
 * `trigger.seq` is the trigger's own row (`owner_said`, or a host wake's `wake`): it and the rows
 * queued after it are not history yet, so the history leaves out every row from it on that is not
 * a `summary` or an `agent_said` reply to the trigger (`reply_to === trigger.seq`); a later reply to
 * later words, such as a mouth reply written before a brain turn's context is built, is left out too
 * (d-mouthorder-1). A `summary` row stays whatever its `seq` is against `trigger.seq` (k-compact-1).
 * An `agent_said` row of the turn's identity (the butler when none is given) is an
 * assistant message, every other history row a user message (k-self-1, k-bot-1). Another member's
 * reply to the trigger leaves the history for the `[replies]` fact after the owner's words, so a
 * later member reads it after them, not before (k-bot-1).
 */
export async function buildContext(
  deps: ContextDeps,
  conv: Conv,
  trigger: {
    seq: number;
    text: string;
    tag?: string;
    /** Vocal tone perceived by the judge, placed directly between tag and trigger text (k-geminidecision-1). */
    tone?: VoiceTone;
    /** The channel speaks this reply (a Telegram voice note answered in `voice` mode); `device` and `page` are spoken by their conversation. */
    spoken?: true;
    mouth?: { woken: boolean; thinkingSince?: number; handOff?: (note?: string) => void };
    /** The bot this turn speaks as (k-bot-1); absent: the butler. */
    identity?: string;
    /** A host-started turn with no owner words (a wake, a maintenance turn): it never asks for a recall cue. */
    wake?: true;
  },
): Promise<TurnContext> {
  const identity = trigger.identity ?? "butler";
  const system = deps.system(conv, trigger.identity);
  const clock = (at: number) => localStamp(at, deps.timeZone).slice(-5);
  const [history, others, since, tasks, deferred, agenda, pending] = await Promise.all([
    deps.journal.history(conv, historyChars(trigger.mouth !== undefined)),
    deps.journal.others(conv, OTHERS_ROWS, OTHERS_CUT),
    deps.journal.since(conv),
    deps.tasksLine(),
    deps.deferredLine(conv),
    conv === "self" && deps.wakeAgenda !== undefined ? deps.wakeAgenda(conv) : Promise.resolve(undefined),
    deps.journal.pending?.(conv),
  ]);
  const gap = gapLine(history, pending);
  // An `agent_said` line is "you" when the turn's identity wrote it, else its writer's name (k-bot-1).
  const who = (line: OtherLine): string => {
    if (line.kind !== "agent_said") return WHO[line.kind] ?? line.kind;
    const speaker = line.speaker ?? "butler";
    return speaker === identity ? "you" : speaker;
  };
  const othersBlock = others.length === 0
    ? undefined
    : [
        isThread(conv)
          ? "[others] The newest lines of your conversations outside threads, oldest first:"
          : "[others] The newest lines of your other conversations, oldest first:",
        ...others.map((line) => `${deps.label(line.conv)} ${who(line)} ${clock(line.at)}: ${line.text}`),
      ].join("\n");
  const sinceBlock = since.length === 0
    ? undefined
    : [
        "[since] Task events since your last reply here, oldest first:",
        ...since.slice(-SINCE_ROWS).map((event) => `${clock(event.at)} task ${event.task} ${event.kind}: ${taskText(event).slice(0, SINCE_CUT)}`),
      ].join("\n");
  const features = deps.features?.() ?? [];
  // The bounded index is a brain-only fact in this last message (evo-a3): a mouth turn keeps the
  // name-only line, and neither touches the system text or the history prefix.
  const indexText = trigger.mouth === undefined ? deps.featureIndex?.() : undefined;
  const featuresText = trigger.mouth === undefined && deps.featureIndex !== undefined
    ? indexText
    : features.length === 0 ? undefined : `[features] Your features, run inside a task: ${features.join(", ")}`;
  // The skill index sits beside it on brain turns only, outside the system text (k-skillindex-1).
  const skillsText = trigger.mouth === undefined ? deps.skillIndex?.() : undefined;
  // The topic-note index follows it on brain turns only, outside the system text (k-topicindex-1).
  const topicsText = trigger.mouth === undefined ? deps.topicIndex?.() : undefined;
  const threads = deps.threads();
  const members = deps.members?.(conv) ?? [];
  // Daily notes sit in the trailing facts message only on brain turns, keeping the L0 prefix and mouth turns untouched (d-recentnotes-1).
  const notes = trigger.mouth === undefined && deps.memoryDir !== undefined
    ? recentNotes(deps.memoryDir, new Date(deps.now()))
    : undefined;
  const notesBlock = notes === undefined || notes.text === "" ? undefined : `${NOTES_LINE}\n${notes.text}`;
  // Another member's reply to these words (k-bot-1): read after them, in seq order.
  const replied = (event: JournalEvent): boolean => event.kind === "agent_said" && speakerName(event) !== identity && event.payload.reply_to === trigger.seq;
  // A row from the trigger on stays only when it is a `summary` or a reply to these words (d-mouthorder-1):
  // a later mouth reply to later words would otherwise sit before the trigger and flip the order next turn.
  const toTrigger = (event: JournalEvent): boolean => event.kind === "agent_said" && event.payload.reply_to === trigger.seq;
  const kept = history.filter((event) => event.kind === "summary" || event.seq < trigger.seq || toTrigger(event));
  const replies = kept.filter(replied);
  // The one fact in which the two minds differ (k-mind-1): the mouth's line, with how long its brain has been thinking.
  const thinkingSince = trigger.mouth?.thinkingSince;
  const thinkingFor = thinkingSince === undefined ? undefined : `${clock(thinkingSince)} (${Math.floor((deps.now() - thinkingSince) / 1000)} s)`;
  const unwokenLine = trigger.mouth?.handOff === undefined ? MOUTH_ALONE_LINE : MOUTH_HANDOFF_LINE;
  const mindLine = trigger.mouth === undefined
    ? (conv === "device" || conv === "page") && deps.oneMind?.() === true ? VOICE_LINE : undefined
    : trigger.mouth.woken
      ? thinkingFor === undefined ? MOUTH_LINE : `${MOUTH_LINE} Your brain has been thinking since ${thinkingFor} about earlier lines; it gets these words after that.`
      : thinkingFor === undefined ? unwokenLine : `${unwokenLine} Your brain has been thinking since ${thinkingFor} about earlier lines.`;
  // A brain owner turn alone asks for the recall cue (k-recall-cue-1); a mouth, wake or host turn never does.
  const ownerTurn = trigger.mouth === undefined && trigger.wake === undefined && trigger.text.trim() !== "" && !trigger.text.includes(WAKE_HOST_START);
  const recall = ownerTurn && deps.recallCue !== undefined
    ? await deps.recallCue({ conv, triggerText: trigger.text, triggerSeq: trigger.seq, visibleHistory: kept, visibleText: [...kept.map(saidText), ...(notes === undefined ? [] : [notes.text])].join("\n") })
    : undefined;
  const speechLine = conv === "device" || conv === "page" || trigger.spoken === true ? deps.speech?.() : undefined;
  // Each part has a name, which the owner's /context shows with its mark (k-ctxview-1); the message is the texts joined.
  const named: [string, string | undefined][] = [
    ["card", deps.card?.()],
    ["conversation", CONVERSATION_LINE],
    ["features", featuresText],
    ["skills", skillsText],
    ["topics", topicsText],
    ["threads", threads.length === 0 ? undefined : `[threads] Your threads: ${threads.join(", ")}.`],
    ["members", members.length === 0 ? undefined : `[members] This thread's members: butler, ${members.join(", ")}. You speak as ${identity}. A line of another member starts with its name in brackets.`],
    ["notes", notesBlock],
    ["now", `[now] ${localStamp(deps.now(), deps.timeZone)} (${deps.timeZone})`],
    ["others", othersBlock],
    ["since", sinceBlock],
    ["tasks", tasks],
    ["wake_agenda", agenda],
    ["deferred", deferred],
    // The speech engine's facts, only for a turn whose reply is spoken, directly before the mind
    // line (k-speechfacts-1).
    ["speech", speechLine],
    ["mind", mindLine],
    // The channel's own tag (its medium, a transcription) directly before the owner's words, as
    // `userInput` places it on the old path; the controller turn holds no channel fact of its own.
    ["recall", recall],
    ["tag", trigger.tag],
    ["tone", trigger.tone === undefined ? undefined : toneLine(trigger.tone)],
    ["trigger", trigger.text],
    ["replies", replies.length === 0 ? undefined : ["[replies] The replies of other members to these words, in order:", ...replies.map((event) => `[${speakerName(event)}] ${saidText(event)}`)].join("\n")],
  ];
  const facts = named.flatMap(([name, text]) => text === undefined || text === "" ? [] : [{ name, text }]);
  return {
    system,
    messages: [
      ...kept.filter((event) => !replied(event)).map((event) => {
        const message = historyMessage(event, deps.timeZone, identity);
        return event.kind === "summary" && gap !== undefined ? { ...message, text: `${message.text}\n${gap}` } : message;
      }),
      { role: "user", text: facts.map((fact) => fact.text).join("\n") },
    ],
    facts,
  };
}
