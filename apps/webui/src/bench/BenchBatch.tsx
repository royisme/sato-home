// `#/bench/<batch>` (k-bench-2, design N3 and N4): one batch, read once a second while it runs, with its numbers
// and answers.
//
// Callers: `BenchPage.tsx`.
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { ChatApiDeps } from "../api";
import { reasonOf } from "../chatStore";
import { LibraryEmptyPanel, LibraryError, LibraryLoading, LibraryPageShell } from "../LibraryParts";
import { SessionExpired } from "../modelsApi";
import { pageStorage } from "../pins";
import { type Locale, ourText, type TextKey } from "../text";
import { ActivityRing, Button, ChevronDown } from "../ui";
import { type BenchBatch, BenchRefusal, fetchBatch, stopBatch } from "./api";
import { BenchAnswers } from "./BenchAnswers";
import { DeleteBatch, dateWords, Expired, modelWords, runWords, toBench } from "./BenchParts";
import { BenchTable } from "./BenchTable";
import { watchBatch } from "./batchWatch";
import { draftOf, writeDraft } from "./draft";
import { count, cutOff, progress, summarize } from "./numbers";

type Problem = { kind: "gone" } | { kind: "expired" } | { kind: "failed"; reason: string } | null;

export const problemOf = (error: unknown): NonNullable<Problem> => {
  if (error instanceof SessionExpired) return { kind: "expired" };
  if (error instanceof BenchRefusal && error.status === 404) return { kind: "gone" };
  return { kind: "failed", reason: reasonOf(error) };
};

/** The head, the table and the answers of a batch that has been read. */
export function BatchView(props: {
  locale: Locale;
  batch: BenchBatch;
  stopFailed: string | null;
  onStop: () => void;
  onAgain: () => void;
  onDelete: () => void;
}) {
  const text = (key: TextKey, values?: Record<string, string | number>) => ourText(props.locale, key, values);
  const [open, setOpen] = createSignal(false);
  const request = () => props.batch.request;
  const running = () => props.batch.status === "running";
  const limit = () => {
    const { maxTokens } = request();
    return maxTokens === undefined ? text("bench.ownLimit") : text("bench.tokenLimit", { limit: count(maxTokens) });
  };
  const head = () =>
    text("bench.head", {
      when: dateWords(props.locale, props.batch.at),
      models: modelWords(props.locale, request().models.length),
      runs: runWords(props.locale, request().repeats),
      limit: limit(),
    });
  const stopped = () => {
    const now = progress(props.batch);
    return text(cutOff(props.batch) ? "bench.cutOff" : "bench.stoppedLine", now);
  };
  const summaries = () => request().models.map((ref, index) => summarize(props.batch, index, ref));
  return (
    <>
      <div class="bench-head">
        <div>
          <h1 class="webui-lib-title" dir="auto">
            {request().prompt}
          </h1>
          <p class="webui-lib-desc">{head()}</p>
        </div>
        <div class="bench-actions">
          <Show
            when={running()}
            fallback={
              <>
                <Button variant="outline" onClick={() => props.onAgain()}>
                  {text("bench.runAgain")}
                </Button>
                <Button variant="ghost" onClick={() => props.onDelete()}>
                  {text("bench.delete")}
                </Button>
              </>
            }
          >
            <Button variant="secondary" onClick={() => props.onStop()}>
              {text("bench.stop")}
            </Button>
          </Show>
          <Show when={props.stopFailed}>
            <p class="ui-field-error" role="alert">
              {props.stopFailed}
            </p>
          </Show>
        </div>
      </div>
      <Button
        variant="ghost"
        size="sm"
        class="bench-prompt-toggle"
        aria-expanded={open()}
        onClick={() => setOpen(!open())}
      >
        {text("bench.fullPrompt")}
        <ChevronDown class="ha-disclosure" />
      </Button>
      <dl class="bench-prompt-full" hidden={!open()}>
        <div>
          <dt>{text("bench.system")}</dt>
          <dd>{request().system ?? text("bench.noSystem")}</dd>
        </div>
        <div>
          <dt>{text("bench.prompt")}</dt>
          <dd>{request().prompt}</dd>
        </div>
      </dl>
      <Show when={running()}>
        <p class="bench-progress" role="status">
          <ActivityRing state="working" />
          {text("bench.progress", { done: progress(props.batch).ended, all: progress(props.batch).all })}
        </p>
      </Show>
      <Show when={props.batch.status === "stopped"}>
        <p class="bench-progress">{stopped()}</p>
      </Show>
      <div class="bench-section-head">
        <h2 class="bench-section-title">{text("bench.numbers")}</h2>
        <p class="bench-section-note">{text("bench.medianNote")}</p>
      </div>
      <BenchTable locale={props.locale} summaries={summaries()} />
      <BenchAnswers locale={props.locale} batch={props.batch} />
    </>
  );
}

