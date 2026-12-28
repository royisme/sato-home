// The line a failed Telegram chat turn answers with, by its cause (k-webtools-1): rate limit or
// quota, timeout, a refused key, or an unreachable provider; any other cause keeps the general
// `turnFailed` line. Pure: it reads the error's name, message, code and cause, and never echoes them,
// so no key or header reaches the chat. Caller: `telegram-chat.ts`.

import type { Lang } from "../../voice/host-lines";
import { TURN_ERROR_LINES } from "./telegram-card-lines";
import { CHAT_LINES } from "./telegram-lines";

/** Each cause and the words that show it; a status code must stand alone, not inside a longer number. */
const CAUSES = [
  ["rateLimited", /\b429\b|resource[ _]exhausted|rate[ _-]?limit|too many requests|quota/],
  ["timedOut", /timeout|timed out|etimedout|aborted/],
  ["unauthorized", /\b40[13]\b|unauthori[sz]ed|forbidden|api[ _-]?key/],
  ["unavailable", /econnrefused|econnreset|enotfound|fetch failed|network|\b50[234]\b|overloaded/],
] as const;

/** The words of an error and its cause, lower case. */
function wordsOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error).toLowerCase();
  const { code, cause } = error as Error & { code?: unknown };
  return [error.name, error.message, typeof code === "string" ? code : "", cause === undefined ? "" : wordsOf(cause)].join(" ").toLowerCase();
}

export function classifyTurnError(error: unknown, lang: Lang): string {
  const words = wordsOf(error);
  const cause = CAUSES.find(([, pattern]) => pattern.test(words))?.[0];
  return cause === undefined ? CHAT_LINES[lang].turnFailed : TURN_ERROR_LINES[lang][cause];
}
