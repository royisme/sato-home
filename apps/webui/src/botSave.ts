// The bot form's data and its save (k-botform-1), apart from the screen so a test runs it with no
// DOM: what the form knows of each file, what it starts with, a space's members with one bot more or
// less, and the save, one route call after another through k-botstore-1's routes. The form knows
// each file from the read it opened with, each replaced by what one of its own writes sent and the
// version that write returned; a later read of the list never changes what it knows, except the read
// of Reload, which the owner chose (acceptances 6 and 7). Nothing is seeded: a new bot starts with no
// name, no text and no suggestion (`docs/arch/spaces.md:10`).
//
// Callers: `BotForm.tsx`, and `SpaceDialog.tsx` joins a bot to a space. A test calls each function with a fake api.

import { type Bot, type BotFields, type BotsList, type ChatApi, Stale } from "./api";
import type { FirstAgentDraft, FirstAgentSuggestion } from "./ui";

/** No suggested bot (row B6): openbot's form gets an empty list. */
export const BOT_SUGGESTIONS: FirstAgentSuggestion[] = [];

/** What the form knows of the bot's file; an empty model or level is a file with no such line. */
export type KnownBot = { name: string; model: string; thinking: string; text: string; version: string };

/** What the form knows of one space's thread file. */
export type KnownSpace = { conv: string; name: string; members: readonly string[]; version: string };

/** What the form knows: `bot` is null until the bot exists, so the form is the create form only then. */
export type Known = { bot: KnownBot | null; spaces: readonly KnownSpace[] };

/** What a read of the list says of `bot` (undefined when creating) and of every space. */
export function knownOf(bot: Bot | undefined, list: BotsList): Known {
  return {
    bot:
      bot === undefined
        ? null
        : {
            name: bot.name,
            model: bot.model ?? "",
            thinking: bot.thinking ?? "",
            text: bot.text,
            version: bot.version,
          },
    spaces: list.spaces.map((space) => ({ ...space, members: [...space.members] })),
  };
}

/**
 * What the form knows after Reload's read: all of it from that read. A bot the read lacks (deleted
 * in another tab or by the agent) stays known as before, so the form stays its edit form and a save
 * gets the route's answer rather than creating it again (acceptance 7).
 */
export function reloaded(known: Known, list: BotsList): Known {
  if (known.bot === null) return knownOf(undefined, list);
  const name = known.bot.name;
  const found = list.bots.find((each) => each.name === name);
  return found === undefined ? { ...knownOf(undefined, list), bot: known.bot } : knownOf(found, list);
}

/** What the owner sets in the form; an empty model or level is the default, a file with no such line. */
export type BotChoice = {
  name: string;
  model: string;
  thinking: string;
  text: string;
  /** The convs of the spaces whose box is checked. */
  spaces: readonly string[];
};

/** The spaces whose members hold the known bot: after a save, the ones to enter it from (row B16). */
export function entriesOf(known: Known): KnownSpace[] {
  const name = known.bot?.name;
  return name === undefined ? [] : known.spaces.filter((space) => space.members.includes(name));
}

/** The form's start: all empty for a new bot; the bot's known fields and the spaces whose members hold it. */
export function choiceOf(known: Known): BotChoice {
  const bot = known.bot;
  if (bot === null) return { name: "", model: "", thinking: "", text: "", spaces: [] };
  return {
    name: bot.name,
    model: bot.model,
    thinking: bot.thinking,
    text: bot.text,
    spaces: entriesOf(known).map((space) => space.conv),
  };
}

/** The choice as openbot's form draft: its avatar's seed `bot:<name>`, as the bot's row and author draw it. */
export function draftOf(choice: BotChoice): FirstAgentDraft {
  return {
    name: choice.name,
    purpose: choice.text,
    avatarSeed: `bot:${choice.name.trim()}`,
    avatarHue: null,
    suggestionId: null,
    provider: "codex",
    model: "",
  };
}

/** A space's members with `name` in or out, the others in their order; nothing else changes. */
export function membersWith(members: readonly string[], name: string, inSpace: boolean): string[] {
  if (!inSpace) return members.filter((member) => member !== name);
  return members.includes(name) ? [...members] : [...members, name];
}

/** Puts `name` into one space, its members written over a fresh read's version (row S19, evo-a1). */
export async function joinSpace(
  api: Pick<ChatApi, "listBots" | "setMembers">,
  conv: string,
  name: string,
): Promise<void> {
  const space = (await api.listBots()).spaces.find((each) => each.conv === conv);
  if (space === undefined) throw new Stale("");
  await api.setMembers(conv, membersWith(space.members, name, true), space.version);
}

/** The fields a write sends: a model or a level only when one is chosen. */
export function fieldsOf(choice: BotChoice): BotFields {
  return {
    ...(choice.model === "" ? {} : { model: choice.model }),
    ...(choice.thinking === "" ? {} : { thinking: choice.thinking }),
    text: choice.text,
  };
}

/** The step a save stopped at: the bot's own file, or one space's members. */
export type SaveStep = { kind: "bot" } | { kind: "space"; name: string };

/** A save's outcome, with what the form knows after the writes that succeeded. */
export type SaveResult = ({ ok: true } | { ok: false; step: SaveStep; error: unknown }) & { known: Known };

/** The writes a save makes. */
export type BotWrites = Pick<ChatApi, "createBot" | "updateBot" | "setMembers">;

/**
 * Saves the form from what it knows. Creating (no bot known): `createBot`. Editing: `updateBot` with
 * the known version, only when the model, thinking or text differs from what is known. Then each
 * space whose box differs from its known members: its known members plus or minus this bot, with its
 * known version. Each call runs after the one before succeeded, and what it sent and the version it
 * returned become known; the first failure stops the run and names its step. So a save after a
 * failure sends no `createBot` once the bot exists, and only what still differs.
 */
export async function saveBot(api: BotWrites, start: Known, choice: BotChoice): Promise<SaveResult> {
  let known = start;
  const name = known.bot?.name ?? choice.name.trim();
  const fields = fieldsOf(choice);
  const own = { name, model: choice.model, thinking: choice.thinking, text: choice.text };
  try {
    const bot = known.bot;
    if (bot === null) {
      known = { ...known, bot: { ...own, version: await api.createBot({ name, ...fields }) } };
    } else if (bot.model !== choice.model || bot.thinking !== choice.thinking || bot.text !== choice.text) {
      known = { ...known, bot: { ...own, version: await api.updateBot(name, { ...fields, version: bot.version }) } };
    }
  } catch (error) {
    return { ok: false, step: { kind: "bot" }, error, known };
  }
  for (const space of known.spaces) {
    const checked = choice.spaces.includes(space.conv);
    if (checked === space.members.includes(name)) continue;
    const members = membersWith(space.members, name, checked);
    try {
      const version = await api.setMembers(space.conv, members, space.version);
      known = {
        ...known,
        spaces: known.spaces.map((each) => (each.conv === space.conv ? { ...each, members, version } : each)),
      };
    } catch (error) {
      return { ok: false, step: { kind: "space", name: space.name }, error, known };
    }
  }
  return { ok: true, known };
}
