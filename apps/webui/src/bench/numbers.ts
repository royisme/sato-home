// What the batch table says of each model (k-bench-2): `status` is read first, medians are of finished runs only,
// an empty number stays null for the page to say why, and runs on another basis are never mixed into one speed.
//
// Callers: `BenchTable.tsx`, `BenchBatch.tsx` and `BenchCompare.tsx`.
import { isObject, isString } from "../api-validate";
import type { BenchBatch, BenchRun, ModelChoice, TokenName } from "./api";
import { idOf } from "./draft";

export type Numbers = {
  answerTps: number | null;
  basis: BenchRun["basis"];
  answerTpsReason: BenchRun["answerTpsReason"];
  reasoningUnreported: boolean;
  overallTps: number | null;
  charsPerSecond: number | null;
  firstToken: number | null;
  firstAnswer: number | null;
  total: number | null;
  tokens: Record<Exclude<TokenName, "cacheWrite">, number | null>;
};

export type Summary = {
  batch: BenchBatch;
  index: number;
  ref: ModelChoice;
  tag?: "A" | "B";
  runs: BenchRun[];
  finished: number;
  failed: number;
  /** The level the gateway sent; null when no run says. */
  sent: string | null;
  anyway: boolean;
  /** Finished runs that have an answer speed. */
  measured: number;
  mixed: boolean;
  numbers: Numbers;
};

export function median(values: readonly (number | null)[]): number | null {
  const sorted = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  const half = sorted.length >> 1;
  const upper = sorted[half];
  if (upper === undefined) return null;
  return sorted.length % 2 === 1 ? upper : ((sorted[half - 1] ?? upper) + upper) / 2;
}

export function summarize(batch: BenchBatch, index: number, ref: ModelChoice, tag?: "A" | "B"): Summary {
  const runs = batch.runs.filter((run) => run.modelIndex === index);
  const ok = runs.filter((run) => run.status === "finished");
  const speeds = ok.filter((run) => run.answerTps !== null);
  const bases = [...new Set(speeds.map((run) => run.basis))];
  const sent = runs.find((run) => run.thinkingSent !== null)?.thinkingSent ?? null;
  const of = (read: (run: BenchRun) => number | null) => median(ok.map(read));
  return {
    batch,
    index,
    ref,
    ...(tag === undefined ? {} : { tag }),
    runs,
    finished: ok.length,
    failed: runs.filter((run) => run.status === "error").length,
    sent,
    anyway: sent === "off" && ok.some((run) => (run.tokens.reasoning ?? 0) > 0 || run.basis === "with-thinking"),
    measured: speeds.length,
    mixed: bases.length > 1,
    numbers: {
      answerTps: bases.length === 1 ? median(speeds.map((run) => run.answerTps)) : null,
      basis: bases.length === 1 ? (bases[0] ?? null) : null,
      answerTpsReason: ok[0]?.answerTpsReason ?? null,
      reasoningUnreported: speeds.some((run) => run.reasoningUnreported),
      overallTps: of((run) => run.overallTps),
      charsPerSecond: of((run) => run.charsPerSecond),
      firstToken: of((run) => run.firstToken),
      firstAnswer: of((run) => run.firstAnswer),
      total: of((run) => run.total),
      tokens: {
        input: of((run) => run.tokens.input),
        output: of((run) => run.tokens.output),
        reasoning: of((run) => run.tokens.reasoning),
        cacheRead: of((run) => run.tokens.cacheRead),
      },
    },
  };
}

export type SortKey =
  | "name"
  | "answerTps"
  | "basis"
  | "overallTps"
  | "firstToken"
  | "firstAnswer"
  | "total"
  | "input"
  | "output"
  | "reasoning"
  | "cacheRead"
  | "end";
export type Sort = { key: SortKey; down: boolean };

/** The first press of a heading puts the fastest speeds first, every other column the lowest; the next reverses. */
export const pressSort = (sort: Sort | null, key: SortKey): Sort =>
  sort?.key === key ? { key, down: !sort.down } : { key, down: key === "answerTps" || key === "overallTps" };

export function modelName(ref: { provider: string; model: string }): { name: string; route: string } {
  const id = idOf(ref);
  const cut = id.lastIndexOf("/");
  return { name: id.slice(cut + 1), route: id.slice(0, cut) };
}

function sortValue(summary: Summary, key: SortKey): string | number | null {
  const { numbers } = summary;
  if (key === "name") return modelName(summary.ref).name;
  if (key === "basis") return numbers.basis;
  if (key === "end") return summary.finished;
  if (key === "input" || key === "output" || key === "reasoning" || key === "cacheRead") return numbers.tokens[key];
  return numbers[key];
}

/** A model moves with its runs; an empty value is last both ways. Without a sort the order is the request's. */
export function sortSummaries(summaries: readonly Summary[], sort: Sort | null): Summary[] {
  if (sort === null) return [...summaries];
  return [...summaries].sort((x, y) => {
    const a = sortValue(x, sort.key);
    const b = sortValue(y, sort.key);
    if (a === null || b === null) return Number(a === null) - Number(b === null);
    const order = typeof a === "string" ? a.localeCompare(String(b)) : a - Number(b);
    return sort.down ? -order : order;
  });
}

export const speed = (value: number) => value.toFixed(1);
export const seconds = (ms: number) => (ms / 1000).toFixed(2);
export const count = (value: number) => value.toLocaleString("en-US");

/** A JSON error body's `message`, its own or its `error`'s. */
function messageOf(body: unknown): string | null {
  if (!isObject(body)) return null;
  const message = (isObject(body.error) ? body.error.message : undefined) ?? body.message;
  return isString(message) ? message : null;
}

/** The provider's own sentence: an error can be JSON whose message is JSON again. */
export function errorSentence(error: string): string {
  let text = error;
  for (;;) {
    try {
      const message = messageOf(JSON.parse(text));
      if (message === null) return text;
      text = message;
    } catch {
      return text;
    }
  }
}

/** How a batch's requests stand: ended (finished or failed), cut short by Stop, and never sent. */
export function progress(batch: BenchBatch): { all: number; ended: number; cut: number; unsent: number } {
  const all = batch.request.models.length * batch.request.repeats;
  const cut = batch.runs.filter((run) => run.status === "stopped").length;
  return { all, ended: batch.runs.length - cut, cut, unsent: all - batch.runs.length };
}

/** A batch the gateway's restart cut off has no end, so the page cannot say a request was not sent. */
export const cutOff = (batch: BenchBatch) => batch.status === "stopped" && batch.endedAt === null;