export function BenchBatchPage(props: { locale: Locale; deps: ChatApiDeps; id: string }) {
  const text = (key: TextKey) => ourText(props.locale, key);
  let live = true;
  onCleanup(() => {
    live = false;
  });
  const [batch, setBatch] = createSignal<BenchBatch | null>(null);
  const [problem, setProblem] = createSignal<Problem>(null);
  const [attempt, setAttempt] = createSignal(0);
  const [stopFailed, setStopFailed] = createSignal<string | null>(null);
  const [doomed, setDoomed] = createSignal<{ id: string; runs: number } | null>(null);
  createEffect(
    () => [props.id, attempt()] as const,
    ([id]) =>
      watchBatch(
        () => fetchBatch(props.deps, id),
        (next) => {
          setBatch(next);
          setProblem(null);
        },
        (error) => setProblem(problemOf(error)),
      ),
  );
  const reread = () => {
    setProblem(null);
    setAttempt((value) => value + 1);
  };
  const stop = async () => {
    setStopFailed(null);
    try {
      await stopBatch(props.deps, props.id);
    } catch (caught) {
      if (!live) return;
      if (caught instanceof SessionExpired) setProblem({ kind: "expired" });
      else if (caught instanceof BenchRefusal && caught.status === 409) reread();
      else setStopFailed(reasonOf(caught));
    }
  };
  const again = (of: BenchBatch) => {
    writeDraft(pageStorage(), draftOf(of.request));
    toBench();
  };
  const reason = () => {
    const now = problem();
    return now?.kind === "failed" ? now.reason : null;
  };
  const gone = () => problem()?.kind === "gone";
  return (
    <LibraryPageShell
      class="bench-page"
      columnClass="webui-lib-column bench-column"
      view="detail"
      back={{ label: text("bench.title"), onClick: toBench }}
    >
      <Show when={problem()?.kind === "expired"}>
        <Expired locale={props.locale} />
      </Show>
      <Show when={reason()}>{(said) => <LibraryError locale={props.locale} reason={said()} onRetry={reread} />}</Show>
      <Show
        when={!gone()}
        fallback={
          <LibraryEmptyPanel title={text("bench.gone")} action={{ label: text("bench.back"), onClick: toBench }} />
        }
      >
        <Show
          when={batch()}
          fallback={<Show when={problem() === null}>{<LibraryLoading locale={props.locale} />}</Show>}
        >
          {(of) => (
            <BatchView
              locale={props.locale}
              batch={of()}
              stopFailed={stopFailed()}
              onStop={() => void stop()}
              onAgain={() => again(of())}
              onDelete={() => setDoomed({ id: of().id, runs: of().runs.length })}
            />
          )}
        </Show>
      </Show>
      <DeleteBatch
        locale={props.locale}
        deps={props.deps}
        target={doomed()}
        onClose={() => setDoomed(null)}
        onDeleted={toBench}
      />
    </LibraryPageShell>
  );
}
