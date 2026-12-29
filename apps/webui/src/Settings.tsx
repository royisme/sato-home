// Settings (k-webui-3): openbot's settings page over the whole frame, its sections on the left and the
// open page on the right, with one page, General, holding the colour scheme and the language through
// openbot's `SettingsDialogShell`, `AppearanceSelect` and `LanguageSelect`. This component is the
// host those parts mount into, and Escape closes it. Nothing is sent to the gateway; the choices live in this browser.
// (k-provform-1) A second section, AI providers, under openbot's group labels as the cloud places them
// (`PLACEMENT.md` P1): pi's provider blocks through the page's provider routes, a block's page with
// a back arrow. (k-webui-settings-1) The frame is the one of Chats: the section list stands in the list column and the
// page in the bordered pane; under 720 px one of the two shows, the list first. The open section and the open block are one signal here, as Settings itself is one in
// `App.tsx`; the providers' api is built here from the page token, as `App.tsx` builds its own.
//
// Callers: `App.tsx` renders it while Settings is open; `main.tsx` builds the choices.

import { createEffect, createSignal, onSettled } from "solid-js";
import { createChatApi, pageToken } from "./api";
import { CapabilitiesPage } from "./CapabilitiesPage";
import { ModelsPage } from "./ModelsPage";
import { type ProviderPageId, ProvidersPage } from "./ProvidersPage";
import type { LanguageChoice } from "./prefs";
import { AppearanceSelect, LanguageSelect, SettingsDialogShell, SettingsNavGroupLabel } from "./settings/SettingsShell";
import { type Locale, ourText } from "./text";
import {
  type AppAppearance,
  Button,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
  RefreshCw,
  Tabs,
  useText,
} from "./ui";

/** What Settings shows and changes; `main.tsx` saves each change. */
export type SettingsChoices = {
  appearance: () => AppAppearance;
  /** Saves the scheme and applies it at once. */
  setAppearance: (appearance: AppAppearance) => void;
  /** The language saved at load. */
  language: LanguageChoice;
  /** Saves the language and reloads the page, because the locale is fixed at load. */
  setLanguage: (language: LanguageChoice) => void;
};

const PAGE = "general";
const PROVIDERS = "providers";
const CAPS = "capabilities";
const MODELS = "models";

/** The open section, and in AI providers its open page (`null`: the list). */
type View =
  | { section: typeof PAGE }
  | { section: typeof PROVIDERS; page: ProviderPageId }
  | { section: typeof CAPS }
  | { section: typeof MODELS };

/** True for the languages this app has catalogs for (the language list offers only these). */
function isLanguageChoice(value: string): value is LanguageChoice {
  return value === "system" || value === "en" || value === "zh";
}

