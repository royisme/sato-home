// Read-only Memory list and detail view (k-webui-7): reads `GET /api/memory` for the core files
// (`USER.md`, `MEMORY.md`, `OPEN.md`) and notes, and `GET /api/memory/<path>` for one file's full
// markdown text. Each route is read when opened and on Retry; nothing polls.
//
// Callers: `App.tsx` when `libraryOfHash` selects `"memory"`.
import { createEffect, createSignal, For, Show } from "solid-js";
import type { ChatApi } from "./api";
import {
  LibraryCard,
  LibraryEmptyPanel,
  LibraryError,
  LibraryLoading,
  LibraryMarkdownCard,
  LibraryPageShell,
  LibraryRowButton,
  reasonOf,
} from "./LibraryParts";
import {
  coreMemoryLine,
  type MemoryFile,
  type MemoryList,
  memoryDetailMeta,
  memoryDisplayName,
  noteMemoryLine,
} from "./library";
import { openLibraryHash } from "./route";
import { type Locale, ourText } from "./text";
import { SettingsSection } from "./ui";

export function MemoryPage(props: { api: ChatApi; locale: Locale; filePath: string | null }) {
  const [list, setList] = createSignal<MemoryList | null>(null);
  const [listNow, setListNow] = createSignal(Date.now());
  const [listLoading, setListLoading] = createSignal(false);
  const [listError, setListError] = createSignal<string | null>(null);
  const [listAttempt, setListAttempt] = createSignal(0);

  const [file, setFile] = createSignal<MemoryFile | null | undefined>(undefined);
  const [fileNow, setFileNow] = createSignal(Date.now());
  const [fileLoading, setFileLoading] = createSignal(false);
  const [fileError, setFileError] = createSignal<string | null>(null);
  const [fileAttempt, setFileAttempt] = createSignal(0);

  // Syncs with `GET /api/memory` whenever the list view opens or Retry is clicked.
  createEffect(
    () => [props.filePath === null, listAttempt()] as const,
    ([isList]) => {
      if (!isList) return undefined;
      let live = true;
      setListLoading(true);
      setListError(null);
      void props.api
        .listMemory()
        .then((next) => {
          if (!live) return;
          setList(next);
          setListNow(Date.now());
          setListLoading(false);
        })
        .catch((caught: unknown) => {
          if (!live) return;
          setListError(reasonOf(caught));
          setListLoading(false);
        });
      return () => {
        live = false;
      };
    },
  );

  // Syncs with `GET /api/memory/<path>` whenever a detail path opens or Retry is clicked.
  createEffect(
    () => [props.filePath, fileAttempt()] as const,
    ([path]) => {
      if (path === null) return undefined;
      let live = true;
      setFile(undefined);
      setFileLoading(true);
      setFileError(null);
      void props.api
        .readMemoryFile(path)
        .then((next) => {
          if (!live) return;
          setFile(next);
          setFileNow(Date.now());
          setFileLoading(false);
        })
        .catch((caught: unknown) => {
          if (!live) return;
          setFileError(reasonOf(caught));
          setFileLoading(false);
        });
      return () => {
        live = false;
      };
    },
  );

  const retryList = () => setListAttempt((count) => count + 1);
  const retryFile = () => setFileAttempt((count) => count + 1);

  return (
    <Show
      when={props.filePath}
      fallback={
        <LibraryPageShell>
          <h1 class="webui-lib-title">{ourText(props.locale, "memory.title")}</h1>
          <p class="webui-lib-desc">{ourText(props.locale, "memory.description")}</p>
          <Show when={listLoading()}>
            <LibraryLoading locale={props.locale} />
          </Show>
          <Show when={!listLoading() ? listError() : null}>
            {(reason) => <LibraryError locale={props.locale} reason={reason()} onRetry={retryList} />}
          </Show>
          <Show when={!listLoading() && listError() === null ? list() : null}>
            {(data) => (
              <>
                <SettingsSection title={ourText(props.locale, "memory.coreHeading")}>
                  <Show
                    when={data().core.length > 0}
                    fallback={
                      <LibraryEmptyPanel
                        title={ourText(props.locale, "memory.coreEmptyTitle")}
                        body={ourText(props.locale, "memory.emptyBody")}
                      />
                    }
                  >
                    <LibraryCard>
                      <For each={data().core} keyed={(entry) => entry.path}>
                        {(entry) => (
                          <LibraryRowButton
                            title={entry().path}
                            subtitle={coreMemoryLine(entry(), listNow(), props.locale)}
                            onClick={() => openLibraryHash("memory", entry().path)}
                          />
                        )}
                      </For>
                    </LibraryCard>
                  </Show>
                </SettingsSection>
                <SettingsSection title={ourText(props.locale, "memory.notesHeading")}>
                  <Show
                    when={data().notes.length > 0}
                    fallback={
                      <LibraryEmptyPanel
                        title={ourText(props.locale, "memory.notesEmptyTitle")}
                        body={ourText(props.locale, "memory.emptyBody")}
                      />
                    }
                  >
                    <LibraryCard>
                      <For each={data().notes} keyed={(entry) => entry.path}>
                        {(entry) => (
                          <LibraryRowButton
                            title={memoryDisplayName(entry().path)}
                            subtitle={noteMemoryLine(entry(), listNow(), props.locale)}
                            onClick={() => openLibraryHash("memory", entry().path)}
                          />
                        )}
                      </For>
                    </LibraryCard>
                  </Show>
                </SettingsSection>
              </>
            )}
          </Show>
        </LibraryPageShell>
      }
    >
      {(path) => (
        <LibraryPageShell
          back={{
            label: ourText(props.locale, "memory.title"),
            onClick: () => openLibraryHash("memory"),
          }}
        >
          <Show when={fileLoading()}>
            <h1 class="webui-lib-title" dir="auto">
              {memoryDisplayName(path())}
            </h1>
            <LibraryLoading locale={props.locale} />
          </Show>
          <Show when={!fileLoading() ? fileError() : null}>
            {(reason) => (
              <>
                <h1 class="webui-lib-title" dir="auto">
                  {memoryDisplayName(path())}
                </h1>
                <LibraryError locale={props.locale} reason={reason()} onRetry={retryFile} />
              </>
            )}
          </Show>
          <Show when={!fileLoading() && fileError() === null && file() === null}>
            <LibraryEmptyPanel title={ourText(props.locale, "memory.gone")} />
          </Show>
          <Show when={!fileLoading() && fileError() === null ? (file() ?? null) : null}>
            {(loaded) => (
              <>
                <h1 class="webui-lib-title" dir="auto">
                  {memoryDisplayName(loaded().path)}
                </h1>
                <p class="webui-lib-desc">{memoryDetailMeta(loaded(), fileNow(), props.locale)}</p>
                <LibraryMarkdownCard locale={props.locale} body={loaded().text} truncated={loaded().truncated} />
              </>
            )}
          </Show>
        </LibraryPageShell>
      )}
    </Show>
  );
}
