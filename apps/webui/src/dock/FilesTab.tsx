// The dock's Files tab (k-webui-artifact-1): a read-only view of the space's folder. "Files" shows a breadcrumb,
// the open folder's children (a folder opens, a file previews as UTF-8 text with its size and a truncated badge),
// and "Changes" the space repository's `git status --short` and diff with added, removed and hunk lines styled.
// The gateway confines every read to the space and scrubs the owner's keys; this tab never writes.
//
// Callers: `ArtifactDock.tsx`. A test renders `FilesView` and `ChangesView` per state on the server.
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import type { ChatApiDeps } from "../api";
import { reasonOf } from "../chatStore";
import { type Locale, ourText } from "../text";
import { Button, RefreshCw } from "../ui";
import {
  crumbsOf,
  diffLineKind,
  fetchDiff,
  fetchFile,
  fetchFiles,
  formatBytes,
  type WorkspaceDiff,
  type WorkspaceFile,
  type WorkspaceListing,
} from "./workspaceApi";

/** A read's state: in flight, failed with its reason, or its answer. */
export type Load<T> = { kind: "loading" } | { kind: "failed"; reason: string } | { kind: "ready"; value: T };

/** Shows a read's loading and failed states, and `children` with its answer. */
export function Loaded<T>(props: { load: Load<T>; locale: Locale; children: (value: T) => JSX.Element }) {
  return (
    <Switch>
      <Match when={props.load.kind === "loading"}>
        <p class="dock-note" role="status">
          {ourText(props.locale, "dock.loading")}
        </p>
      </Match>
      <Match when={props.load.kind === "failed" ? props.load.reason : undefined}>
        {(reason) => (
          <p class="dock-note" role="alert">
            {ourText(props.locale, "dock.failed", { reason: reason() })}
          </p>
        )}
      </Match>
      <Match when={props.load.kind === "ready" ? props.load : undefined}>
        {(ready) => props.children(ready().value)}
      </Match>
    </Switch>
  );
}

