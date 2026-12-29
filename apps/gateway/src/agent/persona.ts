// The persona: plain Markdown the owner reads and edits, copied from the repo template on first
// start, and loaded every turn under a fixed host prefix that stays in code
// (docs/second-brain.md sections 1, 2 and 3).
//
// Two rules shape this file:
// - The loaded core is small and curated (SOUL, IDENTITY, USER, MEMORY index). Topic files and
//   daily notes are searched on demand (p-c), never loaded here.
// - The host prefix is code: the approval rule and the speech rules cannot be edited away by an
//   owner edit, and they sit outside the persona cap.
// A thread's own file and a bot's (k-bot-1) are read here too; the agent and the owner write them.

import { copyFileSync, lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { threadName } from "../coordinator/threads";

/** The template in the repo, relative to the repository root (the working directory). */
export const PERSONA_TEMPLATE_DIR = "persona";

/** The files copied on first start; `memory/` joins them. README.md is never loaded. */
export const TEMPLATE_FILES = ["README.md", "SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"] as const;

/** The files loaded every turn, in this order: OPEN.md joins once the dream writes it (a missing
 * file is skipped), MEMORY.md is the index, notes stay on demand. */
export const PERSONA_FILES = ["SOUL.md", "IDENTITY.md", "USER.md", "OPEN.md", "MEMORY.md"] as const;

/** Total characters of the loaded persona (about 3-6k tokens). */
export const PERSONA_CAP = 12000;

/** The visible last line of a truncated persona. */
export const TRUNCATED = "[persona truncated]";

/** The directory of the threads' own files, inside the persona directory (k-thread-1). */
export const THREADS_DIR = "threads";

/** Characters of one thread's file, `threads/<name>.md`: its own cap, outside `PERSONA_CAP`. */
export const THREAD_CAP = 3000;

/**
 * A thread header (k-space-1); it must not match an empty value or a key inside ordinary text.
 */
const THREAD_HEADER = /^(model|folder|members):[ \t]*(\S.*?)[ \t]*$/;

/** The directory of the bots' own files, inside the persona directory (k-bot-1). */
export const BOTS_DIR = "bots";

/** Characters of one bot's file, `bots/<name>.md`: its own cap, outside `PERSONA_CAP` (k-bot-1). */
export const BOT_CAP = 3000;

/** The thinking levels a bot's `thinking:` line may name: pi-ai's `MODEL_THINKING_LEVELS`, which its package root does not export. */
export const BOT_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * A bot header (k-bot-1), read as a thread's is; it must not match an empty value or a key inside ordinary text.
 */
const BOT_HEADER = /^(model|thinking):[ \t]*(\S.*?)[ \t]*$/;

/** A line the owner has not filled in yet: dropped, so the template's blanks never reach the model. */
const PLACEHOLDER = "(fill in)";

/** One stage line: names and numbers, never a key or a page's content. */
export type Stage = (stage: string, fields?: Record<string, unknown>) => void;

/**
 * The fixed head of every request, outside the persona cap: the delivery facts and the approval rule.
 * The approval sentences are verbatim: the model never approves or denies a request — the owner
 * answers by tapping its card on the phone or on the page, and the host applies the tap.
 */
export const HOST_PREFIX = [
  "You are the owner's agent on this Mac; the owner talks with you by voice at the Mac and by text on Telegram.",
  "Besides the owner's conversations you have one of your own, self, with no channel. The host's timer wakes you there at the time you set there with set_next_wake, or else after the owner's period; quiet hours and the ten minutes after an owner message hold it, and a period of 0 turns it off. The host's start, your routines, the results of tasks started there, notes, idle notes, the daily dream and inputs from programs on this Mac also start turns there.",
  "A wake by the timer or the start carries your own wake note, memory/wakeup.md, when it holds text.",
  "Nobody reads a reply in self; post_note puts words into one of the owner's conversations.",
  "A reply to a voice turn is read aloud.",
  "The task tools start, steer, cancel and check tasks.",
  "A failed task may be started again; an earlier failure is never evidence about a new request. You cannot approve or deny a request: the owner approves or denies it by tapping its card on the phone or on the page, and the host applies the tap. Never say a request is approved or denied before the task's state or a tool result shows it.",
  "Say a note is remembered only after memory_append's result says it was saved.",
  "Report task progress only from the [tasks] line or a tool result; if it is not there, say you do not know.",
  "The core files are in this system prompt, and on a brain turn the notes of the last three days are in the [notes] block of the last message; older notes come from memory_search and memory_read, and the lines of every conversation of yours, older lines of this one included, come from memory_search and conversation_read.",
].join(" ");

/** `lstat` as a value: `undefined` when the path is not there, which is the case that gets written. */
const lstatOrUndefined = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

/**
 * The live persona directory: created, and every template file it does not have is copied in.
 * An existing file is never overwritten, so an owner edit survives a restart, and a symlinked
 * target is refused before any write (`lstat`), so a copy can never land outside the directory.
 * Returns the names that were written.
 */
export function ensurePersona(
  personaDir: string,
  templateDir: string,
  onStage: Stage = () => {},
): string[] {
  const written: string[] = [];
  // Checked before the directory is made: a symlinked persona directory writes elsewhere.
  if (lstatOrUndefined(personaDir)?.isSymbolicLink() === true) {
    onStage("persona_refused", { name: ".", reason: "symlink" });
    return written;
  }
  mkdirSync(personaDir, { recursive: true });
  for (const name of TEMPLATE_FILES) {
    const target = join(personaDir, name);
    const existing = lstatOrUndefined(target);
    if (existing?.isSymbolicLink() === true) {
      onStage("persona_refused", { name, reason: "symlink" });
      continue;
    }
    if (existing !== undefined) continue;
    const template = join(templateDir, name);
    if (lstatOrUndefined(template) === undefined) {
      onStage("persona_template_missing", { name });
      continue;
    }
    copyFileSync(template, target);
    written.push(name);
  }
  // memory/ is created empty: the daily notes and topic files are written later (p-c, p-f) and
  // only searched, never loaded, so nothing is copied into it.
  const memory = join(personaDir, "memory");
  const memoryStat = lstatOrUndefined(memory);
  if (memoryStat?.isSymbolicLink() === true) {
    onStage("persona_refused", { name: "memory", reason: "symlink" });
  } else if (memoryStat === undefined) {
    mkdirSync(memory, { recursive: true });
    written.push("memory");
  }
  return written;
}

/** One file's body: no placeholder lines, no runs of blank lines, no leading or trailing blanks. */
const cleanBody = (text: string): string => {
  const kept: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.includes(PLACEHOLDER)) continue;
    const trimmed = line.trimEnd();
    if (trimmed === "" && kept[kept.length - 1]?.trim() === "") continue;
    kept.push(trimmed);
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
  return kept.join("\n");
};

