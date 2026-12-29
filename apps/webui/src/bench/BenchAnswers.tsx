// The answers of a batch side by side (k-bench-2, design N4): one column per model for the chosen run, as plain
// text or as Markdown.
//
// Callers: `BenchBatch.tsx`.
import { createSignal, For, Show } from "solid-js";
import { MarkdownMessageText } from "../conversation/MarkdownMessageText";
import { type Locale, ourText, type TextKey } from "../text";
import type { BenchBatch, BenchRun, ModelChoice } from "./api";
import { cutOff, errorSentence, modelName } from "./numbers";

const noop = () => {};

function Answer(props: {
  locale: Locale;
  batch: BenchBatch;
  model: ModelChoice;
  index: number;
  repeat: number;
  markdown: boolean;
}) {
  const text = (key: TextKey, values?: Record<string, string>) => ourText(props.locale, key, values);
  const name = () => modelName(props.model);
  const run = () => props.batch.runs.find((each) => each.modelIndex === props.index && each.repeat === props.repeat);
  const absent = () => {
    if (props.batch.status === "running") return text("bench.noAnswer");
    return text(cutOff(props.batch) ? "bench.unrecorded" : "bench.unsent");
  };
  const failed = (of: BenchRun) => {
    const error = of.error ?? "";
    const said = errorSentence(error);
    return (
      <div class="bench-answer-body" data-error>
        {text("bench.failedWith", { error: said })}
        <Show when={said !== error}>
          <pre class="bench-answer-raw">{error}</pre>
        </Show>
      </div>
    );
  };
  const answered = (of: BenchRun) => (
    <>
      <Show
        when={props.markdown}
        fallback={
          <div class="bench-answer-body message-copy" data-as="text">
            {of.answer}
          </div>
        }
      >
        <div class="bench-answer-body">
          <MarkdownMessageText
            class="message-copy message-markdown"
            body={of.answer ?? ""}
            agents={[]}
            onSelectAgent={noop}
            onOpenLink={(href) => window.open(href, "_blank", "noopener,noreferrer")}
          />
        </div>
      </Show>
      <Show when={of.stopReason === "length"}>
        <p class="genui-note bench-answer-note">{text("bench.cut")}</p>
      </Show>
    </>
  );
  return (
    <article class="bench-answer">
      <header class="bench-answer-head">
        <span class="bench-model-name">{name().name}</span>
        <span class="bench-model-route">{name().route}</span>
      </header>
      <Show when={run()} fallback={<div class="bench-answer-body bench-section-note">{absent()}</div>}>
        {(of) => <>{of().status === "error" ? failed(of()) : answered(of())}</>}
      </Show>
    </article>
  );
}

export function BenchAnswers(props: { locale: Locale; batch: BenchBatch }) {
  const text = (key: TextKey, values?: Record<string, number>) => ourText(props.locale, key, values);
  const [repeat, setRepeat] = createSignal(1);
  const [markdown, setMarkdown] = createSignal(false);
  return (
    <>
      <div class="bench-section-head">
        <h2 class="bench-section-title">{text("bench.answers")}</h2>
        <div class="bench-answer-tools">
          <fieldset class="genui-toggle" aria-label={text("bench.whichRun")}>
            <For each={Array.from({ length: props.batch.request.repeats }, (_, at) => at + 1)}>
              {(number) => (
                <button
                  type="button"
                  class="genui-tab"
                  aria-pressed={repeat() === number ? "true" : "false"}
                  onClick={() => setRepeat(number)}
                >
                  {text("bench.runN", { n: number })}
                </button>
              )}
            </For>
          </fieldset>
          <fieldset class="genui-toggle" aria-label={text("bench.showAs")}>
            <button
              type="button"
              class="genui-tab"
              aria-pressed={markdown() ? "false" : "true"}
              onClick={() => setMarkdown(false)}
            >
              {text("bench.asText")}
            </button>
            <button
              type="button"
              class="genui-tab"
              aria-pressed={markdown() ? "true" : "false"}
              onClick={() => setMarkdown(true)}
            >
              Markdown
            </button>
          </fieldset>
        </div>
      </div>
      {/* Columns that scroll sideways are reached by keyboard. */}
      <section class="bench-answers" tabindex="0" aria-label={text("bench.answers")}>
        <For each={props.batch.request.models.map((model, at) => ({ model, at }))}>
          {(column) => (
            <Answer
              locale={props.locale}
              batch={props.batch}
              model={column.model}
              index={column.at}
              repeat={repeat()}
              markdown={markdown()}
            />
          )}
        </For>
      </section>
    </>
  );
}