export function FilesView(props: {
  locale: Locale;
  listing: Load<WorkspaceListing>;
  preview: Load<WorkspaceFile> | null;
  onOpen: (path: string, kind: "dir" | "file") => void;
}) {
  const text = (key: Parameters<typeof ourText>[1]) => ourText(props.locale, key);
  return (
    <div class="dock-files">
      <Loaded load={props.listing} locale={props.locale}>
        {(listing: WorkspaceListing) => (
          <Show when={listing.rootExists} fallback={<p class="dock-note">{text("dock.files.noRoot")}</p>}>
            <nav class="dock-crumbs" aria-label={text("dock.files.root")}>
              <button type="button" class="dock-crumb" onClick={() => props.onOpen("", "dir")}>
                {text("dock.files.root")}
              </button>
              <For each={crumbsOf(listing.sub)}>
                {(crumb) => (
                  <>
                    <span class="dock-crumb-sep" aria-hidden="true">
                      /
                    </span>
                    <button type="button" class="dock-crumb" onClick={() => props.onOpen(crumb.path, "dir")}>
                      {crumb.label}
                    </button>
                  </>
                )}
              </For>
            </nav>
            <Show when={listing.entries.length > 0} fallback={<p class="dock-note">{text("dock.files.empty")}</p>}>
              <ul class="dock-entries">
                <For each={listing.entries} keyed={(entry) => entry.path}>
                  {(entry) => (
                    <li>
                      <button
                        type="button"
                        class="dock-entry"
                        data-kind={entry().kind}
                        onClick={() => props.onOpen(entry().path, entry().kind)}
                      >
                        <span class="dock-entry-name" dir="auto">
                          {entry().kind === "dir" ? `${entry().name}/` : entry().name}
                        </span>
                        <Show when={entry().bytes}>
                          {(bytes) => <span class="dock-entry-size">{formatBytes(bytes())}</span>}
                        </Show>
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        )}
      </Loaded>
      <Show when={props.preview} fallback={<p class="dock-note">{text("dock.files.pick")}</p>}>
        {(preview) => (
          <div class="dock-preview">
            <Loaded load={preview()} locale={props.locale}>
              {(file: WorkspaceFile) => (
                <>
                  <div class="dock-preview-head">
                    <span class="dock-preview-name" dir="auto">
                      {file.path}
                    </span>
                    <span class="dock-badge">{formatBytes(file.bytes)}</span>
                    <Show when={file.truncated}>
                      <span class="dock-badge" data-tone="warn">
                        {text("dock.files.truncated")}
                      </span>
                    </Show>
                  </div>
                  <pre class="dock-code">
                    <code>{file.content}</code>
                  </pre>
                </>
              )}
            </Loaded>
          </div>
        )}
      </Show>
    </div>
  );
}

export function ChangesView(props: { locale: Locale; diff: Load<WorkspaceDiff> }) {
  const text = (key: Parameters<typeof ourText>[1]) => ourText(props.locale, key);
  return (
    <div class="dock-changes">
      <Loaded load={props.diff} locale={props.locale}>
        {(diff: WorkspaceDiff) => (
          <Show when={diff.available} fallback={<p class="dock-note">{text("dock.changes.unavailable")}</p>}>
            <Show
              when={diff.status !== "" || diff.diff !== ""}
              fallback={<p class="dock-note">{text("dock.changes.none")}</p>}
            >
              <pre class="dock-code dock-status">
                <code>{diff.status}</code>
              </pre>
              <Show when={diff.truncated}>
                <span class="dock-badge" data-tone="warn">
                  {text("dock.files.truncated")}
                </span>
              </Show>
              <pre class="dock-code dock-diff">
                <For each={diff.diff.split("\n")}>
                  {(line) => (
                    <span class="dock-diff-line" data-line={diffLineKind(line)}>
                      {line}
                    </span>
                  )}
                </For>
              </pre>
            </Show>
          </Show>
        )}
      </Loaded>
    </div>
  );
}

/** The tab: the Files | Changes toggle, Refresh, and the reads behind each view; a newer read drops an older answer. */
export function FilesTab(props: { locale: Locale; deps: ChatApiDeps; conv: string }) {
  const [mode, setMode] = createSignal<"files" | "changes">("files");
  const [sub, setSub] = createSignal("");
  const [listing, setListing] = createSignal<Load<WorkspaceListing>>({ kind: "loading" });
  const [preview, setPreview] = createSignal<Load<WorkspaceFile> | null>(null);
  const [diff, setDiff] = createSignal<Load<WorkspaceDiff>>({ kind: "loading" });
  const [round, setRound] = createSignal(0);
  let generation = 0;
  onCleanup(() => {
    generation += 1;
  });
  const settle = <T,>(mine: number, set: (load: Load<T>) => void, read: Promise<T>) =>
    read.then(
      (value) => mine === generation && set({ kind: "ready", value }),
      (error) => mine === generation && set({ kind: "failed", reason: reasonOf(error) }),
    );

  createEffect(
    () => [props.conv, mode(), sub(), round()] as const,
    ([conv, view, folder]) => {
      generation += 1;
      const mine = generation;
      if (view === "files") {
        setListing({ kind: "loading" });
        void settle(mine, setListing, fetchFiles(props.deps, conv, folder));
      } else {
        setDiff({ kind: "loading" });
        void settle(mine, setDiff, fetchDiff(props.deps, conv));
      }
    },
  );

  const open = (path: string, kind: "dir" | "file") => {
    if (kind === "dir") {
      setPreview(null);
      setSub(path);
      return;
    }
    generation += 1;
    const mine = generation;
    setPreview({ kind: "loading" });
    void settle(mine, (load: Load<WorkspaceFile>) => setPreview(load), fetchFile(props.deps, props.conv, path));
  };

  return (
    <div class="dock-files-tab">
      <div class="dock-toolbar">
        <fieldset class="genui-toggle">
          <For each={["files", "changes"] as const}>
            {(each) => (
              <button
                type="button"
                class="genui-tab"
                aria-pressed={mode() === each ? "true" : "false"}
                onClick={() => setMode(each)}
              >
                {ourText(props.locale, each === "files" ? "dock.files.files" : "dock.files.changes")}
              </button>
            )}
          </For>
        </fieldset>
        <Button variant="ghost" size="sm" type="button" onClick={() => setRound(round() + 1)}>
          <RefreshCw aria-hidden="true" />
          {ourText(props.locale, "dock.refresh")}
        </Button>
      </div>
      <Show when={mode() === "files"} fallback={<ChangesView locale={props.locale} diff={diff()} />}>
        <FilesView locale={props.locale} listing={listing()} preview={preview()} onOpen={open} />
      </Show>
    </div>
  );
}
