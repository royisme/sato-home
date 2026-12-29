// Own discovered-model picker (k-webui-own): a collapsible panel over the models a provider probe
// found, with search filtering, select/clear-all over the visible rows, and Escape to close.
//
// Callers: `ProviderPage.tsx` opens it after a successful probe and applies toggles to its form; the Workbench's
// form (`bench/BenchForm.tsx`) picks its models with it.
import { createMemo, createSignal, For, Show } from "solid-js";
import { Button, Checkbox, Input, useText, X } from "../ui";

export type FoundModelPickerProps = {
  models: readonly { id: string }[];
  listed: (id: string) => boolean;
  full?: boolean;
  busy?: boolean;
  open: boolean;
  mount?: HTMLElement;
  onOpenChange: (open: boolean) => void;
  onToggle: (model: { id: string }, checked: boolean) => void;
  /** Without it the panel has no "Select all" and "Clear all". */
  onToggleAll?: (models: readonly { id: string }[], checked: boolean) => void;
  /** The button's and the panel's words; "{count} models found" without it. */
  label?: string;
};

export function FoundModelPicker(props: FoundModelPickerProps) {
  const { t, locale } = useText();
  const selectAllLabel = () => (locale === "zh" ? "全选" : "Select all");
  const clearAllLabel = () => (locale === "zh" ? "清空" : "Clear all");
  const label = () => props.label ?? t("customProvider.discovery.found", { count: props.models.length });
  const [query, setQuery] = createSignal("");
  const filtered = createMemo(() => {
    const needle = query().trim().toLowerCase();
    if (needle === "") return props.models;
    return props.models.filter((model) => model.id.toLowerCase().includes(needle));
  });
  // "Select all" acts on what is visible, so a filtered list never toggles models the owner hid.
  const allVisibleListed = () => filtered().length > 0 && filtered().every((model) => props.listed(model.id));
  const close = (): void => {
    setQuery("");
    props.onOpenChange(false);
  };

  return (
    <div class="ha-model-picker">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={props.busy === true}
        aria-expanded={props.open ? "true" : "false"}
        onClick={() => (props.open ? close() : props.onOpenChange(true))}
      >
        {label()}
      </Button>
      <Show when={props.open}>
        <div
          class="ha-model-picker-panel"
          role="dialog"
          aria-label={label()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              close();
            }
          }}
        >
          <div class="ha-model-picker-search">
            <Input
              aria-label={t("common.search")}
              placeholder={t("common.search")}
              value={query()}
              onValueChange={setQuery}
              autocomplete="off"
              spellcheck={false}
              disabled={props.busy === true}
            />
            <Button type="button" variant="ghost" size="icon-sm" aria-label={t("common.close")} onClick={() => close()}>
              <X aria-hidden="true" />
            </Button>
          </div>
          <Show when={props.onToggleAll !== undefined}>
            <div class="ha-model-picker-actions">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={props.busy === true || filtered().length === 0 || allVisibleListed()}
                onClick={() => props.onToggleAll?.(filtered(), true)}
              >
                {selectAllLabel()}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={props.busy === true || filtered().length === 0 || !filtered().some((m) => props.listed(m.id))}
                onClick={() => props.onToggleAll?.(filtered(), false)}
              >
                {clearAllLabel()}
              </Button>
            </div>
          </Show>
          <div class="ha-model-picker-list">
            <Show
              when={filtered().length > 0}
              fallback={<p class="ha-model-picker-empty">{t("customProvider.discovery.empty")}</p>}
            >
              <For each={filtered()} keyed={(model) => model.id}>
                {(model) => {
                  const listed = () => props.listed(model().id);
                  return (
                    <label class="ha-model-picker-row">
                      <Checkbox
                        checked={listed()}
                        disabled={props.busy === true || (props.full === true && !listed())}
                        aria-label={model().id}
                        onChange={(event) => props.onToggle(model(), event.currentTarget.checked)}
                      />
                      <span class="ha-model-picker-id" aria-hidden="true">
                        {model().id}
                      </span>
                    </label>
                  );
                }}
              </For>
            </Show>
          </div>
        </div>
      </Show>
    </div>
  );
}
