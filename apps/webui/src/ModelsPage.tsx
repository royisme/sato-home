// Settings' Models section (k-models-control-1): every model layer in one place, read from `GET /api/models` when
// the section opens and on the header's Refresh (`reads`), and switched one control at a time through `PUT /api/models`. Four groups:
// Conversation (main brain, self, voice mouth with its switch, hearing judge with Off), Execution & media (task,
// vision, STT, TTS), Web search (engine with the keys that are set, grounding model) and Security, the reviewer
// chain shown read-only (owner-only, changed with `homeagent config` on the Mac). Each control is disabled while it
// saves, goes back to the old value on an error, and says what happened (saved, applies after the current turn,
// the server's reason, or a session that expired with Reload). `ModelsView` only renders.
//
// Callers: `Settings.tsx` renders `ModelsPage` in its Models section; `BotForm.tsx` uses `modelLines` and `levelText`.
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { ChatApiDeps } from "./api";
import { fetchModels, type ModelsAction, type ModelsSnapshot, putModels, SessionExpired } from "./modelsApi";
import { type Locale, ourText, type TextKey } from "./text";
import {
  Button,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
  Switch,
  ValuePicker,
} from "./ui";

export type RowStatus =
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "pending" }
  | { kind: "error"; reason: string }
  | { kind: "expired" };
export type ModelsState =
  | { kind: "loading" }
  | { kind: "expired" }
  | { kind: "error"; reason: string }
  | { kind: "ready"; models: ModelsSnapshot };
type Act = (key: string, action: ModelsAction, revert: () => void) => void;

const FOLLOW = "";
/** How long "Saved" stands beside a row's title. */
const SAVED_MS = 3000;
const PICK_TEXT: Record<"controller" | "mouth" | "task" | "vision" | "stt" | "tts", TextKey> = {
  controller: "models.controller",
  mouth: "models.mouth",
  task: "models.task",
  vision: "models.vision",
  stt: "models.stt",
  tts: "models.tts",
};
const LEVEL_TEXT: Record<string, TextKey> = {
  off: "models.level.off",
  minimal: "models.level.minimal",
  low: "models.level.low",
  medium: "models.level.medium",
  high: "models.level.high",
  xhigh: "models.level.xhigh",
  max: "models.level.max",
};

/** A thinking level in the page's words; one we have no word for as it is. */
export function levelText(locale: Locale, level: string): string {
  const key = LEVEL_TEXT[level];
  return key === undefined ? level : ourText(locale, key);
}

/** A model id as the row shows it: the model's name, then its route (k-webui-settings-1). */
export function modelLines(id: string): { name: string; route?: string } {
  const cut = id.lastIndexOf("/");
  return cut <= 0 ? { name: id } : { name: id.slice(cut + 1), route: id.slice(0, cut) };
}

/** The statuses without the finished ones of `key`'s row, so the row shows the newest: a row's controls are `key`,
 * `thinking:key` and `key_enabled`. */
function withoutRow(status: Record<string, RowStatus>, key: string): Record<string, RowStatus> {
  const row = (of: string) => of.replace(/^thinking:|_enabled$/g, "");
  return Object.fromEntries(
    Object.entries(status).filter(([other, now]) => row(other) !== row(key) || now.kind === "saving"),
  );
}

function Row(props: {
  locale: Locale;
  title: string;
  hint?: string;
  status?: RowStatus;
  onReload: () => void;
  children: JSX.Element;
}) {
  const t = (key: TextKey, values?: Record<string, string>) => ourText(props.locale, key, values);
  const status = () => props.status;
  const line = () => {
    const now = status();
    if (now === undefined) return null;
    if (now.kind === "saving") return t("models.saving");
    if (now.kind === "saved") return t("models.saved");
    if (now.kind === "pending") return t("models.pending");
    if (now.kind === "error") return t("models.error", { reason: now.reason });
    return t("models.expired");
  };
  /** Short words stand beside the title; a reason goes under the hint. */
  const beside = () => {
    const kind = status()?.kind;
    return kind === "saving" || kind === "saved" || kind === "pending";
  };
  return (
    <Item class="models-row">
      <ItemContent>
        <div class="models-row-head">
          <ItemTitle>{props.title}</ItemTitle>
          {beside() ? (
            <span class="models-status" data-kind={status()?.kind} role="status">
              {line()}
            </span>
          ) : null}
        </div>
        {props.hint === undefined ? null : <ItemDescription>{props.hint}</ItemDescription>}
        {line() === null || beside() ? null : (
          <span class="models-status" data-kind={status()?.kind} role={status()?.kind === "error" ? "alert" : "status"}>
            {line()}
            {status()?.kind === "expired" ? (
              <Button type="button" variant="outline" size="sm" onClick={props.onReload}>
                {t("models.reload")}
              </Button>
            ) : null}
          </span>
        )}
      </ItemContent>
      <ItemActions class="models-row-controls">{props.children}</ItemActions>
    </Item>
  );
}

