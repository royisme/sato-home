// Own settings shell (k-webui-own, k-webui-settings-1): the section list and the page beside it, the nav group
// label, the appearance and language pickers, and the danger zone.
//
// Callers: `Settings.tsx`, and `ProviderPage.tsx` for the danger zone.
import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import { type AppAppearance, Button, ChevronLeft, ConfirmDialog, IconButton, useText, ValuePicker } from "../ui";

export type SettingsDialogShellProps = {
  title: string;
  description?: string;
  /** One action at the right of the title. */
  action?: JSX.Element;
  /** On a phone the list and the page show one at a time: true shows the page. */
  pageOpen: boolean;
  onBack: () => void;
  /** The page lies under another page, so its back arrow shows on a wide screen too. */
  nested?: boolean;
  sidebar?: JSX.Element;
  children?: JSX.Element;
  contentKey?: string;
  onContentElement?: (element: HTMLElement) => void;
};

/** The same frame as Chats: the section list in the list column, the scrolling page in the pane. */
export function SettingsDialogShell(props: SettingsDialogShellProps) {
  const { t } = useText();
  return (
    <div
      class="app-settings-modal-shell"
      data-content-key={props.contentKey}
      data-page-open={props.pageOpen ? "true" : undefined}
    >
      <aside class="settings-page-nav">
        <h1 class="settings-nav-title" tabindex={-1}>
          {t("app.rail.settings")}
        </h1>
        {props.sidebar}
      </aside>
      <section
        ref={(element: HTMLElement) => props.onContentElement?.(element)}
        class="settings-page-content"
        aria-label={props.title}
      >
        <div class="settings-page-column">
          <header class="settings-modal-header">
            <IconButton
              class={["settings-page-back", props.nested ? "is-nested" : undefined]}
              label={t("common.back")}
              onClick={() => props.onBack()}
            >
              <ChevronLeft aria-hidden="true" />
            </IconButton>
            <div class="settings-page-heading">
              <h2 class="settings-page-title" tabindex={-1}>
                {props.title}
              </h2>
              <Show when={props.description}>
                {(description) => <p class="settings-modal-description">{description()}</p>}
              </Show>
            </div>
            {props.action}
          </header>
          {props.children}
        </div>
      </section>
    </div>
  );
}

/** Quiet heading grouping entries in the settings navigation. */
export function SettingsNavGroupLabel(props: { label: string }) {
  return (
    <div class="settings-modal-nav-heading" aria-hidden="true">
      {props.label}
    </div>
  );
}

const APPEARANCE_VALUES: readonly AppAppearance[] = ["system", "light", "dark"];

/** Appearance choice (system / light / dark) as a value picker. */
export function AppearanceSelect(props: { value: AppAppearance; onChange: (value: string) => void }) {
  const { t } = useText();
  return (
    <ValuePicker
      class="settings-value"
      label={t("settings.appearance.theme.title")}
      value={props.value}
      options={APPEARANCE_VALUES}
      text={(value) => t(`settings.appearance.${value}`)}
      onPick={(value) => props.onChange(value)}
    />
  );
}

const LANGUAGES: readonly string[] = ["system", "en", "zh"];

/** Language choice (system / English / Simplified Chinese) as a value picker. */
export function LanguageSelect(props: { value: string; onChange: (value: string) => void }) {
  const { t } = useText();
  const label = (value: string): string =>
    value === "system" ? t("settings.language.system") : value === "en" ? "English" : "简体中文";
  return (
    <ValuePicker
      class="settings-value"
      label={t("settings.language.title")}
      value={props.value}
      options={LANGUAGES}
      text={label}
      onPick={(value) => props.onChange(value)}
    />
  );
}

/** Bordered danger card whose button confirms through a danger dialog before running the action. */
export function DangerZone(props: {
  title: string;
  description: string;
  action: string;
  busy?: boolean;
  confirm?: boolean | { title: string; description: string; confirmLabel: string; pendingLabel: string };
  onAction: () => void | Promise<void>;
}) {
  const [confirmOpen, setConfirmOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const allowed = () => props.confirm !== false;
  const dialogCopy = () =>
    typeof props.confirm === "object"
      ? props.confirm
      : {
          title: props.title,
          description: props.description,
          confirmLabel: props.action,
          pendingLabel: props.action,
        };
  const confirm = async (): Promise<void> => {
    setError(null);
    try {
      await props.onAction();
      setConfirmOpen(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };
  return (
    <section class="ha-danger-zone">
      <div class="ha-danger-zone-text">
        <h3 class="ha-danger-zone-title">{props.title}</h3>
        <p class="ha-danger-zone-description">{props.description}</p>
      </div>
      <Button
        type="button"
        variant="danger"
        size="sm"
        disabled={props.busy === true || !allowed()}
        loading={props.busy === true}
        loadingLabel={dialogCopy().pendingLabel}
        onClick={() => {
          setError(null);
          setConfirmOpen(true);
        }}
      >
        {props.action}
      </Button>
      <Show when={confirmOpen()}>
        <ConfirmDialog
          open
          tone="danger"
          title={dialogCopy().title}
          description={dialogCopy().description}
          confirmLabel={dialogCopy().confirmLabel}
          pendingLabel={dialogCopy().pendingLabel}
          pending={props.busy === true}
          error={error()}
          onCancel={() => setConfirmOpen(false)}
          onConfirm={() => confirm()}
        />
      </Show>
    </section>
  );
}
