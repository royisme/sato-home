// Out-of-window recall cues (k-recall-cue-1): before a brain owner turn, a few rare terms of the owner's words are
// looked up in the existing FTS5 index (`ha_search`, agent/search-index.ts) among this conversation's own lines that
// are older than the history window and newer than its last reset. Each candidate is re-read from `ha_events` (so
// a voice reply cut by `journal.heard()` counts as heard) and scrubbed before it can match, and the turn gets one
// factual line naming where to look. No model call, no index refresh in the foreground, and no query text or
// matched text in any stage line (K12).
//
// Callers: wiring/controller.ts (`createRecallCue` as `ContextDeps.recallCue`), controller/context.ts (the call).
// A test passes an in-memory database with the migrations.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { scrubSecrets } from "../agent/memory";
import { HOST_INPUT } from "../agent/search-index";
import { tokenize } from "../agent/text-search";
import type { Stage } from "../ops/log";
import { type Conv, HISTORY_KINDS, type JournalEvent, readFloor, saidText } from "./journal";

/** Terms taken from one trigger, at most. */
export const MAX_TERMS = 4;
/** Locations one cue names, at most. */
export const MAX_HITS = 2;
/** FTS5 candidate rows read before verification. */
const CANDIDATES = 16;

/** What the context gives the cue: the owner's words, their row, and what the turn already shows. */
export type RecallCueInput = {
  conv: Conv;
  triggerText: string;
  triggerSeq: number;
  /** The rows of the assembled history; only the verbatim `HISTORY_KINDS` rows set the window's lower edge. */
  visibleHistory: readonly JournalEvent[];
  /** The text the turn already shows (summary, verbatim lines, recent notes): a term found in it is no cue. */
  visibleText: string;
};

export type RecallCueDeps = {
  database: SqliteDatabase;
  timeZone: string;
  envValues(): readonly string[];
  onStage?: Stage;
};

const URL_RE = /\bhttps?:\/\/\S+/g;
const PATH = /(?<![\w/.-])(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g;
const IDENT = /(?<![\w-])[A-Za-z_][A-Za-z0-9_-]*[A-Za-z0-9](?![\w-])/g;
const BACKTICK = /`([^`\n]{3,48})`/g;
const HAN_RUN = /\p{Script=Han}{3,}/gu;
/** Conversational filler that is never a cue, removed from a Han run before it is split. */
const FILLER = ["能不能", "可不可以", "帮我看看", "帮我看一下", "帮我", "是什么意思", "什么意思", "怎么回事", "怎么办", "为什么", "是不是", "有没有", "什么", "怎么", "一下", "知道", "觉得", "现在", "刚才", "之前", "上次", "可以", "我们", "你们", "他们", "这个", "那个"];
/** Single Han function characters a phrase is split at. */
const PARTICLES = /[的了吗呢吧啊呀是在和与我你他她它这那有就也都还要会能说把被给对从让]/u;
const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "what", "when", "where", "which", "about", "secret"]);

const isDateLike = (term: string): boolean => /^[\d\s:./-]+$/.test(term);
const isTokenLike = (term: string): boolean => /^[0-9a-f]{7,}$/i.test(term) || (term.length > 24 && /\d/.test(term) && !/[-_/.]/.test(term));

/** A code identifier: camelCase, snake_case or kebab-case, with at least two parts and six characters. */
function isIdentifier(word: string): boolean {
  if (word.length < 6 || word.length > 48 || isTokenLike(word)) return false;
  const parts = word.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[\s_-]+/).filter((part) => part !== "");
  return parts.length >= 2 && /[A-Za-z]{2,}/.test(word);
}

/** Han phrases of three or more characters, filler removed and split at function characters, at most 12 long. */
function hanPhrases(text: string): string[] {
  const found: string[] = [];
  for (const run of text.match(HAN_RUN) ?? []) {
    let rest = run;
    for (const filler of FILLER) rest = rest.split(filler).join(" ");
    for (const piece of rest.split(PARTICLES).flatMap((part) => part.split(" "))) {
      if (piece.length >= 3 && piece.length <= 12) found.push(piece);
    }
  }
  return found;
}

/**
 * Up to `MAX_TERMS` salient terms of a text, after its secrets are scrubbed (K12): file paths, code identifiers,
 * backticked spans, then Han phrases, deduplicated case-insensitively. Stop words, numbers, dates, times, URLs
 * and token-like strings are skipped.
 */
export function extractRareTerms(text: string, envValues: readonly string[] = []): string[] {
  const clean = scrubSecrets(text, envValues).replace(URL_RE, " ");
  const paths = (clean.match(PATH) ?? []).filter((path) => /[A-Za-z]/.test(path) && (/\.[A-Za-z0-9]{1,8}$/.test(path) || path.split("/").length >= 3));
  const noPaths = paths.reduce((rest, path) => rest.split(path).join(" "), clean);
  const backticked = [...noPaths.matchAll(BACKTICK)].map((match) => match[1]!.trim());
  const idents = (noPaths.replace(BACKTICK, " ").match(IDENT) ?? []).filter(isIdentifier);
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const term of [...paths, ...idents, ...backticked, ...hanPhrases(noPaths)]) {
    const key = term.toLowerCase();
    if (term.length < 3 || seen.has(key) || STOP.has(key) || isDateLike(term) || isTokenLike(term) || term.includes("[secret]")) continue;
    if (tokenize(term).length === 0) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= MAX_TERMS) break;
  }
  return terms;
}

/** An FTS5 query of quoted phrases, one per term, joined by OR. */
const matchOf = (terms: readonly string[]): string => terms.map((term) => `"${tokenize(term).join(" ").replaceAll('"', '""')}"`).join(" OR ");

