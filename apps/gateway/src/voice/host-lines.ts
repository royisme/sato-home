// The host's own spoken lines for approval asks (i79): the gateway speaks them itself, in the
// language the owner last used, so the ask costs no model call and no model can reword what an
// approval means. Callers: voice/approval-ask.ts reads `HOST_LINES`; config.ts takes `Lang` for
// the language before the owner has spoken; s-oral-3 reads the confirm and reminder lines. The
// text lives in the i18n catalog (s-i18n-1); this file keeps only the typed shapes callers use.

import { LANGS, t, type Lang } from "../i18n/catalog";

export type { Lang };

/** The language of one heard text: Han wins, else any Latin letter, else undefined. */
export const langOf = (text: string): Lang | undefined =>
  /\p{Script=Han}/u.test(text) ? "zh" : /\p{Script=Latin}/u.test(text) ? "en" : undefined;

/** The language of the owner's own words: the last defined `langOf` of what they said. */
export class SpokenLanguage {
  private lang: Lang;

  constructor(initial: Lang) {
    this.lang = initial;
  }

  /** One STT final text; a text with no letters ("123", "…") changes nothing. */
  heard(text: string): void {
    const heard = langOf(text);
    if (heard !== undefined) this.lang = heard;
  }

  get current(): Lang {
    return this.lang;
  }
}

/** The fixed lines, per language: every one carries the request's short summary. */
const hostLines = (lang: Lang) => ({
  approvalAsk(summary: string, risk: "normal" | "high"): string {
    return t(lang, risk === "high" ? "host.approvalAsk.high" : "host.approvalAsk.normal", { summary });
  },
  /** The ask for one command outside the sandbox (s-host-2): it always asks twice. */
  hostExecAsk(summary: string): string {
    return t(lang, "host.hostExecAsk", { summary });
  },
  confirm(summary: string): string {
    return t(lang, "host.confirm", { summary });
  },
  reminder(summary: string): string {
    return t(lang, "host.reminder", { summary });
  },
});

export type HostLines = ReturnType<typeof hostLines>;

export const HOST_LINES: Record<Lang, HostLines> = Object.fromEntries(
  LANGS.map((lang) => [lang, hostLines(lang)]),
) as Record<Lang, HostLines>;