export function Settings(props: {
  locale: Locale;
  choices: SettingsChoices;
  onClose: () => void;
  /** Opens the Workbench for one model; the Models rows offer it. */
  onMeasure?: (id: string) => void;
}) {
  const { t } = useText();
  const api = createChatApi({ fetch: (url, init) => window.fetch(url, init), token: pageToken });
  const [view, setView] = createSignal<View>({ section: PAGE });
  /** On a phone: false shows the section list, true the open page. */
  const [pageOpen, setPageOpen] = createSignal(false);
  /** Counts presses of the header's Refresh; the open page reads again on each. */
  const [reads, setReads] = createSignal(0);
  const phone = window.matchMedia("(max-width: 719px)");
  const [selectMount, setSelectMount] = createSignal<HTMLElement>();
  let root!: HTMLDivElement;

  const focus = (selector: string) => root.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  // On a phone the list and the page replace each other, so the focus follows to what shows.
  createEffect(
    pageOpen,
    (open) => {
      if (phone.matches) focus(open ? ".settings-page-title" : ".settings-nav-title");
    },
    { defer: true },
  );

  // Syncs with the document: the title's focus and Escape, which closes Settings unless an open
  // list or menu (an open select) takes it first.
  onSettled(() => {
    focus(phone.matches ? ".settings-nav-title" : ".settings-page-title");
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]")) return;
      event.preventDefault();
      props.onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  });

  const providers = () => view().section === PROVIDERS;
  const caps = () => view().section === CAPS;
  const models = () => view().section === MODELS;
  /** The open provider page: `null` for the list, `{ name: null }` for a new block. */
  const providerPage = (): ProviderPageId => {
    const now = view();
    return now.section === PROVIDERS ? now.page : null;
  };
  const title = () => {
    const open = providerPage();
    if (open !== null) return open.name ?? ourText(props.locale, "providers.new");
    if (caps()) return ourText(props.locale, "caps.title");
    if (models()) return ourText(props.locale, "models.title");
    if (providers()) return ourText(props.locale, "settings.providers.title");
    return t("settings.tab.general.title");
  };
  /** A block's page has none: the list's line is not about it. */
  const description = () => {
    if (providerPage() !== null) return undefined;
    if (caps()) return ourText(props.locale, "caps.description");
    if (models()) return ourText(props.locale, "models.description");
    if (providers()) return ourText(props.locale, "settings.providers.description");
    return ourText(props.locale, "settings.general.description");
  };
  /** From a block's page to the list of blocks; from any other page to the section list (a phone). */
  const back = () => {
    if (providerPage() === null) setPageOpen(false);
    else setView({ section: PROVIDERS, page: null });
  };
  const contentKey = () => {
    const open = providerPage();
    if (caps()) return CAPS;
    if (models()) return MODELS;
    return providers() ? `${PROVIDERS}:${open === null ? "" : (open.name ?? "+")}` : PAGE;
  };

  return (
    <div class="conversation-panel webui-settings" ref={root}>
      <Tabs.Root
        value={view().section}
        onChange={(value: string) => {
          setPageOpen(true);
          setView(
            value === PROVIDERS
              ? { section: PROVIDERS, page: null }
              : value === CAPS
                ? { section: CAPS }
                : value === MODELS
                  ? { section: MODELS }
                  : { section: PAGE },
          );
        }}
        orientation="vertical"
        class="settings-modal-tabs-root"
      >
        <SettingsDialogShell
          title={title()}
          description={description()}
          action={
            models() || caps() ? (
              <Button type="button" variant="outline" size="sm" onClick={() => setReads(reads() + 1)}>
                <RefreshCw aria-hidden="true" />
                {ourText(props.locale, models() ? "models.refresh" : "caps.refresh")}
              </Button>
            ) : null
          }
          pageOpen={pageOpen()}
          onBack={back}
          nested={providerPage() !== null}
          contentKey={contentKey()}
          onContentElement={(element) => setSelectMount(element)}
          sidebar={
            <Tabs.List class="settings-modal-nav" aria-label={t("settings.sections.label")}>
              <SettingsNavGroupLabel label={ourText(props.locale, "settings.group.you")} />
              <Tabs.Trigger
                class="settings-modal-nav-item"
                value={PAGE}
                aria-current={providers() || caps() || models() ? undefined : "page"}
              >
                <span>{t("settings.tab.general.title")}</span>
              </Tabs.Trigger>
              <SettingsNavGroupLabel label={ourText(props.locale, "settings.group.everyBot")} />
              <Tabs.Trigger
                class="settings-modal-nav-item"
                value={PROVIDERS}
                aria-current={providers() ? "page" : undefined}
              >
                <span>{ourText(props.locale, "settings.providers.title")}</span>
              </Tabs.Trigger>
              <Tabs.Trigger class="settings-modal-nav-item" value={MODELS} aria-current={models() ? "page" : undefined}>
                <span>{ourText(props.locale, "models.title")}</span>
              </Tabs.Trigger>
              <Tabs.Trigger class="settings-modal-nav-item" value={CAPS} aria-current={caps() ? "page" : undefined}>
                <span>{ourText(props.locale, "caps.title")}</span>
              </Tabs.Trigger>
            </Tabs.List>
          }
        >
          <Tabs.Content value={PAGE} data-tab={PAGE}>
            <ItemGroup>
              <Item>
                <ItemContent>
                  <ItemTitle>{t("settings.appearance.theme.title")}</ItemTitle>
                  <ItemDescription>{t("settings.appearance.theme.description")}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <AppearanceSelect
                    value={props.choices.appearance()}
                    onChange={(value) => {
                      if (value === "system" || value === "light" || value === "dark") {
                        props.choices.setAppearance(value);
                      }
                    }}
                  />
                </ItemActions>
              </Item>
              <Item>
                <ItemContent>
                  <ItemTitle>{t("settings.language.title")}</ItemTitle>
                  <ItemDescription>{ourText(props.locale, "settings.language.description")}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <LanguageSelect
                    value={props.choices.language}
                    onChange={(value) => {
                      if (isLanguageChoice(value)) props.choices.setLanguage(value);
                    }}
                  />
                </ItemActions>
              </Item>
            </ItemGroup>
          </Tabs.Content>
          <Tabs.Content value={PROVIDERS} data-tab={PROVIDERS}>
            <ProvidersPage
              api={api}
              locale={props.locale}
              page={providerPage()}
              onPage={(next) => setView({ section: PROVIDERS, page: next })}
              mount={selectMount()}
            />
          </Tabs.Content>
          <Tabs.Content value={MODELS} data-tab={MODELS}>
            {models() ? (
              <ModelsPage
                locale={props.locale}
                deps={{ fetch: (url, init) => window.fetch(url, init), token: pageToken }}
                reads={reads()}
                onMeasure={props.onMeasure}
              />
            ) : null}
          </Tabs.Content>
          <Tabs.Content value={CAPS} data-tab={CAPS}>
            {caps() ? (
              <CapabilitiesPage
                locale={props.locale}
                deps={{ fetch: (url, init) => window.fetch(url, init), token: pageToken }}
                reads={reads()}
              />
            ) : null}
          </Tabs.Content>
        </SettingsDialogShell>
      </Tabs.Root>
    </div>
  );
}
