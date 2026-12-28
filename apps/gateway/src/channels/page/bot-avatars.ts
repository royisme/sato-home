// A bot's avatar file (k-avatar-1): `avatars/<name>.json` under the persona directory, one checked
// `BotAvatarConfig` per bot. The page's picker writes it and the page reads it back; a bloub figure is also named
// whole in the bot list, so a list of figures needs no further read. A bot's `.md` file holds the agent's words and
// goes through `editMemory`; an avatar is the owner's picture, up to 2 MB of JSON, and is replaced whole here.
// A linked `avatars/` directory or a linked avatar file is refused, never followed (D10).
//
// Callers: `bots.ts` builds the store, serves it under `/api/bots/<name>/avatar` and drops a deleted bot's file.
// A test passes a temporary persona directory.

import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { versionOf } from "../../agent/memory-write";
import { BOTS_DIR, botName } from "../../agent/persona";
import { writeAtomic } from "../../config/store";
import { MAX_AVATAR_BYTES, parseAvatarConfig, type BotAvatarConfig, type BotAvatarSummary } from "./bot-avatar-schema";

/** The directory of the avatar files, beside `bots/` under the persona directory. */
export const AVATARS_DIR = "avatars";

/** An avatar answer is not cacheable: the page reads again after every write. */
const NO_STORE = { "cache-control": "no-store" };

/** One avatar route's answer and the bot it acted on, once the name passed its rule. */
export type AvatarDone = { response: Response; name?: string };

const tooLarge = (): Response => new Response(`the avatar is larger than ${MAX_AVATAR_BYTES} bytes`, { status: 413 });

export function createAvatarStore(personaDir: string) {
  const dir = join(personaDir, AVATARS_DIR);
  const pathOf = (name: string): string => join(dir, `${name}.json`);

  /** Why the bot's avatar path may not be used, or undefined: both the directory and the file must be real or absent. */
  const unsafe = (name: string): string | undefined => {
    const folder = lstatSync(dir, { throwIfNoEntry: false });
    if (folder !== undefined && !folder.isDirectory()) return "the avatars directory is not a plain directory";
    const file = lstatSync(pathOf(name), { throwIfNoEntry: false });
    if (file !== undefined && !file.isFile()) return "the avatar file is not a plain file";
    return undefined;
  };

  /** The stored avatar and its version, or undefined when there is none or it does not read as one: a bad file never fails the bot list. */
  const read = (name: string): { config: BotAvatarConfig; version: string } | undefined => {
    if (unsafe(name) !== undefined) return undefined;
    try {
      const text = readFileSync(pathOf(name), "utf8");
      const parsed = parseAvatarConfig(JSON.parse(text));
      return "refused" in parsed ? undefined : { config: parsed.config, version: versionOf(text) };
    } catch {
      return undefined;
    }
  };

  const summaryOf = (config: BotAvatarConfig, version: string): BotAvatarSummary =>
    config.kind === "bloub" ? config : { kind: "pack", version };

  /** The 404 of a name that is no bot: the name rule first, so no path is built from a bad name. */
  const missing = (name: string): AvatarDone | undefined => {
    if (botName(name) === undefined) return { response: new Response("no such bot", { status: 404 }) };
    const bot = lstatSync(join(personaDir, BOTS_DIR, `${name}.md`), { throwIfNoEntry: false });
    return bot?.isFile() === true ? undefined : { response: new Response("no such bot", { status: 404 }), name };
  };

  return {
    /** The bot list's short form of a bot's avatar, or undefined when it has none. */
    summary: (name: string): BotAvatarSummary | undefined => {
      const stored = read(name);
      return stored === undefined ? undefined : summaryOf(stored.config, stored.version);
    },

    get: (name: string): Response => {
      const absent = missing(name);
      if (absent !== undefined) return absent.response;
      const stored = read(name);
      return stored === undefined
        ? new Response("no avatar", { status: 404 })
        : Response.json(stored.config, { headers: NO_STORE });
    },

    /** A new avatar over the old one. The size is checked before the parse, because a pack is far larger than the other routes' bodies. */
    save: async (name: string, request: Request): Promise<AvatarDone> => {
      const absent = missing(name);
      if (absent !== undefined) return absent;
      if (Number(request.headers.get("content-length") ?? 0) > MAX_AVATAR_BYTES) return { response: tooLarge(), name };
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > MAX_AVATAR_BYTES) return { response: tooLarge(), name };
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        return { response: new Response("the body is not JSON", { status: 400 }), name };
      }
      const parsed = parseAvatarConfig(raw);
      if ("refused" in parsed) return { response: new Response(parsed.refused, { status: 400 }), name };
      // The body took time to arrive: a bot deleted meanwhile must not get an avatar file back.
      const gone = missing(name);
      if (gone !== undefined) return gone;
      const bad = unsafe(name);
      if (bad !== undefined) return { response: new Response(bad, { status: 400 }), name };
      const text = JSON.stringify(parsed.config);
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        writeAtomic(pathOf(name), text);
      } catch {
        return { response: new Response("could not write the avatar file", { status: 500 }), name };
      }
      const version = versionOf(text);
      return { response: Response.json({ summary: summaryOf(parsed.config, version), version }, { headers: NO_STORE }), name };
    },

    remove: (name: string): AvatarDone => {
      const absent = missing(name);
      if (absent !== undefined) return absent;
      const bad = unsafe(name);
      if (bad !== undefined) return { response: new Response(bad, { status: 400 }), name };
      const deleted = lstatSync(pathOf(name), { throwIfNoEntry: false }) !== undefined;
      try {
        if (deleted) unlinkSync(pathOf(name));
      } catch {
        return { response: new Response("could not remove the avatar file", { status: 500 }), name };
      }
      return { response: Response.json({ deleted }, { headers: NO_STORE }), name };
    },

    /** A deleted bot's avatar goes with it, best effort: the bot is already gone, so a failure here changes no answer. */
    drop: (name: string): void => {
      try {
        if (unsafe(name) === undefined) unlinkSync(pathOf(name));
      } catch {
        // No avatar, or one that cannot be removed: the bot's delete has already succeeded.
      }
    },
  };
}
