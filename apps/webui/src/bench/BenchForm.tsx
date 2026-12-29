// The New run form (k-bench-2, design N1). Only its Run button sends anything.
//
// Callers: `BenchHome.tsx`, which holds the draft and does the sending. A test renders it.
import { createSignal, For, Show } from "solid-js";
import { LibraryError } from "../LibraryParts";
import { levelText, modelLines } from "../ModelsPage";
import { FoundModelPicker } from "../settings/FoundModelPicker";
import { type Locale, ourText, type TextKey } from "../text";
import { Button, IconButton, Input, Textarea, ValuePicker, X } from "../ui";
import { modelWords, requestWords, runWords } from "./BenchParts";
import { checkDraft, type Draft, idOf, toggleModel } from "./draft";

/** What the Models settings offer to measure, or why they could not be read. */
export type Offered = { ids: string[]; levels: string[] } | { failed: string } | null;

/** Why the last Run did not start: another batch is running, or the server's own reason. */
export type Refusal = { kind: "busy" } | { kind: "failed"; reason: string } | null;

export function BenchForm(props: {
  locale: Locale;
  draft: Draft;
  offered: Offered;
  sending: boolean;
  refusal: Refusal;
  onDraft: (draft: Draft) => void;
  onRun: () => void;
  onOpenRunning: () => void;
  onRetryModels: () => void;
}) {
  const text = (key: TextKey, values?: Record<string, string | number>) => ourText(props.locale, key, values);
  const [picking, setPicking] = createSignal(false);
  const set = (change: Partial<Draft>) => props.onDraft({ ...props.draft, ...change });
  const ids = () => (props.offered !== null && "ids" in props.offered ? props.offered.ids : []);
  const levels = () => (props.offered !== null && "levels" in props.offered ? props.offered.levels : []);
  const broken = () => (props.offered !== null && "failed" in props.offered ? props.offered.failed : null);
  const checked = () => checkDraft(props.draft);
  const countWords = () => {
    const now = checked();
    if (!now.ready) return text(now.missing);
    return text("bench.count", {
      requests: requestWords(props.locale, now.requests),
      models: modelWords(props.locale, now.request.models.length),
      runs: runWords(props.locale, now.request.repeats),
    });
  };
  const name = (id: string) => modelLines(id).name;
  return (
    <form
      class="webui-lib-card bench-form"
      onSubmit={(event) => {
        event.preventDefault();
        props.onRun();
      }}
    >
      <div class="ui-field">
        <span class="ui-label">{text("bench.prompt")}</span>
        <Textarea
          class="bench-prompt"
          aria-label={text("bench.prompt")}
          value={props.draft.prompt}
          onValueChange={(prompt) => set({ prompt })}
        />
      </div>
      <div class="ui-field">
        <span class="ui-label">
          {text("bench.system")} <span class="bench-optional">{text("bench.optional")}</span>
        </span>
        <Textarea
          class="bench-system"
          rows={2}
          aria-label={text("bench.system")}
          value={props.draft.system}
          onValueChange={(system) => set({ system })}
        />
      </div>
      <div class="ui-field">
        <span class="ui-label">{text("bench.models")}</span>
        <Show when={props.draft.models.length > 0}>
          <ul class="bench-models">
            <For each={props.draft.models} keyed={(model) => idOf(model)}>
              {(model) => (
                <li class="bench-model">
                  <span class="bench-model-id">
                    <span class="bench-model-name">{name(idOf(model()))}</span>
                    <span class="bench-model-route">{modelLines(idOf(model())).route}</span>
                  </span>
                  <ValuePicker
                    label={text("bench.thinkingOf", { name: name(idOf(model())) })}
                    value={model().thinking}
                    options={levels()}
                    text={(level) => levelText(props.locale, level)}
                    onPick={(thinking) =>
                      set({
                        models: props.draft.models.map((each) =>
                          idOf(each) === idOf(model()) ? { ...each, thinking } : each,
                        ),
                      })
                    }
                  />
                  <IconButton
                    label={text("bench.removeOf", { name: name(idOf(model())) })}
                    onClick={() => set({ models: toggleModel(props.draft.models, idOf(model()), false) })}
                  >
                    <X />
                  </IconButton>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <FoundModelPicker
          label={text("bench.choose")}
          models={ids().map((id) => ({ id }))}
          listed={(id) => props.draft.models.some((each) => idOf(each) === id)}
          open={picking()}
          onOpenChange={setPicking}
          onToggle={(model, on) => set({ models: toggleModel(props.draft.models, model.id, on) })}
        />
        <Show when={broken()}>
          {(reason) => <LibraryError locale={props.locale} reason={reason()} onRetry={props.onRetryModels} />}
        </Show>
      </div>
      <div class="bench-pair">
        <div class="ui-field">
          <span class="ui-label">{text("bench.limit")}</span>
          <Input
            inputmode="numeric"
            aria-label={text("bench.limitLabel")}
            placeholder={text("bench.limitOwn")}
            value={props.draft.maxTokens}
            onValueChange={(maxTokens) => set({ maxTokens })}
          />
          <p class="ui-field-description">{text("bench.limitHint")}</p>
        </div>
        <div class="ui-field">
          <span class="ui-label">{text("bench.repeats")}</span>
          <Input
            inputmode="numeric"
            aria-label={text("bench.repeats")}
            value={props.draft.repeats}
            onValueChange={(repeats) => set({ repeats })}
          />
        </div>
      </div>
      <Show when={props.refusal}>
        {(refusal) => {
          const reason = () => {
            const now = refusal();
            return now.kind === "failed" ? now.reason : text("bench.busy");
          };
          return (
            <div class="bench-alert" role="alert">
              <span>{reason()}</span>
              <Show when={refusal().kind === "busy"}>
                <Button variant="outline" size="sm" onClick={() => props.onOpenRunning()}>
                  {text("bench.openIt")}
                </Button>
              </Show>
            </div>
          );
        }}
      </Show>
      <div class="bench-run">
        <p class="bench-run-count" role="status">
          {countWords()}
        </p>
        <Button type="submit" disabled={!checked().ready || props.sending}>
          {text("bench.run")}
        </Button>
      </div>
    </form>
  );
}