/**
 * The persona text a turn carries: SOUL, IDENTITY, USER, MEMORY in that order, each under a
 * `## NAME` heading, placeholders dropped, over the cap truncated at the tail with a visible
 * marker. A missing file is skipped; README.md is never read. A bot's turn names `files` without
 * IDENTITY.md, which is the butler's (k-bot-1).
 */
export function loadPersona(personaDir: string, onStage: Stage = () => {}, files: readonly string[] = PERSONA_FILES): string {
  const blocks: string[] = [];
  for (const name of files) {
    let raw: string;
    try {
      raw = readFileSync(join(personaDir, name), "utf8");
    } catch {
      continue;
    }
    const body = cleanBody(raw);
    if (body === "") continue;
    blocks.push(`## ${name.replace(/\.md$/, "")}\n\n${body}`);
  }
  const text = blocks.join("\n\n").trim();
  if (text.length <= PERSONA_CAP) return text;
  const head = text.slice(0, PERSONA_CAP - TRUNCATED.length - 1).trimEnd();
  onStage("persona_truncated", { length: text.length, cap: PERSONA_CAP });
  return `${head}\n${TRUNCATED}`;
}

/**
 * The agent's name (k-gate-1): the text after `- Name:` in IDENTITY.md, up to the first `(` or the end of the line.
 * Undefined when the file cannot be read, has no such line, or the name is blank. It must not match a `Name:` inside
 * other text, so the line starts with the dash.
 */
