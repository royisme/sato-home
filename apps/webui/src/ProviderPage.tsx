// One provider block's page in Settings > AI providers (k-provform-1, rows P10-P16): option (c)'s fixed fields in
// openbot's custom provider form (`CustomProviderDialog.tsx:487-782`, its `Field`, `Input` and models rows), with no
// placeholder and nothing preset (`docs/arch/providers.md:12`), then the copied `DangerZone`. What it sends and when
// is `providerForm.ts`: each write carries the version of the reading the form was filled from, or took in a Test.
// The key field shows only while `keysPage` is on and is emptied after every save and refill; no text this page
// shows holds a typed key, and it writes nothing to the console.
//
// Callers: `ProvidersPage.tsx`, while a block's page (or a new one) is open.
import { createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { ChatApi } from "./api";
import {
  apiChoices,
  canSave,
  canTest,
  dropsKey,
  emptyForm,
  type Filled,
  filledOf,
  formOf,
  keyWord,
  type Message,
  messageText,
  type Outcome,
  type ProviderForm,
  type ProvidersList,
  type ProviderTest,
  removeProvider,
  saveProvider,
  testLines,
  testProvider,
  withModel,
  withTyped,
} from "./providerForm";
import { FoundModelPicker } from "./settings/FoundModelPicker";
import { DangerZone } from "./settings/SettingsShell";
import { type Locale, ourText, type TextKey } from "./text";
import {
  Button,
  Field,
  IconButton,
  Input,
  RefreshCw,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Text,
  Trash2,
  useText,
} from "./ui";

export function ProviderPage(props: {
  api: ChatApi;
  locale: Locale;
  /** The list the page opens on; read once, when the page opens. */
  reading: ProvidersList;
  /** The block's name, or `null` for a new block; read once, when the page opens. */
  name: string | null;
  mount: HTMLElement | undefined;
  /** A flow read the list again. */
  onList: (list: ProvidersList) => void;
  /** A new block was saved: its page is open now. */
  onOpen: (name: string) => void;
  /** The block is gone or removed: the list shows, with this notice when one is left. */
  onBack: (notice: string | null) => void;
}) {
  const { t } = useText();
  const text = (key: TextKey, values?: Record<string, string | number>) => ourText(props.locale, key, values);
  const opened = untrack(() => filledOf(props.reading, props.name)) ?? {
    version: untrack(() => props.reading.version),
    keysPage: untrack(() => props.reading.keysPage),
    block: null,
  };
  const [filled, setFilled] = createSignal<Filled>(opened);
  const [form, setForm] = createSignal<ProviderForm>(opened.block === null ? emptyForm() : formOf(opened.block));
  const [test, setTest] = createSignal<ProviderTest | null>(null);
  const [message, setMessage] = createSignal<Message | null>(null);
  const [busy, setBusy] = createSignal<"save" | "test" | "remove" | null>(null);
  const [typed, setTyped] = createSignal("");
  const [picking, setPicking] = createSignal(false);
  let alive = true;
  onCleanup(() => {
    alive = false;
  });

  const block = () => filled().block;
  const update = (change: Partial<ProviderForm>) => setForm((now) => ({ ...now, ...change }));

  /** Shows what a flow ended with (`Outcome`); a field the flow left out keeps what shows. */
  function apply(outcome: Outcome): void {
    if (outcome.list !== undefined) props.onList(outcome.list);
    if (outcome.page === null) {
      const left = outcome.message ?? null;
      props.onBack(outcome.listError ?? (left === null ? null : messageText(props.locale, left)));
      return;
    }
    if (outcome.page !== undefined) {
      const wasNew = block() === null;
      setFilled(outcome.page.filled);
      setForm(outcome.page.form);
      setTyped("");
      const name = outcome.page.filled.block?.name;
      if (wasNew && name !== undefined) props.onOpen(name);
    }
    if (outcome.filled !== undefined) setFilled(outcome.filled);
    if (outcome.clearKey) update({ key: "" });
    if (outcome.test !== undefined) setTest(outcome.test);
    setMessage(outcome.message ?? null);
  }

  async function run(kind: "save" | "test" | "remove", flow: () => Promise<Outcome>): Promise<void> {
    if (busy() !== null) return;
    setBusy(kind);
    const outcome = await flow();
    if (!alive) return;
    setBusy(null);
    apply(outcome);
  }

  /** A refused write empties the key field at once, before the flow reads the list again. */
  const refused = () => {
    if (alive) update({ key: "" });
  };
  const save = () => run("save", () => saveProvider(props.api, filled(), form(), refused));
  const runTest = () => run("test", () => testProvider(props.api, filled()));
  const remove = () => run("remove", () => removeProvider(props.api, filled(), form().key, refused));

  const keyState = () => text(keyWord(block()?.key ?? "none"));
  const shownName = () => block()?.name ?? (form().name.trim() || "<name>");
  const found = () => (test()?.models ?? []).map((id) => ({ id }));
  const listed = (id: string) => form().models.includes(id);
  const addTyped = () => {
    update({ models: withTyped(form().models, typed()) });
    setTyped("");
  };

  return (
    <>
      <div class="custom-provider-form">
        <div class="custom-provider-fields">
          <Show when={block() === null}>
            <Field label={text("providers.field.name")} description={text("providers.field.nameHint")} required>
              <Input
                value={form().name}
                onValueChange={(name) => update({ name })}
                autocomplete="off"
                spellcheck={false}
                disabled={busy() !== null}
              />
            </Field>
          </Show>

          <Field label={text("providers.field.api")} required>
            {/* The API kinds: `PI_GATEWAY_APIS`, `apps/gateway/src/config/provider-models.ts:43` (`providerForm.ts`). */}
            <Select<string>
              options={apiChoices(block()?.api)}
              value={form().api === "" ? null : form().api}
              onChange={(value) => update({ api: value ?? "" })}
              disabled={busy() !== null}
              itemComponent={(item) => <SelectItem item={item.item}>{item.item.rawValue}</SelectItem>}
            >
              <SelectTrigger aria-label={text("providers.field.api")}>
                <SelectValue<string>>{(state) => state.selectedOption() ?? ""}</SelectValue>
              </SelectTrigger>
              <SelectContent mount={props.mount} />
            </Select>
          </Field>

          <Field label={t("customProvider.field.baseUrl")}>
            <Input
              value={form().baseUrl}
              onValueChange={(baseUrl) => update({ baseUrl })}
              inputmode="url"
              autocomplete="off"
              spellcheck={false}
              disabled={busy() !== null}
            />
          </Field>

          <Show
            when={filled().keysPage}
            fallback={
              <Text tone="muted" variant="caption">
                {text("providers.key.cli", { state: keyState(), name: shownName() })}
              </Text>
            }
          >
            <Field
              label={t("customProvider.field.apiKey")}
              description={
                (block()?.key ?? "none") === "none"
                  ? text("providers.key.hintNone")
                  : t("customProvider.field.apiKeyKeptHint")
              }
            >
              <Input
                type="password"
                value={form().key}
                onValueChange={(key) => update({ key })}
                autocomplete="off"
                spellcheck={false}
                disabled={busy() !== null}
              />
            </Field>
          </Show>
        </div>

        <section class="custom-provider-rows" aria-label={t("customProvider.models")}>
          <div class="custom-provider-rows-heading">
            <Text variant="label-sm">{t("customProvider.models")}</Text>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              class="custom-provider-discover"
              disabled={busy() !== null || !canTest(form(), filled())}
              loading={busy() === "test"}
              onClick={() => void runTest()}
            >
              <RefreshCw />
              {text("providers.test")}
            </Button>
          </div>
          <Show when={!canTest(form(), filled())}>
            <Text tone="muted" variant="caption" role="status">
              {text("providers.test.saveFirst")}
            </Text>
          </Show>
          <Show when={test()}>
            {(result) => (
              <>
                <For each={testLines(props.locale, result())}>
                  {(line, index) => (
                    <Text tone={result().ok && index() === 0 ? "muted" : "danger"} variant="caption" role="status">
                      {line}
                    </Text>
                  )}
                </For>
                <Show
                  when={result().models.length > 0}
                  fallback={
                    <Text tone="muted" variant="caption" role="status">
                      {t("customProvider.discovery.empty")}
                    </Text>
                  }
                >
                  <FoundModelPicker
                    models={found()}
                    listed={listed}
                    full={false}
                    busy={busy() !== null}
                    open={picking()}
                    mount={props.mount}
                    onOpenChange={setPicking}
                    onToggle={(model, checked) => update({ models: withModel(form().models, model.id, checked) })}
                    onToggleAll={(models, checked) =>
                      update({
                        models: models.reduce((ids, model) => withModel(ids, model.id, checked), form().models),
                      })
                    }
                  />
                </Show>
              </>
            )}
          </Show>
          {/* Always, with or without a Test: the probe lists at most 200 ids (`PROBE_MODELS_MAX`,
              `apps/gateway/src/ops/provider-probes.ts:118`), so a typed id is the way to a model past them. */}
          <div class="custom-provider-row-inputs custom-provider-row-single">
            <Input
              aria-label={text("providers.model.typed")}
              value={typed()}
              onValueChange={setTyped}
              autocomplete="off"
              spellcheck={false}
              disabled={busy() !== null}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy() !== null || typed().trim() === "" || listed(typed().trim())}
              onClick={addTyped}
            >
              {t("customProvider.model.add")}
            </Button>
          </div>
          <For each={form().models}>
            {(id, index) => (
              <div class="custom-provider-row">
                <div class="custom-provider-row-inputs custom-provider-row-single">
                  <Input aria-label={text("providers.model.typed")} value={id} readonly />
                  <IconButton
                    label={t("customProvider.model.remove", { number: index() + 1 })}
                    variant="ghost"
                    disabled={busy() !== null}
                    onClick={() => update({ models: withModel(form().models, id, false) })}
                  >
                    <Trash2 />
                  </IconButton>
                </div>
              </div>
            )}
          </For>
        </section>
      </div>

      <Show when={dropsKey(form(), filled())}>
        <Text tone="warning" variant="caption" role="status">
          {filled().keysPage ? text("providers.key.drop") : text("providers.key.dropCli", { name: shownName() })}
        </Text>
      </Show>
      <footer class="custom-provider-actions">
        <Show when={message()}>
          {(shown) => (
            <Text class="custom-provider-submit-error" tone="danger" variant="caption" role="alert">
              {messageText(props.locale, shown())}
            </Text>
          )}
        </Show>
        <Button
          type="button"
          variant="default"
          loading={busy() === "save"}
          loadingLabel={t("common.saving")}
          disabled={busy() !== null || !canSave(form(), filled())}
          onClick={() => void save()}
        >
          {t("common.save")}
        </Button>
      </footer>

      <Show when={block()}>
        {(stored) => (
          <DangerZone
            title={text("providers.remove.title", { name: stored().name })}
            description={
              stored().users.length === 0
                ? text("providers.remove.description")
                : text("providers.inUse", {
                    settings: stored().users.join(text("bot.spaceSeparator")),
                  })
            }
            action={t("common.remove")}
            busy={busy() === "remove"}
            confirm={stored().users.length === 0}
            onAction={() => void remove()}
          />
        )}
      </Show>
    </>
  );
}
