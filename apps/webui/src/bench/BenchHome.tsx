// `#/bench` (k-bench-2, design N1 and N2): the New run form beside the batches kept so far.
//
// Callers: `BenchPage.tsx`.
import { createSignal, For, onCleanup, Show } from "solid-js";
import type { ChatApiDeps } from "../api";
import { reasonOf } from "../chatStore";
import { LibraryEmptyPanel, LibraryError, LibraryLoading, LibraryPageShell } from "../LibraryParts";
import { fetchModels, SessionExpired } from "../modelsApi";
import { pageStorage } from "../pins";
import { openBenchCompare, openLibraryHash } from "../route";
import { type Locale, ourText, type TextKey } from "../text";
import { Button, Checkbox, ContextMenu, Ellipsis, RefreshCw, Trash2 } from "../ui";
import { type BenchBatch, BenchRefusal, fetchBatch, fetchBatches, startBatch } from "./api";
import { BenchForm, type Offered, type Refusal } from "./BenchForm";
import { ageWords, DeleteBatch, Expired, runWords } from "./BenchParts";
import { checkDraft, type Draft, draftOf, readDraft, writeDraft } from "./draft";
import { modelName } from "./numbers";

type History = { kind: "loading" } | { kind: "failed"; reason: string } | { kind: "ready"; batches: BenchBatch[] };

export function HistoryRow(props: {
  locale: Locale;
  batch: BenchBatch;
  now: number;
  ticked: boolean;
  full: boolean;
  onTick: (on: boolean) => void;
  onOpen: () => void;
  onAgain: () => void;
  onDelete: () => void;
}) {
  const text = (key: TextKey, values?: Record<string, string>) => ourText(props.locale, key, values);
  const running = () => props.batch.status === "running";
  const sub = () => {
    const { repeats, models } = props.batch.request;
    const values = {
      runs: runWords(props.locale, repeats),
      models: models.map((each) => modelName(each).name).join(", "),
    };
    return text(models.length > 1 ? "bench.historyEach" : "bench.historyOne", values);
  };
  const when = () => {
    if (running()) return text("bench.running");
    const age = ageWords(props.locale, props.batch.at, props.now);
    return props.batch.status === "stopped" ? text("bench.stoppedAge", { age }) : age;
  };
  return (
    <div class="bench-history-row">
      <label class="bench-pick">
        <Checkbox
          aria-label={text("bench.compareOf", { prompt: props.batch.request.prompt.slice(0, 40) })}
          checked={props.ticked}
          disabled={running() || (props.full && !props.ticked)}
          onChange={(event) => props.onTick(event.currentTarget.checked)}
        />
      </label>
      <button type="button" class="webui-lib-row webui-lib-row-btn" onClick={() => props.onOpen()}>
        <span class="webui-lib-row-text">
          <span class="webui-lib-row-title" dir="auto">
            {props.batch.request.prompt}
          </span>
          <span class="webui-lib-row-sub">{sub()}</span>
        </span>
        <span class="bench-when" data-live={running() ? true : undefined}>
          {when()}
        </span>
      </button>
      <ContextMenu.Root>
        <ContextMenu.Trigger
          as="button"
          press
          class="ui-button ui-icon-button ui-button-variant-ghost ui-button-size-icon"
          aria-label={text("bench.more")}
          title={text("bench.more")}
        >
          <Ellipsis />
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content class="bench-menu" aria-label={text("bench.more")}>
            <ContextMenu.Item onSelect={() => props.onAgain()}>
              <RefreshCw />
              {text("bench.runAgain")}
            </ContextMenu.Item>
            <Show when={!running()}>
              <ContextMenu.Item onSelect={() => props.onDelete()}>
                <Trash2 />
                {text("bench.delete")}
              </ContextMenu.Item>
            </Show>
          </ContextMenu.Content>
        </ContextMenu.Portal>
      </ContextMenu.Root>
    </div>
  );
}

