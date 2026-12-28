// The composer's model chip (k-webui-uxfix-1, on k-chatmodel-1's routes): a compact native select between
// the paperclip and the send control. In a space (`thread:...`) it shows the space's own model or "Default (<main>)",
// which writes `PUT /api/space-model` over the version the bots list read (null for the default); in the main
// conversation it shows the main session's model and switches it through `PUT /api/main-model`, as
// Telegram's `/model` does. The bots list is read again after each write. It never blocks typing or sending:
// only the select is disabled while its write runs, and the outcome goes to the composer's notice line.
//
// Callers: `Composer.tsx`; a test calls `modelChoice` and `switchModel` with fake routes.
import { createMemo, createSignal, For, Show } from "solid-js";
import { type BotsList, isTokenExpired, type MainSwitch, Stale } from "./api";
import { reasonOf } from "./chatStore";
import { type Locale, ourText } from "./text";
import { ChevronDown } from "./ui";

/** The model routes the chip writes; both optional, so a composer without them shows no chip. */
export type ModelApi = {
  setSpaceModel?: (conv: string, model: string | null, version: string) => Promise<string>;
  setMainModel?: (model: string) => Promise<MainSwitch>;
};

/** What the chip reads of the chat. */
export type ModelChipChat = {
  locale: Locale;
  state: () => { bots: BotsList | null };
  refreshBots?: () => Promise<void>;
  api: ModelApi;
};

/** One option of the select: the model ref written, "" for a space's default. */
export type ModelOption = { value: string; label: string };

/** The select's current value and options for one conversation. */
export type ModelChoice = { current: string; options: ModelOption[] };

/** How a switch ended, for the composer's notice line. */
export type ModelOutcome =
  | { kind: "done" }
  | { kind: "pending" }
  | { kind: "stale" }
  | { kind: "expired" }
  | { kind: "failed"; reason: string };

/** A conversation key of a space: the main conversation and the fixed ones do not start with it. */
const SPACE_PREFIX = "thread:";

/**
 * The chip's choice for `conv`, or null when it shows none: no bots list yet, no models to pick, a space
 * the list does not hold (no version to write over), or a main conversation whose model the list does not give.
 */
export function modelChoice(bots: BotsList | null, conv: string, locale: Locale): ModelChoice | null {
  if (bots === null || bots.models.length === 0) return null;
  const models = bots.models.map((model) => ({ value: model, label: model }));
  if (conv.startsWith(SPACE_PREFIX)) {
    const space = bots.spaces.find((each) => each.conv === conv);
    if (space === undefined) return null;
    const fallback = { value: "", label: ourText(locale, "model.default", { model: bots.main ?? "" }) };
    return { current: space.model ?? "", options: [fallback, ...models] };
  }
  if (bots.main === undefined) return null;
  const main = bots.main;
  return { current: main, options: bots.models.includes(main) ? models : [{ value: main, label: main }, ...models] };
}

/**
 * Writes `next` as the model of `conv` and reads the bots again. A `409` reads the bots again and ends
 * `stale`; `403 token required` ends `expired`; any other failure ends with its reason.
 */
export async function switchModel(chat: ModelChipChat, conv: string, next: string): Promise<ModelOutcome> {
  const bots = chat.state().bots;
  try {
    if (conv.startsWith(SPACE_PREFIX)) {
      const space = bots?.spaces.find((each) => each.conv === conv);
      if (space === undefined || chat.api.setSpaceModel === undefined) return { kind: "stale" };
      await chat.api.setSpaceModel(conv, next === "" ? null : next, space.version);
      await chat.refreshBots?.();
      return { kind: "done" };
    }
    if (chat.api.setMainModel === undefined) return { kind: "failed", reason: "no route" };
    const result = await chat.api.setMainModel(next);
    await chat.refreshBots?.();
    return result === "pending" ? { kind: "pending" } : { kind: "done" };
  } catch (error) {
    if (error instanceof Stale) {
      await chat.refreshBots?.();
      return { kind: "stale" };
    }
    if (isTokenExpired(error)) return { kind: "expired" };
    return { kind: "failed", reason: reasonOf(error) };
  }
}

/** A notice the composer shows for a switch; null clears it. */
export type ModelNotice = { tone: "info" | "danger"; text: string } | null;

export function ModelChip(props: {
  chat: ModelChipChat;
  conv: string;
  onNotice: (notice: ModelNotice) => void;
  onExpired: () => void;
}) {
  const [saving, setSaving] = createSignal(false);
  const choice = createMemo(() => {
    const routes = props.conv.startsWith(SPACE_PREFIX) ? props.chat.api.setSpaceModel : props.chat.api.setMainModel;
    return routes === undefined ? null : modelChoice(props.chat.state().bots, props.conv, props.chat.locale);
  });
  const label = () => ourText(props.chat.locale, "model.label");

  const change = (select: HTMLSelectElement, current: string) => {
    const next = select.value;
    if (next === current || saving()) return;
    setSaving(true);
    props.onNotice(null);
    // A rejection (a failed re-read of the bots) is a failed switch too; nothing is left unhandled.
    void switchModel(props.chat, props.conv, next)
      .catch((error: unknown) => ({ kind: "failed" as const, reason: reasonOf(error) }))
      .then((outcome) => {
        // A refused switch leaves the select on what the server still holds.
        if (outcome.kind !== "done" && outcome.kind !== "pending") select.value = current;
        if (outcome.kind === "pending")
          props.onNotice({ tone: "info", text: ourText(props.chat.locale, "model.pending") });
        if (outcome.kind === "stale") props.onNotice({ tone: "info", text: ourText(props.chat.locale, "model.stale") });
        if (outcome.kind === "expired") props.onExpired();
        if (outcome.kind === "failed") {
          props.onNotice({
            tone: "danger",
            text: ourText(props.chat.locale, "model.failed", { reason: outcome.reason }),
          });
        }
      })
      .finally(() => setSaving(false));
  };

  return (
    <Show when={choice()}>
      {(shown) => (
        <span class="webui-model-chip" data-saving={saving() ? "true" : undefined}>
          <select
            class="webui-model-select"
            aria-label={label()}
            title={`${label()}: ${shown().options.find((option) => option.value === shown().current)?.label ?? ""}`}
            aria-busy={saving() ? "true" : undefined}
            disabled={saving()}
            value={shown().current}
            onChange={(event) => change(event.currentTarget, shown().current)}
          >
            <For each={shown().options} keyed={(option) => option.value}>
              {(option) => (
                <option value={option().value} selected={option().value === shown().current}>
                  {option().label}
                </option>
              )}
            </For>
          </select>
          <ChevronDown class="webui-model-caret" aria-hidden="true" />
        </span>
      )}
    </Show>
  );
}