export function agentName(personaDir: string): string | undefined {
  try {
    const name = /^- Name:([^(\r\n]*)/m.exec(readFileSync(join(personaDir, "IDENTITY.md"), "utf8"))?.[1]?.trim();
    return name === "" ? undefined : name;
  } catch {
    // No readable file is no name: the judge's question then names nobody.
    return undefined;
  }
}

/** The thread whose file `file` is (`threads/<name>.md`, the name one that passes `threadName` unchanged), or undefined. */
export function threadOfFile(file: string): string | undefined {
  if (!file.startsWith(`${THREADS_DIR}/`) || !file.endsWith(".md")) return undefined;
  const name = file.slice(THREADS_DIR.length + 1, -".md".length);
  const checked = threadName(name);
  return "name" in checked && checked.name === name ? name : undefined;
}

/**
 * A file's header lines, each matching `pattern` (key, value), read from its first line until one does
 * not match; the first value of a key wins. `text` is the rest, trimmed, or the whole file trimmed
 * when no line is a header (k-space-1, k-bot-1).
 */
const readHeaded = (path: string, pattern: RegExp): { headers: Map<string, string>; text: string } => {
  const raw = readFileSync(path, "utf8");
  const lines = raw.split(/\r?\n/);
  const headers = new Map<string, string>();
  let end = 0;
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match === null) break;
    if (!headers.has(match[1]!)) headers.set(match[1]!, match[2]!);
    end++;
  }
  return { headers, text: end === 0 ? raw.trim() : lines.slice(end).join("\n").trim() };
};

