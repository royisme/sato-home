// The batch numbers table (k-bench-2, design N3): one `tbody` per model with the median line and its runs under it,
// sorted by any heading, and "How this is measured". An empty number is said in words, never as 0.
//
// Callers: `BenchBatch.tsx` (with runs) and `BenchCompare.tsx` (medians only, tagged A and B). A test renders it.
import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import { levelText } from "../ModelsPage";
import { type Locale, ourText, type TextKey } from "../text";
import { ArrowDownWideNarrow, ArrowUpNarrowWide, Button, ChevronDown } from "../ui";
import type { BenchRun } from "./api";
import {
  count,
  cutOff,
  errorSentence,
  modelName,
  type Numbers,
  pressSort,
  type Sort,
  type SortKey,
  type Summary,
  seconds,
  sortSummaries,
  speed,
} from "./numbers";

/** The heading of each column: its words, its unit line, and whether its cells hold words. */
const COLUMNS: { key: SortKey; title: TextKey; unit?: TextKey; symbol?: string; words?: boolean }[] = [
  { key: "name", title: "bench.col.model", unit: "bench.col.modelUnit" },
  { key: "answerTps", title: "bench.col.answerTps", symbol: "tok/s" },
  { key: "basis", title: "bench.col.basis", unit: "bench.col.basisUnit", words: true },
  { key: "overallTps", title: "bench.col.overallTps", unit: "bench.col.overallUnit" },
  { key: "firstToken", title: "bench.col.firstToken", symbol: "s" },
  { key: "firstAnswer", title: "bench.col.firstAnswer", symbol: "s" },
  { key: "total", title: "bench.col.total", symbol: "s" },
  { key: "input", title: "bench.col.input", symbol: "tokens" },
  { key: "output", title: "bench.col.output", symbol: "tokens" },
  { key: "reasoning", title: "bench.col.reasoning", symbol: "tokens" },
  { key: "cacheRead", title: "bench.col.cacheRead", symbol: "tokens" },
  { key: "end", title: "bench.col.end", words: true },
];

const DEFINITIONS: [TextKey, TextKey][] = [
  ["bench.col.answerTps", "bench.def.answer"],
  ["bench.col.overallTps", "bench.def.overall"],
  ["bench.def.times", "bench.def.timesBody"],
  ["bench.def.tokens", "bench.def.tokensBody"],
  ["bench.def.chars", "bench.def.charsBody"],
  ["bench.def.median", "bench.def.medianBody"],
];

const END: Record<string, TextKey> = {
  stop: "bench.end.stop",
  length: "bench.end.length",
  aborted: "bench.end.aborted",
};

type Line = Numbers & { measured?: number; finished?: number; mixed?: boolean };

/** The basis of a speed, or why there is none. */
function basisWords(locale: Locale, line: Line): string {
  if (line.basis === null)
    return line.answerTpsReason === null ? "" : ourText(locale, `bench.why.${line.answerTpsReason}`);
  const { measured = 0, finished = 0 } = line;
  return [
    ourText(locale, `bench.basis.${line.basis}`),
    line.reasoningUnreported ? ourText(locale, "bench.mayHide") : "",
    measured < finished ? ourText(locale, "bench.measured", { measured, finished }) : "",
  ].join("");
}

/** The ten number cells of a finished run or of a median. */
function cells(locale: Locale, line: () => Line): JSX.Element {
  const why = () => <td class="bench-why">{ourText(locale, "bench.notReported")}</td>;
  const number = (read: (of: Line) => number | null, show: (value: number) => string) => (
    <Show when={read(line()) !== null} fallback={why()}>
      <td>{show(read(line()) ?? 0)}</td>
    </Show>
  );
  return (
    <>
      <Show
        when={line().answerTps !== null}
        fallback={
          <td colspan="2" class="bench-why" data-words>
            {line().mixed === true ? ourText(locale, "bench.mixed") : basisWords(locale, line())}
          </td>
        }
      >
        <td>{speed(line().answerTps ?? 0)}</td>
        <td class="bench-why" data-words>
          {basisWords(locale, line())}
        </td>
      </Show>
      <Show
        when={line().overallTps !== null}
        fallback={
          <Show when={line().charsPerSecond !== null} fallback={why()}>
            <td>
              {(line().charsPerSecond ?? 0).toFixed(0)} <span class="bench-unit">{ourText(locale, "bench.chars")}</span>
            </td>
          </Show>
        }
      >
        <td>{speed(line().overallTps ?? 0)}</td>
      </Show>
      {number((of) => of.firstToken, seconds)}
      {number((of) => of.firstAnswer, seconds)}
      {number((of) => of.total, seconds)}
      {number((of) => of.tokens.input, count)}
      {number((of) => of.tokens.output, count)}
      {number((of) => of.tokens.reasoning, count)}
      {number((of) => of.tokens.cacheRead, count)}
    </>
  );
}

/** A line that has words where its numbers would stand. */
const sentence = (words: () => string, end: () => string, error = false) => (
  <>
    <td colspan="10" class={error ? "bench-error" : undefined} data-words={error ? undefined : true}>
      <span>{words()}</span>
    </td>
    <td class={error ? "bench-error" : undefined} data-words>
      {end()}
    </td>
  </>
);