const dayOf = (at: number, timeZone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));

type StoredRow = Omit<JournalEvent, "payload"> & { payload: string };

/**
 * The cue line for these words, or undefined: lines of `input.conv` with `reset < seq < oldest visible verbatim seq`
 * and `seq < triggerSeq` whose scrubbed, re-read text holds a term the turn does not show already. It never throws
 * (E3): a missing index or a database error is no cue.
 */
export async function findRecallCue(deps: RecallCueDeps, input: RecallCueInput): Promise<string | undefined> {
  if (HOST_INPUT.test(input.triggerText.trim())) return undefined;
  const oldest = input.visibleHistory.find((event) => (HISTORY_KINDS as readonly string[]).includes(event.kind))?.seq;
  if (oldest === undefined) return undefined;
  const envValues = deps.envValues();
  const shown = input.visibleText.toLowerCase();
  const terms = extractRareTerms(input.triggerText, envValues).filter((term) => !shown.includes(term.toLowerCase()));
  if (terms.length === 0) return undefined;
  const started = Date.now();
  const upper = Math.min(oldest, input.triggerSeq);
  let hits: { term: string; seq: number; at: number }[] = [];
  try {
    const { reset } = await readFloor(deps.database, input.conv);
    if (upper <= reset + 1) return undefined;
    const candidates = await deps.database.all<{ seq: number }>(
      `SELECT DISTINCT d.seq AS seq FROM ha_search JOIN ha_search_doc d ON d.id = ha_search.rowid
        WHERE ha_search MATCH ? AND d.source = 'line' AND d.conv = ? AND d.seq > ? AND d.seq < ? ORDER BY d.seq DESC LIMIT ${CANDIDATES}`,
      matchOf(terms), input.conv, reset, upper,
    );
    const seqs = candidates.map((row) => row.seq);
    const rows = seqs.length === 0 ? [] : await deps.database.all<StoredRow>(
      `SELECT * FROM ha_events WHERE conv = ? AND seq > ? AND seq < ? AND seq IN (${seqs.map(() => "?").join(", ")})
        AND kind IN (${HISTORY_KINDS.map(() => "?").join(", ")}) ORDER BY seq DESC`,
      input.conv, reset, upper, ...seqs, ...HISTORY_KINDS,
    );
    for (const row of rows) {
      const text = scrubSecrets(saidText({ kind: row.kind, payload: JSON.parse(row.payload) as Record<string, unknown> }), envValues).toLowerCase();
      const term = terms.find((candidate) => text.includes(candidate.toLowerCase()));
      if (term !== undefined) hits.push({ term, seq: row.seq, at: row.at });
      if (hits.length >= MAX_HITS) break;
    }
  } catch {
    deps.onStage?.("recall_cue", { conv: input.conv, terms: terms.length, hits: 0, ms: Date.now() - started, failed: true });
    return undefined;
  }
  deps.onStage?.("recall_cue", { conv: input.conv, terms: terms.length, hits: hits.length, ms: Date.now() - started });
  if (hits.length === 0) return undefined;
  hits = hits.reverse();
  const named = [...new Set(hits.map((hit) => hit.term))].map((term) => `"${term}"`).join(", ");
  const places = hits.map((hit) => `#${hit.seq} (${dayOf(hit.at, deps.timeZone)})`).join(", ");
  return `[recall] Earlier lines in this conversation outside the current window mention ${named}: ${places}. Use conversation_read to inspect verbatim.`;
}

/** `ContextDeps.recallCue` over these deps. */
export const createRecallCue = (deps: RecallCueDeps) => (input: RecallCueInput): Promise<string | undefined> => findRecallCue(deps, input);