function Groups(props: {
  locale: Locale;
  models: ModelsSnapshot;
  status: Record<string, RowStatus>;
  onAction: Act;
  onReload: () => void;
  onMeasure?: (id: string) => void;
}) {
  const t = (key: TextKey, values?: Record<string, string | number>) => ourText(props.locale, key, values);
  const m = () => props.models;
  /** "Measure" opens the Workbench for a model it offers (k-bench-2); it sends nothing. */
  const measure = (model: string | null) => (
    <Show when={props.onMeasure !== undefined && model !== null && m().self.options.includes(model)}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={t("bench.measureOf", { name: modelLines(model ?? "").name })}
        onClick={() => props.onMeasure?.(model ?? "")}
      >
        {t("bench.measure")}
      </Button>
    </Show>
  );
  const busy = (key: string) => props.status[key]?.kind === "saving";
  const thinking = (layer: "controller" | "self" | "mouth", value: string) => (
    <ValuePicker
      class="models-thinking"
      label={t("models.thinking")}
      value={value}
      options={m().thinkingLevels}
      text={(level) => levelText(props.locale, level)}
      disabled={busy(`thinking:${layer}`)}
      onPick={(next, revert) => props.onAction(`thinking:${layer}`, { target: "thinking", layer, level: next }, revert)}
    />
  );
  const localHint = (ref: { loaded?: string | null }) =>
    ref.loaded === undefined
      ? null
      : ref.loaded === null
        ? t("models.localNoName")
        : t("models.localLoaded", { model: ref.loaded });
  const row = (key: string, title: TextKey, hint: string | null, children: JSX.Element) => (
    <Row
      locale={props.locale}
      title={t(title)}
      {...(hint === null ? {} : { hint })}
      status={props.status[key] ?? props.status[`thinking:${key}`] ?? props.status[`${key}_enabled`]}
      onReload={props.onReload}
    >
      {children}
    </Row>
  );
  const pick = (
    key: "controller" | "mouth" | "task" | "vision" | "stt" | "tts",
    value: string,
    options: string[],
    disabled = false,
  ) => (
    <ValuePicker
      class="models-value"
      label={t(PICK_TEXT[key])}
      lines={modelLines}
      value={value}
      options={options}
      disabled={disabled || busy(key)}
      onPick={(next, revert) => props.onAction(key, { target: key, model: next }, revert)}
    />
  );
  const id = (ref: { provider: string; model: string }) => `${ref.provider}/${ref.model}`;
  const keys = () => m().webSearch.configuredEngines;
  return (
    <>
      <section class="models-group" aria-label={t("models.group.conversation")} data-pairs="true">
        <h3 class="ui-settings-section-heading">{t("models.group.conversation")}</h3>
        <ItemGroup>
          {row(
            "controller",
            "models.controller",
            t("models.controller.hint"),
            <>
              {measure(id(m().controller))}
              {pick("controller", id(m().controller), m().controller.options)}
              {thinking("controller", m().controller.thinking)}
            </>,
          )}
          {row(
            "self",
            "models.self",
            t("models.self.hint"),
            <>
              {measure(m().self.model)}
              <ValuePicker
                class="models-value"
                label={t("models.self")}
                value={m().self.model ?? FOLLOW}
                options={[FOLLOW, ...m().self.options]}
                text={(option) => (option === FOLLOW ? t("models.followMain") : option)}
                lines={(option) => (option === FOLLOW ? { name: t("models.followMain") } : modelLines(option))}
                disabled={busy("self")}
                onPick={(next, revert) =>
                  props.onAction("self", { target: "self", model: next === FOLLOW ? null : next }, revert)
                }
              />
              {thinking("self", m().self.thinking)}
            </>,
          )}
          {row(
            "mouth",
            "models.mouth",
            t("models.mouth.hint"),
            <>
              <Switch
                label={t("models.mouth")}
                checked={m().mouth.enabled}
                disabled={busy("mouth_enabled")}
                onChange={(enabled) => props.onAction("mouth_enabled", { target: "mouth_enabled", enabled }, () => {})}
              />
              {measure(id(m().mouth))}
              {pick("mouth", id(m().mouth), m().mouth.options)}
              {thinking("mouth", m().mouth.thinking)}
            </>,
          )}
          {row(
            "judge",
            "models.judge",
            t("models.judge.hint"),
            <>
              {measure(m().judge.model)}
              <ValuePicker
                class="models-value"
                label={t("models.judge")}
                value={m().judge.model}
                options={m().judge.options}
                text={(option) => (option === "off" ? t("models.judge.off") : option)}
                lines={(option) => (option === "off" ? { name: t("models.judge.off") } : modelLines(option))}
                disabled={busy("judge")}
                onPick={(next, revert) => props.onAction("judge", { target: "judge", model: next }, revert)}
              />
            </>,
          )}
        </ItemGroup>
      </section>
      <section class="models-group" aria-label={t("models.group.execution")}>
        <h3 class="ui-settings-section-heading">{t("models.group.execution")}</h3>
        <ItemGroup>
          {row(
            "task",
            "models.task",
            t(m().task.editable ? "models.task.hint" : "models.task.fixed"),
            <>
              {measure(m().task.editable ? m().task.model : null)}
              {pick("task", m().task.editable ? m().task.model : m().task.kind, m().task.options, !m().task.editable)}
            </>,
          )}
          {row(
            "vision",
            "models.vision",
            null,
            <>
              {measure(m().vision.model)}
              {pick("vision", m().vision.model, m().vision.options)}
            </>,
          )}
          {row("stt", "models.stt", localHint(m().stt), pick("stt", id(m().stt), m().stt.options))}
          {row("tts", "models.tts", localHint(m().tts), pick("tts", id(m().tts), m().tts.options))}
        </ItemGroup>
      </section>
      <section class="models-group" aria-label={t("models.group.search")}>
        <h3 class="ui-settings-section-heading">{t("models.group.search")}</h3>
        <ItemGroup>
          <Row
            locale={props.locale}
            title={t("models.engine")}
            hint={
              keys().length === 0 ? t("models.engine.noKeys") : t("models.engine.keys", { list: keys().join(", ") })
            }
            status={props.status.engine}
            onReload={props.onReload}
          >
            <ValuePicker
              class="models-value"
              label={t("models.engine")}
              value={m().webSearch.engine}
              options={m().webSearch.engines}
              text={(option) => (keys().includes(option) ? t("models.engine.withKey", { name: option }) : option)}
              disabled={busy("engine")}
              onPick={(next, revert) => props.onAction("engine", { target: "web_search", engine: next }, revert)}
            />
          </Row>
          <Row
            locale={props.locale}
            title={t("models.grounding")}
            status={props.status.grounding}
            onReload={props.onReload}
          >
            <ValuePicker
              class="models-value"
              label={t("models.grounding")}
              value={m().webSearch.model}
              options={["", ...m().webSearch.modelOptions.filter((option) => option !== "")]}
              text={(option) =>
                option === "" ? t("models.grounding.default", { model: m().webSearch.defaultModel }) : option
              }
              disabled={busy("grounding")}
              onPick={(next, revert) => props.onAction("grounding", { target: "web_search", model: next }, revert)}
            />
          </Row>
        </ItemGroup>
      </section>
      <section class="models-group" aria-label={t("models.group.security")} data-readonly="true">
        <h3 class="ui-settings-section-heading">{t("models.group.security")}</h3>
        <ItemGroup>
          <Item class="models-row">
            <ItemContent>
              <ItemTitle>{t("models.reviewer")}</ItemTitle>
              <ItemDescription>{t("models.reviewer.note")}</ItemDescription>
            </ItemContent>
            <div class="models-readonly">
              <span>{m().reviewer.models.join(t("models.reviewer.then"))}</span>
              <ItemDescription>{t("models.reviewer.max", { n: m().reviewer.maxPerTask })}</ItemDescription>
            </div>
          </Item>
        </ItemGroup>
      </section>
    </>
  );
}