/** A `model:` value split at the first `/` (`magpie/auto/x` is provider `magpie`, model `auto/x`; a value with no `/` is a provider with an empty model, which no catalog holds). */
export const modelRef = (ref: string): { provider: string; model: string } => {
  const slash = ref.indexOf("/");
  return slash < 0 ? { provider: ref, model: "" } : { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
};

/**
 * One thread's own file (k-space-1): its text after the headers, folder, members and model, split
 * as `modelRef` splits it. Undefined when there is no file to read: the name does
 * not pass the name rule, the path does not lie in `<personaDir>/threads/`, the directory or the
 * file is a symlink, or the file is missing. Code only reads the file; the agent and the owner write it.
 */
export function readThread(personaDir: string, name: string): { model?: { provider: string; model: string }; folder?: string; members?: string[]; text: string } | undefined {
  const dir = resolve(personaDir, THREADS_DIR);
  const path = resolve(dir, `${name}.md`);
  if (threadOfFile(`${THREADS_DIR}/${name}.md`) === undefined || !path.startsWith(dir + sep)) return undefined;
  if (lstatOrUndefined(dir)?.isDirectory() !== true || lstatOrUndefined(path)?.isFile() !== true) return undefined;
  const { headers, text } = readHeaded(path, THREAD_HEADER);
  const result: NonNullable<ReturnType<typeof readThread>> = { text };
  const ref = headers.get("model");
  if (ref !== undefined) result.model = modelRef(ref);
  const folder = headers.get("folder");
  if (folder !== undefined) {
    const checked = threadName(folder);
    if ("name" in checked && checked.name === folder) result.folder = folder;
  }
  const members = headers.get("members");
  if (members !== undefined) result.members = members.split(",").map((name) => name.trim()).filter(Boolean);
  return result;
}

/** A bot's name (k-bot-1): one that passes `threadName` unchanged, is not `butler`, the butler's word, and holds no `,`, because a `members:` line is split at commas. */
export function botName(text: string): string | undefined {
  const checked = threadName(text);
  return "name" in checked && checked.name === text && text !== "butler" && !text.includes(",") ? text : undefined;
}

/** The bot whose file `file` is (`bots/<name>.md`, the name one that passes `botName`), or undefined. */
export function botOfFile(file: string): string | undefined {
  if (!file.startsWith(`${BOTS_DIR}/`) || !file.endsWith(".md")) return undefined;
  return botName(file.slice(BOTS_DIR.length + 1, -".md".length));
}

/**
 * One bot's own file (k-bot-1): its `model:` (split as a thread's is) and `thinking:` headers and its text.
 * A `thinking:` word that is not one of `BOT_THINKING` is dropped with one stage line. Undefined when
 * there is no file to read, as for `readThread`: the name does not pass `botName`, the path does not
 * lie in `<personaDir>/bots/`, the directory or the file is a symlink, or the file is missing.
 */
export function readBot(personaDir: string, name: string, onStage: Stage = () => {}): { model?: { provider: string; model: string }; thinking?: string; text: string } | undefined {
  const dir = resolve(personaDir, BOTS_DIR);
  const path = resolve(dir, `${name}.md`);
  if (botOfFile(`${BOTS_DIR}/${name}.md`) === undefined || !path.startsWith(dir + sep)) return undefined;
  if (lstatOrUndefined(dir)?.isDirectory() !== true || lstatOrUndefined(path)?.isFile() !== true) return undefined;
  const { headers, text } = readHeaded(path, BOT_HEADER);
  const result: NonNullable<ReturnType<typeof readBot>> = { text };
  const ref = headers.get("model");
  if (ref !== undefined) result.model = modelRef(ref);
  const thinking = headers.get("thinking");
  if (thinking !== undefined && BOT_THINKING.some((level) => level === thinking)) result.thinking = thinking;
  else if (thinking !== undefined) onStage("bot_thinking_unknown", { bot: name, thinking });
  return result;
}

/**
 * The members of a thread (k-bot-1): the names of its file's `members:` line, in order, without
 * duplicates, without `butler`, and only those whose bot file `readBot` reads. Empty with no file or no such line.
 */
export function membersOf(personaDir: string, thread: string): string[] {
  const named = readThread(personaDir, thread)?.members ?? [];
  return [...new Set(named)].filter((name) => name !== "butler" && readBot(personaDir, name) !== undefined);
}

/**
 * A bot's file as the page's routes write it (k-botstore-1): the `model:` line when a model is given, the
 * `thinking:` line when a level is given, one empty line that ends the header, then the text trimmed and a
 * newline. The empty line comes first even with no header line, so a text whose first line reads like
 * `model: x` stays text when `readBot` reads it back.
 */
export function botFileText(bot: { model?: { provider: string; model: string }; thinking?: string; text: string }): string {
  const model = bot.model === undefined ? "" : `model: ${bot.model.provider}/${bot.model.model}\n`;
  const thinking = bot.thinking === undefined ? "" : `thinking: ${bot.thinking}\n`;
  return `${model}${thinking}\n${bot.text.trim()}\n`;
}

/**
 * A thread file's whole content with one header line set (k-chatmodel-1, k-botstore-1): every `key:` line of
 * its header (the header as `readThread` reads it) taken out and, when `value` is a string, `key: value` put in
 * as its first line. `fileText` is the file as read from disk, header included; no other byte changes, a `\r\n`
 * line end included. `undefined` removes the line. Empty content gives `key: value` and a newline.
 */
export function withHeader(fileText: string, key: string, value: string | undefined): string {
  const lines = fileText.split("\n");
  const header = lines.findIndex((line) => !THREAD_HEADER.test(line.replace(/\r$/, "")));
  const end = header < 0 ? lines.length : header;
  const kept = lines.filter((line, index) => index >= end || THREAD_HEADER.exec(line.replace(/\r$/, ""))?.[1] !== key);
  return [...(value === undefined ? [] : [`${key}: ${value}`]), ...kept].join("\n");
}

/**
 * A thread file's whole content with its members set (k-botstore-1): `withHeader` on the `members:` line, written
 * as `members: <a>, <b>`, and removed when the list is empty.
 */
export const withMembers = (fileText: string, members: readonly string[]): string =>
  withHeader(fileText, "members", members.length === 0 ? undefined : members.join(", "));

/**
 * The one fact line about the run directory (k-rundir-2), read from the directory that holds the
 * persona: it names where the agent's things are and where work starts, and states nothing to do.
 * The same in every conversation and on every turn, so the cached prefix stays stable.
 */
const treeFactLine = (runDir: string): string => [
  `Your run directory is ${runDir}: home/ holds your persona and memory files, skill-lib/ and features/ are your libraries, and the rest is yours.`,
  `A task, and a file tool of your turn, start in this conversation's work directory, ${join(runDir, "workspace")}/, or ${join(runDir, "workspace", "<folder>")}/ in a thread (its file's folder: line, or else its name), unless the path names another directory.`,
].join(" ");

/** A thread's or a bot's own text within its cap: cut at the tail with the visible truncation line. */
const capped = (text: string, cap: number): string =>
  text.length <= cap ? text : `${text.slice(0, cap - TRUNCATED.length - 1).trimEnd()}\n${TRUNCATED}`;

/** What a turn carries: the fixed host prefix and the line that names the run directory (k-rundir-2),
 * the host's live card when given (outside the persona cap, s-home-1b), then the persona text read
 * now. In a thread's turn, the thread's own text comes last, under its label, so the shared text
 * before it is the same in every conversation (k-thread-1); a missing or empty file adds nothing.
 * In a bot's turn (k-bot-1) the persona leaves out IDENTITY.md, the butler's, and the `[bot]` block
 * with the bot's own text follows it, before the thread's; with no `bot`, or one with no file, the
 * text is the butler's. */
export function buildInstructions(personaDir: string, onStage: Stage = () => {}, card?: string, thread?: string, bot?: string): string {
  // The tree line sits right after the prefix, before the card (k-rundir-2).
  const fact = treeFactLine(dirname(personaDir));
  const head = card === undefined ? `${HOST_PREFIX}\n\n${fact}` : `${HOST_PREFIX}\n\n${fact}\n\n${card}`;
  const botFile = bot === undefined ? undefined : readBot(personaDir, bot, onStage);
  const persona = botFile === undefined
    ? loadPersona(personaDir, onStage)
    : loadPersona(personaDir, onStage, PERSONA_FILES.filter((name) => name !== "IDENTITY.md"));
  if (botFile !== undefined && botFile.text.length > BOT_CAP) onStage("bot_text_truncated", { bot, length: botFile.text.length, cap: BOT_CAP });
  const botBlock = botFile === undefined
    ? ""
    : `\n\n[bot] In this turn you speak as the bot ${bot}, one of your identities; the butler is the identity of IDENTITY.md.${botFile.text === "" ? "" : ` Your own text, bots/${bot}.md:\n${capped(botFile.text, BOT_CAP)}`}`;
  const shared = `${head}\n\n${persona}${botBlock}`;
  const own = thread === undefined ? undefined : readThread(personaDir, thread)?.text;
  if (thread === undefined || own === undefined || own === "") return shared;
  if (own.length > THREAD_CAP) onStage("thread_text_truncated", { thread, length: own.length, cap: THREAD_CAP });
  const text = capped(own, THREAD_CAP);
  return `${shared}\n\n[thread] Your own text for thread:${thread}:\n${text}`;
}

/** What the mouth is (k-mouthroute-1): it has no tools, so the host prefix's contracts of tools and tasks are not its own. */
const MOUTH_PREFIX = "You are the owner's agent on this Mac. The owner talks with you by voice here and by text on Telegram. You have two minds and one voice: your mouth answers at once and has no tools; your brain thinks and has your tools, your notes, your tasks and your other conversations. The owner hears both as you. You are the mouth now, and your reply is read aloud.";

/** The files of the persona a mouth turn reads: who it is and who the owner is; the indexes belong to the brain. */
const MOUTH_FILES = ["SOUL.md", "IDENTITY.md", "USER.md"] as const;

/** The system text of a mouth turn (k-mouthroute-1), from the same persona files the brain reads. */
export const buildMouthInstructions = (personaDir: string, onStage: Stage = () => {}): string =>
  `${MOUTH_PREFIX}\n\n${loadPersona(personaDir, onStage, MOUTH_FILES)}`;

/**
 * A cheap signature of the loaded files' mtimes and sizes. A different value means the owner (or
 * the dream pass) edited the persona, so the instructions are read and configured again; a missing
 * file contributes a constant, so deleting one changes the signature too.
 */
export function personaSignature(personaDir: string): string {
  return PERSONA_FILES.map((name) => {
    const stat = statSync(join(personaDir, name), { throwIfNoEntry: false });
    return stat === undefined ? `${name}:-` : `${name}:${stat.mtimeMs}:${stat.size}`;
  }).join("|");
}

export type PersonaRefresherOptions = {
  personaDir: string;
  /** `conversation.configure`: the stored instructions of the following requests. */
  configure(instructions: string): Promise<void>;
  onStage?: Stage;
  /** The host card text, built from held state: part of the signature, so a change re-configures. */
  card?: () => string;
};

/**
 * The start of an owner turn: compare the persona signature and re-configure only when a loaded
 * file changed, so an edited SOUL.md applies without a restart and the usual turn pays one stat.
 */
export function createPersonaRefresher(options: PersonaRefresherOptions): () => Promise<void> {
  const onStage = options.onStage ?? (() => {});
  const signatureOf = (card: string | undefined) =>
    card === undefined ? personaSignature(options.personaDir) : `${personaSignature(options.personaDir)}#${card}`;
  let current = signatureOf(options.card?.());
  return async () => {
    const card = options.card?.();
    const signature = signatureOf(card);
    if (signature === current) return;
    try {
      await options.configure(buildInstructions(options.personaDir, onStage, card));
      current = signature;
      onStage("persona_reloaded", {});
    } catch (error) {
      // The old instructions stay, and the signature is not advanced: the next turn retries.
      onStage("persona_reload_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };
}
