// The gateway's i18n catalog (s-i18n-1): one flat JSON file per language, `en.json` the source a
// cheap model fills the others from (`bun scripts/i18n-missing.ts <lang>` prints what a language
// still lacks). The languages are the `<lang>.json` files beside this module, read at load, so
// dropping in `fr.json` adds French with no code edit. Texts hold `{name}` placeholders; callers
// pass the values as `params`, so ids, counts and commands always come from code, never the model.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import en from "./en.json";

/** Reads every `<lang>.json` in `dir`; a file's name is its language. */
const readLocales = (dir: string): Record<string, Record<string, string>> => {
  const locales: Record<string, Record<string, string>> = {};
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    locales[name.slice(0, -".json".length)] = JSON.parse(readFileSync(join(dir, name), "utf8"));
  }
  return locales;
};

const LOCALES = readLocales(import.meta.dir);

/** The languages the catalog holds: one per locale file present, whatever its name. */
export const LANGS: Lang[] = Object.keys(LOCALES);

/** A language the catalog holds; a plain string, held to the files at runtime, not at compile. */
export type Lang = string;

/** Every catalog key; a key that is not in `en.json` is not a key. */
export type Key = keyof typeof en;

/**
 * One catalog text in `lang`, with `{name}` placeholders filled from `params`. A key a language
 * still lacks shows the English text (a half-filled locale never breaks a live conversation); a
 * key no file holds throws under test — `bun test` runs with NODE_ENV=test — while production
 * speaks the English text if one exists, else the key itself: never a crash on a live call.
 */
export const t = (lang: Lang, key: Key, params: Record<string, string | number> = {}): string => {
  const text = LOCALES[lang]?.[key] ?? en[key];
  if (text === undefined) {
    if (process.env.NODE_ENV === "test") throw new Error(`i18n: no text for key "${key}"`);
    return key;
  }
  return text.replace(/\{(\w+)\}/g, (_match: string, name: string) => String(params[name]));
};
