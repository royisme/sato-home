// Shared building blocks for the Routines, Memory and Skills library pages (k-webui-7): the 720 px
// scrolling column, detail back link, card rows (interactive with chevron or static wrapping),
// dashed empty/gone panel, markdown document card, and loading/error states.
//
// Callers: `RoutinesPage.tsx`, `MemoryPage.tsx`, `SkillsPage.tsx` and `artifacts/` (k-artifacts-2).
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { MarkdownMessageText } from "./conversation/MarkdownMessageText";
import { InlineError } from "./InlineError";
import { type Locale, ourText } from "./text";
import { Button, ChevronLeft, ChevronRight } from "./ui";
import "./library.css";

const ignore = (): void => undefined;

/** Opens a markdown link in a new tab away from the page. */
const openLink = (url: string): void => {
  window.open(url, "_blank", "noopener,noreferrer");
};

/** Readable error reason from an unknown caught value. */
export const reasonOf = (caught: unknown): string => (caught instanceof Error ? caught.message : String(caught));

/**
 * Scrolling page wrapper with optional top-left back link (detail view) and centred 720 px column. A page may add
 * its own class, give the column another, and name its view.
 */
export function LibraryPageShell(props: {
  back?: { label: string; onClick: () => void };
  class?: string;
  columnClass?: string;
  view?: string;
  children: JSX.Element;
}) {
  return (
    <main class={["webui-lib-page", props.class]} data-view={props.view ?? (props.back ? "detail" : "list")}>
      <Show when={props.back}>
        {(back) => (
          <div class="webui-lib-back-bar">
            <button type="button" class="webui-lib-back" onClick={() => back().onClick()}>
              <ChevronLeft aria-hidden="true" />
              <span>{back().label}</span>
            </button>
          </div>
        )}
      </Show>
      <div class={props.columnClass ?? "webui-lib-column"}>{props.children}</div>
    </main>
  );
}

/** Muted loading line under a page title while a library route is in flight. */
export function LibraryLoading(props: { locale: Locale }) {
  return <p class="webui-lib-loading">{ourText(props.locale, "library.loading")}</p>;
}

/** Inline error with the server's reason and a Retry button. */
export function LibraryError(props: { locale: Locale; reason: string; onRetry: () => void }) {
  return (
    <div class="webui-lib-error">
      <InlineError text={ourText(props.locale, "read.failed", { reason: props.reason })} onRetry={props.onRetry} />
    </div>
  );
}

/** The card that holds rows: a fill, no border. */
export function LibraryCard(props: { children: JSX.Element }) {
  return <div class="webui-lib-card">{props.children}</div>;
}

/** One clickable list row (at least 56 px high, one-line ellipsis texts, right chevron). */
export function LibraryRowButton(props: { title: string; subtitle?: string; onClick: () => void }) {
  return (
    <button type="button" class="webui-lib-row webui-lib-row-btn" onClick={() => props.onClick()}>
      <span class="webui-lib-row-text">
        <span class="webui-lib-row-title" dir="auto">
          {props.title}
        </span>
        <Show when={props.subtitle !== undefined && props.subtitle !== ""}>
          <span class="webui-lib-row-sub" dir="auto">
            {props.subtitle}
          </span>
        </Show>
      </span>
      <ChevronRight class="webui-lib-chevron" aria-hidden="true" />
    </button>
  );
}

/** One static detail row (no chevron, no hover: a small label over a wrapping value). */
export function LibraryStaticRow(props: { label: string; value: string }) {
  return (
    <div class="webui-lib-row webui-lib-row-static">
      <span class="webui-lib-row-text">
        <span class="webui-lib-row-title">{props.label}</span>
        <span class="webui-lib-row-sub" dir="auto">
          {props.value}
        </span>
      </span>
    </div>
  );
}

/** Dashed empty or gone state panel (column width, centred title and muted line). */
export function LibraryEmptyPanel(props: {
  title: string;
  body?: string;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div class="webui-lib-empty">
      <p class="webui-lib-empty-title">{props.title}</p>
      <Show when={props.body !== undefined && props.body !== ""}>
        <p class="webui-lib-empty-body">{props.body}</p>
      </Show>
      <Show when={props.action}>
        {(action) => (
          <Button variant="outline" size="sm" onClick={() => action().onClick()}>
            {action().label}
          </Button>
        )}
      </Show>
    </div>
  );
}

/** Card rendering markdown through openbot's `MarkdownMessageText`, plus optional truncation note. */
export function LibraryMarkdownCard(props: { locale: Locale; body: string; truncated: boolean }) {
  return (
    <div class="webui-lib-block">
      <div class="webui-lib-card webui-lib-doc message-copy message-markdown">
        <MarkdownMessageText body={props.body} agents={[]} onSelectAgent={ignore} onOpenLink={openLink} />
      </div>
      <Show when={props.truncated}>
        <p class="webui-lib-truncated">{ourText(props.locale, "library.truncated")}</p>
      </Show>
    </div>
  );
}
