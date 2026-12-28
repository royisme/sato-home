// Settings > AI providers (k-provform-1, rows P2-P7): the blocks of pi's models.json as openbot's provider rows
// (`ProviderSettingsPage.tsx:389-412`, `NavRow`) in one group, the Add row last, or one block's
// page (`ProviderPage.tsx`). The list is read when the section opens, after every write and on retry; a failed read
// or the reading's own `error` shows k-webui-1's inline error above the card and keeps the last list.
//
// Callers: `Settings.tsx`, in its AI providers section, with the open page it holds.
import { createEffect, createSignal, For, Show } from "solid-js";
import type { ChatApi } from "./api";
import { reasonOf } from "./chatStore";
import { InlineError } from "./InlineError";
import { readLatest } from "./library";
import { ProviderPage } from "./ProviderPage";
import { keyWord, type Provider, type ProvidersList } from "./providerForm";
import { type Locale, ourText, type TextKey } from "./text";
import {
  Button,
  ChevronRight,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
  Plus,
  useText,
} from "./ui";

/** The open page of the section: `null` for the list, else a block's (`name: null` while adding). */
export type ProviderPageId = { name: string | null } | null;

/** One row, as openbot's `NavRow`: the whole row a ghost button, a plus on the Add row, the title and line, the chevron. */
function NavRow(props: { add?: boolean; name: string; summary?: string; onOpen: () => void }) {
  const { t } = useText();
  return (
    <Item class="integrations-hub-row">
      <Button
        type="button"
        variant="ghost"
        class="integrations-hub-hitarea"
        aria-label={t("provider.settings.open", { name: props.name })}
        data-cuelume-tap="navigate"
        onClick={() => props.onOpen()}
      />
      <Show when={props.add}>
        <ItemMedia>
          <Plus aria-hidden="true" />
        </ItemMedia>
      </Show>
      <ItemContent>
        <ItemTitle>{props.name}</ItemTitle>
        <Show when={props.summary}>{(summary) => <ItemDescription>{summary()}</ItemDescription>}</Show>
      </ItemContent>
      <ItemActions>
        <ChevronRight aria-hidden="true" />
      </ItemActions>
    </Item>
  );
}

export function ProvidersPage(props: {
  api: ChatApi;
  locale: Locale;
  page: ProviderPageId;
  onPage: (page: ProviderPageId) => void;
  mount: HTMLElement | undefined;
}) {
  const { t } = useText();
  const text = (key: TextKey, values?: Record<string, string | number>) => ourText(props.locale, key, values);
  const [list, setList] = createSignal<ProvidersList | null>(null);
  const [readError, setReadError] = createSignal<string | null>(null);
  /** A message the open page left when it went back to the list (the block is gone, or the read after a Remove failed). */
  const [notice, setNotice] = createSignal<string | null>(null);
  const [attempt, setAttempt] = createSignal(0);

  createEffect(attempt, () =>
    readLatest(() => props.api.listProviders(), {
      data: (next) => {
        setList(next);
        setReadError(null);
      },
      error: (caught) => setReadError(reasonOf(caught)),
    }),
  );

  const retry = () => {
    setNotice(null);
    setAttempt((count) => count + 1);
  };
  const shownError = () => readError() ?? list()?.error ?? notice();
  const summary = (block: Provider) =>
    `${t("provider.settings.endpointModels", { url: block.baseUrl ?? "-", count: block.models.length })} · ${text(keyWord(block.key))}`;
  const open = (name: string | null) => {
    setNotice(null);
    props.onPage({ name });
  };

  return (
    <Show
      when={props.page !== null && list()}
      fallback={
        <>
          <Show when={shownError()}>{(error) => <InlineError text={error()} onRetry={retry} />}</Show>
          <ItemGroup>
            <Show
              when={(list()?.providers.length ?? 0) > 0}
              fallback={
                <Show when={list()}>
                  <Item class="server-settings-empty-row">
                    <ItemContent>
                      <ItemDescription>{t("provider.settings.noEndpoints")}</ItemDescription>
                    </ItemContent>
                  </Item>
                </Show>
              }
            >
              <For each={list()?.providers ?? []} keyed={(block) => block.name}>
                {(block) => <NavRow name={block().name} summary={summary(block())} onOpen={() => open(block().name)} />}
              </For>
            </Show>
            <Show when={list()}>
              <NavRow add name={text("providers.add")} onOpen={() => open(null)} />
            </Show>
          </ItemGroup>
        </>
      }
    >
      {(reading) => (
        <ProviderPage
          api={props.api}
          locale={props.locale}
          reading={reading()}
          name={props.page?.name ?? null}
          mount={props.mount}
          onList={(next) => {
            setList(next);
            setReadError(null);
          }}
          onOpen={(name) => props.onPage({ name })}
          onBack={(left) => {
            setNotice(left);
            props.onPage(null);
          }}
        />
      )}
    </Show>
  );
}
