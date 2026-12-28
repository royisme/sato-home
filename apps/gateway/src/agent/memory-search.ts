// The `memory_search` query (k-ftssearch-1): one word-ranked list from the host's search index
// (agent/search-index.ts), refreshed before each query. It resolves the turn's scope, ranks through
// `searchIndex` and writes each hit as a line with its deterministic time, archive and space facts; what
// to search for and what a hit means stay the agent's. Caller: agent/memory.ts (`createMemoryActions`).
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { isThread, type Conv } from "../coordinator/journal";
import type { Label } from "../coordinator/threads";
import { localDay } from "../reach/quiet";
import type { Stage } from "./memory";
import { homeOf, refreshIndex, searchIndex, type IndexHit } from "./search-index";
import { tokenize } from "./text-search";

const DAY_MS = 86_400_000;
const EXCERPT_CAP = 200;
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/** The values of `memory_search`'s `scope` (k-ftssearch-1). */
export const SEARCH_SCOPES = ["here", "shared", "owner", "all"] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

/** Who said a journal line, by its kind. */
const WHO: Record<string, string> = { owner_said: "owner", agent_said: "you", summary: "summary" };

/**
 * The index scopes one search reads; `undefined` reads them all. `here` is the turn's own: a thread's key in a
 * thread, `self` in `self`, `owner` in an owner conversation or the old conversation (no `conv`). The default is
 * `here` with `shared`, and every scope in `self`.
 */
export function scopesOf(conv: Conv | undefined, scope: SearchScope | undefined): string[] | undefined {
  const here = conv !== undefined && (isThread(conv) || conv === "self") ? conv : "owner";
  if (scope === "all" || (scope === undefined && conv === "self")) return undefined;
  if (scope === undefined) return [here, "shared"];
  return [scope === "here" ? here : scope];
}

/** Dated hits of one file sit together at that file's best place, newest date first, then by line. */
function groupByDate(hits: IndexHit[]): IndexHit[] {
  const dated = (hit: IndexHit) => hit.source === "file" && hit.event_date !== null;
  const placed = new Set<string>();
  return hits.flatMap((hit) => {
    if (!dated(hit)) return [hit];
    if (placed.has(hit.path!)) return [];
    placed.add(hit.path!);
    return hits.filter((other) => dated(other) && other.path === hit.path)
      .sort((a, b) => b.event_date!.localeCompare(a.event_date!) || a.line! - b.line!);
  });
}

export async function findMemory(options: {
  runDir: string;
  personaDir: string;
  database: SqliteDatabase;
  timeZone: string;
  now: number;
  query: string;
  days?: number;
  limit?: number;
  scope?: SearchScope;
  includeArchived?: boolean;
  /** The conversation the search runs in; undefined for the old page conversation. */
  conv?: Conv;
  /** The text a conversation is named by (`threads.label`, k-spaceid-1): a thread's line shows `thread:<name>`. */
  label: Label;
  onStage: Stage;
}): Promise<string[]> {
  const startedAt = performance.now();
  const terms = tokenize(options.query);
  let hits: IndexHit[] = [];
  let refreshMs = 0;
  if (terms.length > 0) {
    try {
      await refreshIndex(options.database, options.runDir, options.personaDir);
    } catch (error) {
      // The rows indexed before still answer; the failure is named in the log.
      options.onStage("search_index_failed", { step: "refresh", message: error instanceof Error ? error.message : String(error) });
    }
    refreshMs = Math.round(performance.now() - startedAt);
    hits = groupByDate(await searchIndex(options.database, {
      terms,
      scopes: scopesOf(options.conv, options.scope),
      includeArchived: options.includeArchived === true,
      since: options.now - Math.min(options.days ?? 30, 365) * DAY_MS,
      limit: Math.min(options.limit ?? 8, 20),
    }));
  }
  const lineSeqs = hits.flatMap((hit) => hit.source === "line" && hit.seq !== null ? [hit.seq] : []);
  const kinds = new Map(lineSeqs.length === 0 ? [] : (await options.database.all<{ seq: number; kind: string }>(
    `SELECT seq, kind FROM ha_events WHERE seq IN (${lineSeqs.map(() => "?").join(", ")})`, ...lineSeqs,
  )).map((row) => [row.seq, row.kind]));
  options.onStage("memory_search", {
    hits: hits.length,
    notes: hits.filter((hit) => hit.source === "file").length,
    lines: hits.filter((hit) => hit.source === "line").length,
    turns: hits.filter((hit) => hit.source === "entry").length,
    tasks: hits.filter((hit) => hit.source === "task").length,
    refresh_ms: refreshMs,
    ms: Math.round(performance.now() - startedAt),
  });
  const home = homeOf(options.runDir, options.personaDir);
  const wanted = new Set(terms);
  return hits.map((hit) => {
    const text = hit.text.replace(/\s+/g, " ");
    const day = localDay(hit.at, options.timeZone).day;
    if (hit.source === "line") {
      return `${options.label(hit.conv!)} #${hit.seq} ${day} ${WHO[kinds.get(hit.seq!) ?? ""] ?? "you"}: ${turnExcerpt(text, wanted)}`;
    }
    if (hit.source === "entry") return `turn ${day}: ${turnExcerpt(text, wanted)}`;
    const excerpt = text.slice(0, EXCERPT_CAP);
    if (hit.source === "task") return `${hit.seq === null ? "task" : "task result"} ${day}: ${excerpt}`;
    const path = hit.path!.startsWith(`${home}/`) ? hit.path!.slice(home.length + 1) : hit.path!;
    const facts = [
      hit.event_date === null ? "" : ` dated ${hit.event_date}`,
      hit.archived === 1 ? " [archived]" : "",
      hit.scope.startsWith("thread:") ? ` ${options.label(hit.scope)}` : "",
    ].join("");
    return `${path}:${hit.line} ${day}${facts}: ${excerpt}`;
  });
}

/** Match with the same tokenizer, including singular forms, but keep the original text's offsets. */
function turnExcerpt(text: string, terms: Set<string>): string {
  for (const segment of wordSegmenter.segment(text)) {
    if (!tokenize(segment.segment).some((term) => terms.has(term))) continue;
    const start = Math.max(0, segment.index - EXCERPT_CAP / 2);
    return text.slice(start, start + EXCERPT_CAP);
  }
  return text.slice(0, EXCERPT_CAP);
}
