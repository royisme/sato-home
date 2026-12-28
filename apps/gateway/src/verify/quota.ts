// The quota case (s-quota-2): task-round.ts writes every failed result's own words as one
// `task_failed_text` stage line (scrubbed, 300 characters), so the ndjson mirror collects the
// real limit texts the parser (agent/usage-limit.ts) had only been shown invented ones for. The
// case scans the window the mirror itself keeps and turns each real sample into a fact: a
// limit-like text that does not parse is a failure the lead fixes by hand (a failing sample in
// usage-limit.test.ts), and no sample yet is no verdict.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseUsageLimit } from "../agent/usage-limit";
import type { VerifyCase, VerifyOutcome } from "./run";

/** How many days of the mirror the case scans: the window `pruneNdjson` keeps (ops/log.ts). */
const SCAN_DAYS = 14;

/** A failed text is limit-like when it names a usage limit, a rate limit, a quota, a 429 or a reset. */
const LIMIT_LIKE = /usage limit|rate limit|quota|429|resets? (at|in)/i;

/** Every `task_failed_text` the window's ndjson files hold, in file and line order. */
const failedTexts = (home: string, now: Date): string[] => {
  const logsDir = join(home, "logs");
  let names: string[];
  try {
    names = readdirSync(logsDir);
  } catch {
    // No logs directory: no sample was ever collected.
    return [];
  }
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const texts: string[] = [];
  for (const name of names) {
    const day = /^gateway-(\d{4}-\d{2}-\d{2})\.ndjson$/.exec(name)?.[1];
    if (day === undefined) continue;
    const file = new Date(`${day}T00:00:00`);
    if (Number.isNaN(file.getTime())) continue;
    // The same arithmetic pruneNdjson uses, so the case scans exactly what the mirror kept.
    if (Math.round((today.getTime() - file.getTime()) / 86_400_000) > SCAN_DAYS) continue;
    for (const line of readFileSync(join(logsDir, name), "utf8").split("\n")) {
      if (line === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue; // a line that does not parse is the log case's failure, not this case's
      }
      const fields = (parsed as { fields?: { stage?: unknown; text?: unknown } }).fields;
      if (fields?.stage === "task_failed_text" && typeof fields.text === "string") texts.push(fields.text);
    }
  }
  return texts;
};

/** Ok when every limit-like text parses to a reset, fail naming the first one that does not. */
export const quota: VerifyCase = async (deps): Promise<VerifyOutcome> => {
  const samples = failedTexts(deps.home, new Date(deps.now())).filter((text) => LIMIT_LIKE.test(text));
  if (samples.length === 0)
    return { status: "unknown", reason: `no limit-like task_failed_text in the last ${SCAN_DAYS} days` };
  for (const text of samples) {
    if (parseUsageLimit(text, deps.now(), deps.timeZone) === undefined)
      return { status: "fail", reason: `a limit text names no time the parser reads: ${text}` };
  }
  return { status: "ok", reason: `${samples.length} limit text${samples.length === 1 ? "" : "s"}, every one parses` };
};