export function ModelsView(props: {
  locale: Locale;
  state: ModelsState;
  status: Record<string, RowStatus>;
  onAction: Act;
  onRetry: () => void;
  onReload: () => void;
  onMeasure?: (id: string) => void;
}) {
  const t = (key: TextKey, values?: Record<string, string>) => ourText(props.locale, key, values);
  const state = () => props.state;
  const models = () => {
    const now = state();
    return now.kind === "ready" ? now.models : null;
  };
  const failure = () => {
    const now = state();
    return now.kind === "error" ? now.reason : null;
  };
  return (
    <div class="models-page">
      {state().kind === "loading" ? (
        <p class="models-note" role="status">
          {t("models.loading")}
        </p>
      ) : null}
      {state().kind === "expired" ? (
        <div class="models-error">
          <p class="ui-field-error" role="alert">
            {t("models.expired")}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={props.onReload}>
            {t("models.reload")}
          </Button>
        </div>
      ) : null}
      {failure() === null ? null : (
        <div class="models-error">
          <p class="ui-field-error" role="alert">
            {t("models.failed", { reason: failure() ?? "" })}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={props.onRetry}>
            {t("models.retry")}
          </Button>
        </div>
      )}
      {(() => {
        const ready = models();
        return ready === null ? null : (
          <Groups
            locale={props.locale}
            models={ready}
            status={props.status}
            onAction={props.onAction}
            onReload={props.onReload}
            onMeasure={props.onMeasure}
          />
        );
      })()}
    </div>
  );
}

