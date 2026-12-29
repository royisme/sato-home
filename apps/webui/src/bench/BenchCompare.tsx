// `#/bench/<a>/<b>` (k-bench-2, design N5): the settings of two batches side by side, then one table of medians.
//
// Callers: `BenchPage.tsx`. A test renders `CompareView`.
import { createEffect, createSignal, For, Show } from "solid-js";
import type { ChatApiDeps } from "../api";
import { LibraryEmptyPanel, LibraryError, LibraryLoading, LibraryPageShell } from "../LibraryParts";
import { openLibraryHash } from "../route";
import { type Locale, ourText, type TextKey } from "../text";
import { type BenchBatch, fetchBatch } from "./api";
import { problemOf } from "./BenchBatch";
import { dateWords, Expired, toBench } from "./BenchParts";
import { BenchTable } from "./BenchTable";
import { count, summarize } from "./numbers";

export function CompareView(props: { locale: Locale; a: BenchBatch; b: BenchBatch }) {
  const text = (key: TextKey, values?: Record<string, string>) => ourText(props.locale, key, values);
  const sides = () => [
    { tag: "A" as const, batch: props.a },
    { tag: "B" as const, batch: props.b },
  ];
  const settings = (of: BenchBatch) => [
    of.request.prompt,
    of.request.system ?? text("bench.noSystem"),
    of.request.maxTokens === undefined
      ? text("bench.limitOwn")
      : text("bench.tokens", { n: count(of.request.maxTokens) }),
    String(of.request.repeats),
  ];
  const NAMES: TextKey[] = ["bench.prompt", "bench.system", "bench.limit", "bench.runsEach"];
  const rows = () => {
    const a = settings(props.a);
    const b = settings(props.b);
    return NAMES.map((key, at) => ({ key, a: a[at] ?? "", b: b[at] ?? "" }));
  };
  const summaries = () =>
    sides().flatMap(({ tag, batch }) => batch.request.models.map((ref, index) => summarize(batch, index, ref, tag)));
  return (
    <>
      <div class="webui-lib-card webui-lib-block">
        <table class="bench-settings">
          <thead>
            <tr>
              <td />
              <For each={sides()} keyed={(side) => side.tag}>
                {(side) => (
                  <th scope="col">
                    <span class="bench-tagged">
                      <span class="bench-tag">{side().tag}</span>
                      <button
                        type="button"
                        class="webui-lib-back bench-time"
                        onClick={() => openLibraryHash("bench", side().batch.id)}
                      >
                        {dateWords(props.locale, side().batch.at)}
                      </button>
                    </span>
                  </th>
                )}
              </For>
            </tr>
          </thead>
          <tbody>
            <For each={rows()} keyed={(row) => row.key}>
              {(row) => (
                <tr data-differs={row().a === row().b ? undefined : true}>
                  <th scope="row">
                    {text(row().key)}
                    <Show when={row().a !== row().b}>
                      <span class="bench-differs">{text("bench.differs")}</span>
                    </Show>
                  </th>
                  <td>{row().a}</td>
                  <td>{row().b}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
      <div class="bench-section-head">
        <h2 class="bench-section-title">{text("bench.numbers")}</h2>
      </div>
      <BenchTable locale={props.locale} summaries={summaries()} compare />
    </>
  );
}

type Load = { kind: "loading" } | { kind: "ready"; a: BenchBatch; b: BenchBatch } | ReturnType<typeof problemOf>;

export function BenchCompare(props: { locale: Locale; deps: ChatApiDeps; a: string; b: string }) {
  const text = (key: TextKey) => ourText(props.locale, key);
  const [load, setLoad] = createSignal<Load>({ kind: "loading" });
  const [attempt, setAttempt] = createSignal(0);
  createEffect(
    () => [props.a, props.b, attempt()] as const,
    ([a, b]) => {
      let live = true;
      setLoad({ kind: "loading" });
      Promise.all([fetchBatch(props.deps, a), fetchBatch(props.deps, b)]).then(
        ([first, second]) => live && setLoad({ kind: "ready", a: first, b: second }),
        (error: unknown) => live && setLoad(problemOf(error)),
      );
      return () => {
        live = false;
      };
    },
  );
  const ready = () => {
    const now = load();
    return now.kind === "ready" ? now : null;
  };
  const reason = () => {
    const now = load();
    return now.kind === "failed" ? now.reason : null;
  };
  return (
    <LibraryPageShell
      class="bench-page"
      columnClass="webui-lib-column bench-column"
      view="detail"
      back={{ label: text("bench.title"), onClick: toBench }}
    >
      <h1 class="webui-lib-title">{text("bench.two")}</h1>
      <p class="webui-lib-desc">{text("bench.twoDesc")}</p>
      <Show when={load().kind === "loading"}>
        <LibraryLoading locale={props.locale} />
      </Show>
      <Show when={load().kind === "expired"}>
        <Expired locale={props.locale} />
      </Show>
      <Show when={reason()}>
        {(said) => (
          <LibraryError locale={props.locale} reason={said()} onRetry={() => setAttempt((value) => value + 1)} />
        )}
      </Show>
      <Show when={load().kind === "gone"}>
        <div class="webui-lib-block">
          <LibraryEmptyPanel title={text("bench.gone")} action={{ label: text("bench.back"), onClick: toBench }} />
        </div>
      </Show>
      <Show when={ready()}>{(both) => <CompareView locale={props.locale} a={both().a} b={both().b} />}</Show>
    </LibraryPageShell>
  );
}