export function BenchHome(props: { locale: Locale; deps: ChatApiDeps }) {
  const text = (key: TextKey, values?: Record<string, string>) => ourText(props.locale, key, values);
  let live = true;
  onCleanup(() => {
    live = false;
  });
  const [draft, setDraft] = createSignal<Draft>(readDraft(pageStorage()));
  const [offered, setOffered] = createSignal<Offered>(null);
  const [history, setHistory] = createSignal<History>({ kind: "loading" });
  const [ticked, setTicked] = createSignal<readonly string[]>([]);
  const [refusal, setRefusal] = createSignal<Refusal>(null);
  const [sending, setSending] = createSignal(false);
  const [expired, setExpired] = createSignal(false);
  const [againFailed, setAgainFailed] = createSignal<string | null>(null);
  const [doomed, setDoomed] = createSignal<{ id: string; runs: number } | null>(null);

  const sayOrExpire = (caught: unknown, say: (reason: string) => void) => {
    if (!live) return;
    if (caught instanceof SessionExpired) setExpired(true);
    else say(reasonOf(caught));
  };

  const readModels = async () => {
    setOffered(null);
    try {
      const snapshot = await fetchModels(props.deps);
      if (live) setOffered({ ids: snapshot.self.options, levels: snapshot.thinkingLevels });
    } catch (caught) {
      sayOrExpire(caught, (reason) => setOffered({ failed: reason }));
    }
  };

  const readHistory = async () => {
    setHistory({ kind: "loading" });
    try {
      const batches = await fetchBatches(props.deps);
      if (!live) return;
      setHistory({ kind: "ready", batches });
      setTicked([]);
    } catch (caught) {
      sayOrExpire(caught, (reason) => setHistory({ kind: "failed", reason }));
    }
  };

  void readModels();
  void readHistory();

  const run = async () => {
    const checked = checkDraft(draft());
    if (!checked.ready || sending()) return;
    writeDraft(pageStorage(), draft());
    setSending(true);
    setRefusal(null);
    try {
      const batch = await startBatch(props.deps, checked.request);
      if (live) openLibraryHash("bench", batch.id);
    } catch (caught) {
      if (caught instanceof BenchRefusal && caught.status === 409) {
        if (live) setRefusal({ kind: "busy" });
      } else sayOrExpire(caught, (reason) => setRefusal({ kind: "failed", reason }));
    } finally {
      if (live) setSending(false);
    }
  };

  const openRunning = async () => {
    try {
      const batches = await fetchBatches(props.deps);
      if (!live) return;
      setHistory({ kind: "ready", batches });
      const running = batches.find((each) => each.status === "running");
      if (running === undefined) setRefusal(null);
      else openLibraryHash("bench", running.id);
    } catch (caught) {
      sayOrExpire(caught, (reason) => setRefusal({ kind: "failed", reason }));
    }
  };

  /** The list cuts a prompt short, so "Run again" reads the batch whole. It sends nothing. */
  const runAgain = async (id: string) => {
    setAgainFailed(null);
    try {
      const batch = await fetchBatch(props.deps, id);
      if (!live) return;
      const next = draftOf(batch.request);
      writeDraft(pageStorage(), next);
      setDraft(next);
      setRefusal(null);
    } catch (caught) {
      sayOrExpire(caught, setAgainFailed);
    }
  };

  const batches = () => {
    const now = history();
    return now.kind === "ready" ? now.batches : [];
  };
  const failed = () => {
    const now = history();
    return now.kind === "failed" ? now.reason : null;
  };
  const tick = (id: string, on: boolean) => setTicked(on ? [...ticked(), id] : ticked().filter((each) => each !== id));
  const compare = () => {
    // A is the one higher in the list: the newer of the two.
    const [a, b] = batches().filter((each) => ticked().includes(each.id));
    if (a !== undefined && b !== undefined) openBenchCompare(a.id, b.id);
  };

  return (
    <LibraryPageShell class="bench-page" columnClass="webui-lib-column bench-column">
      <h1 class="webui-lib-title">{text("bench.title")}</h1>
      <p class="webui-lib-desc">{text("bench.desc")}</p>
      <div class="bench-home">
        <BenchForm
          locale={props.locale}
          draft={draft()}
          offered={offered()}
          sending={sending()}
          refusal={refusal()}
          onDraft={setDraft}
          onRun={run}
          onOpenRunning={openRunning}
          onRetryModels={readModels}
        />
        <section>
          <div class="bench-history-head">
            <h2 class="bench-section-title">{text("bench.history")}</h2>
            <Show when={batches().length > 0}>
              <span class="bench-tagged">
                <span class="bench-section-note">{ticked().length === 0 ? text("bench.tickTwo") : ""}</span>
                <Button variant="outline" size="sm" disabled={ticked().length !== 2} onClick={compare}>
                  {text("bench.compare")}
                </Button>
              </span>
            </Show>
          </div>
          <Show when={expired()}>
            <Expired locale={props.locale} />
          </Show>
          <Show when={againFailed()}>
            {(reason) => (
              <p class="bench-alert" role="alert">
                {text("read.failed", { reason: reason() })}
              </p>
            )}
          </Show>
          <Show when={history().kind === "loading" && !expired()}>
            <LibraryLoading locale={props.locale} />
          </Show>
          <Show when={failed()}>
            {(reason) => <LibraryError locale={props.locale} reason={reason()} onRetry={readHistory} />}
          </Show>
          <Show when={history().kind === "ready" && batches().length === 0}>
            <LibraryEmptyPanel title={text("bench.none")} body={text("bench.noneBody")} />
          </Show>
          <Show when={batches().length > 0}>
            <div class="webui-lib-card">
              <For each={batches()} keyed={(batch) => batch.id}>
                {(batch) => (
                  <HistoryRow
                    locale={props.locale}
                    batch={batch()}
                    now={Date.now()}
                    ticked={ticked().includes(batch().id)}
                    full={ticked().length === 2}
                    onTick={(on) => tick(batch().id, on)}
                    onOpen={() => openLibraryHash("bench", batch().id)}
                    onAgain={() => void runAgain(batch().id)}
                    onDelete={() => setDoomed({ id: batch().id, runs: batch().runs.length })}
                  />
                )}
              </For>
            </div>
          </Show>
        </section>
      </div>
      <DeleteBatch
        locale={props.locale}
        deps={props.deps}
        target={doomed()}
        onClose={() => setDoomed(null)}
        onDeleted={() => void readHistory()}
      />
    </LibraryPageShell>
  );
}