export function ModelsPage(props: {
  locale: Locale;
  deps: ChatApiDeps;
  reads: number;
  onMeasure?: (id: string) => void;
}) {
  const [state, setState] = createSignal<ModelsState>({ kind: "loading" });
  const [status, setStatus] = createSignal<Record<string, RowStatus>>({});
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let live = true;
  let generation = 0;
  onCleanup(() => {
    live = false;
    for (const timer of timers) clearTimeout(timer);
  });
  const mark = (key: string, next: RowStatus) => {
    setStatus({ ...withoutRow(status(), key), [key]: next });
    if (next.kind !== "saved") return;
    const clear = setTimeout(() => {
      if (live && status()[key] === next) setStatus(withoutRow(status(), key));
    }, SAVED_MS);
    timers.add(clear);
  };
  const load = () => {
    generation += 1;
    const mine = generation;
    setState({ kind: "loading" });
    fetchModels(props.deps)
      .then((models) => {
        if (live && mine === generation) setState({ kind: "ready", models });
      })
      .catch((failure: unknown) => {
        if (!live || mine !== generation) return;
        if (failure instanceof SessionExpired) setState({ kind: "expired" });
        else setState({ kind: "error", reason: failure instanceof Error ? failure.message : String(failure) });
      });
  };
  const act: Act = (key, action, revert) => {
    mark(key, { kind: "saving" });
    putModels(props.deps, action)
      .then(({ result, models }) => {
        if (!live) return;
        setState({ kind: "ready", models });
        mark(key, { kind: result === "pending" ? "pending" : "saved" });
      })
      .catch((failure: unknown) => {
        if (!live) return;
        revert();
        mark(
          key,
          failure instanceof SessionExpired
            ? { kind: "expired" }
            : { kind: "error", reason: failure instanceof Error ? failure.message : String(failure) },
        );
      });
  };
  createEffect(() => props.reads, load);
  return (
    <ModelsView
      locale={props.locale}
      state={state()}
      status={status()}
      onAction={act}
      onRetry={load}
      onReload={() => window.location.reload()}
      onMeasure={props.onMeasure}
    />
  );
}