function RunRow(props: { locale: Locale; summary: Summary; repeat: number }) {
  const text = (key: TextKey, values?: Record<string, string | number>) => ourText(props.locale, key, values);
  const run = () => props.summary.runs.find((each) => each.repeat === props.repeat);
  const absent = () => {
    if (props.summary.batch.status === "running") return text("bench.noAnswerYet");
    return text(cutOff(props.summary.batch) ? "bench.notRecorded" : "bench.notSent");
  };
  const body = (of: BenchRun) => {
    if (of.status === "error")
      return sentence(
        () => errorSentence(of.error ?? ""),
        () => text("bench.failed"),
        true,
      );
    if (of.status === "stopped")
      return sentence(
        () => text("bench.cutShort", { seconds: seconds(of.total ?? 0) }),
        () => text("bench.end.aborted"),
      );
    const end = END[of.stopReason];
    return (
      <>
        {cells(props.locale, () => of)}
        <td data-words>{end === undefined ? of.stopReason : text(end)}</td>
      </>
    );
  };
  return (
    <tr class="bench-one">
      <th scope="row">{text("bench.runN", { n: props.repeat })}</th>
      <Show when={run()} fallback={sentence(absent, () => "")}>
        {(of) => <>{body(of())}</>}
      </Show>
    </tr>
  );
}

function MedianRow(props: { locale: Locale; summary: Summary }) {
  const text = (key: TextKey, values?: Record<string, string | number>) => ourText(props.locale, key, values);
  const level = (name: string) => levelText(props.locale, name);
  const name = () => modelName(props.summary.ref);
  const sent = () => props.summary.sent ?? props.summary.ref.thinking;
  const label = () => (
    <span class="bench-name" title={`${name().route}/${name().name}`}>
      <span class="bench-model-name">{name().name}</span>
      <span class="bench-model-route">
        {name().route} · {text("bench.thinking", { level: level(sent()) })}
      </span>
      <Show when={sent() !== props.summary.ref.thinking}>
        <span class="bench-warn">
          {text("bench.chose", { chosen: level(props.summary.ref.thinking), sent: level(sent()) })}
        </span>
      </Show>
      <Show when={props.summary.anyway}>
        <span class="bench-warn">{text("bench.anyway")}</span>
      </Show>
    </span>
  );
  const end = () => {
    const { finished, failed } = props.summary;
    if (finished === 0) return failed === 0 ? "" : text("bench.failedCount", { failed });
    return text("bench.medianOf", { finished }) + (failed === 0 ? "" : text("bench.andFailed", { failed }));
  };
  const none = () => {
    const { failed, batch } = props.summary;
    if (failed === batch.request.repeats) return text("bench.allFailed");
    return text(batch.status === "running" ? "bench.noneYet" : "bench.noneFinished");
  };
  return (
    <tr class="bench-median">
      <th scope="row">
        <Show when={props.summary.tag} fallback={label()}>
          <span class="bench-tagged">
            <span class="bench-tag">{props.summary.tag}</span>
            {label()}
          </span>
        </Show>
      </th>
      <Show when={props.summary.finished > 0} fallback={sentence(none, end)}>
        {cells(props.locale, () => ({
          ...props.summary.numbers,
          measured: props.summary.measured,
          finished: props.summary.finished,
          mixed: props.summary.mixed,
        }))}
        <td class="bench-why" data-words>
          {end()}
        </td>
      </Show>
    </tr>
  );
}

export function BenchTable(props: { locale: Locale; summaries: readonly Summary[]; compare?: boolean }) {
  const text = (key: TextKey) => ourText(props.locale, key);
  const [picked, setPicked] = createSignal<Sort | null>(null);
  const [open, setOpen] = createSignal(false);
  const sort = (): Sort | null => picked() ?? (props.compare === true ? { key: "name", down: false } : null);
  const press = (key: SortKey, button: HTMLElement) => {
    setPicked(pressSort(sort(), key));
    // Moving the rows must not move the focus off the heading that was pressed.
    queueMicrotask(() => button.focus());
  };
  const aria = (key: SortKey) => {
    const by = sort();
    if (by?.key !== key) return "none";
    return by.down ? "descending" : "ascending";
  };
  return (
    <>
      {/* A table that scrolls sideways is reached by keyboard. */}
      <section class="bench-table-wrap" tabindex="0" aria-label={text("bench.numbers")}>
        <table class="bench-table">
          <thead>
            <tr>
              <For each={COLUMNS}>
                {(column) => (
                  <th scope="col" data-words={column.words === true ? true : undefined} aria-sort={aria(column.key)}>
                    <button
                      type="button"
                      class="bench-sort"
                      onClick={(event) => press(column.key, event.currentTarget)}
                    >
                      <span class="bench-sort-name">
                        <Show when={sort()?.key === column.key}>
                          <Show when={sort()?.down === true} fallback={<ArrowUpNarrowWide />}>
                            <ArrowDownWideNarrow />
                          </Show>
                        </Show>
                        {text(column.title)}
                      </span>
                      <span class="bench-unit">
                        {column.unit === undefined ? (column.symbol ?? "\xa0") : text(column.unit)}
                      </span>
                    </button>
                  </th>
                )}
              </For>
            </tr>
          </thead>
          <For
            each={sortSummaries(props.summaries, sort())}
            keyed={(summary) => `${summary.tag ?? ""}${summary.index}`}
          >
            {(summary) => (
              <tbody>
                <MedianRow locale={props.locale} summary={summary()} />
                <Show when={props.compare !== true}>
                  <For each={Array.from({ length: summary().batch.request.repeats }, (_, at) => at + 1)}>
                    {(repeat) => <RunRow locale={props.locale} summary={summary()} repeat={repeat} />}
                  </For>
                </Show>
              </tbody>
            )}
          </For>
        </table>
      </section>
      <Button variant="ghost" size="sm" aria-expanded={open()} onClick={() => setOpen(!open())}>
        {text("bench.how")}
        <ChevronDown class="ha-disclosure" />
      </Button>
      <dl class="bench-defs" hidden={!open()}>
        <For each={DEFINITIONS}>
          {([term, body]) => (
            <div>
              <dt>{text(term)}</dt>
              <dd>{text(body)}</dd>
            </div>
          )}
        </For>
      </dl>
    </>
  );
}
