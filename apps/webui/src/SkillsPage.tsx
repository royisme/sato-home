// Read-only Skills list and detail view (k-webui-7): reads `GET /api/skills` for the agent's
// library and `GET /api/skills/<slug>` for one skill's optional raw front matter and markdown body.
// Each route is read when opened and on Retry; nothing polls.
//
// Callers: `App.tsx` when `libraryOfHash` selects `"skills"`.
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
import type { SkillDetail, SkillEntry } from "./library";
import { openLibraryHash } from "./route";
import { type Locale, ourText } from "./text";

export function SkillsPage(props: { api: ChatApi; locale: Locale; slug: string | null }) {
  const [skills, setSkills] = createSignal<SkillEntry[] | null>(null);
  const [listLoading, setListLoading] = createSignal(false);
  const [listError, setListError] = createSignal<string | null>(null);
  const [listAttempt, setListAttempt] = createSignal(0);

  const [detail, setDetail] = createSignal<SkillDetail | null | undefined>(undefined);
  const [detailLoading, setDetailLoading] = createSignal(false);
  const [detailError, setDetailError] = createSignal<string | null>(null);
  const [detailAttempt, setDetailAttempt] = createSignal(0);

  // Syncs with `GET /api/skills` whenever the list view opens or Retry is clicked.
  createEffect(
    () => [props.slug === null, listAttempt()] as const,
    ([isList]) => {
      if (!isList) return undefined;
      let live = true;
      setListLoading(true);
      setListError(null);
      void props.api
        .listSkills()
        .then((next) => {
          if (!live) return;
          setSkills(next);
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

  // Syncs with `GET /api/skills/<slug>` whenever a detail slug opens or Retry is clicked.
  createEffect(
    () => [props.slug, detailAttempt()] as const,
    ([slug]) => {
      if (slug === null) return undefined;
      let live = true;
      setDetail(undefined);
      setDetailLoading(true);
      setDetailError(null);
      void props.api
        .readSkill(slug)
        .then((next) => {
          if (!live) return;
          setDetail(next);
          setDetailLoading(false);
        })
        .catch((caught: unknown) => {
          if (!live) return;
          setDetailError(reasonOf(caught));
          setDetailLoading(false);
        });
      return () => {
        live = false;
      };
    },
  );

  const retryList = () => setListAttempt((count) => count + 1);
  const retryDetail = () => setDetailAttempt((count) => count + 1);

  return (
    <Show
      when={props.slug}
      fallback={
        <LibraryPageShell>
          <h1 class="webui-lib-title">{ourText(props.locale, "skills.title")}</h1>
          <p class="webui-lib-desc">{ourText(props.locale, "skills.description")}</p>
          <Show when={listLoading()}>
            <LibraryLoading locale={props.locale} />
          </Show>
          <Show when={!listLoading() ? listError() : null}>
            {(reason) => <LibraryError locale={props.locale} reason={reason()} onRetry={retryList} />}
          </Show>
          <Show when={!listLoading() && listError() === null ? skills() : null}>
            {(items) => (
              <div class="webui-lib-block">
                <Show
                  when={items().length > 0}
                  fallback={
                    <LibraryEmptyPanel
                      title={ourText(props.locale, "skills.emptyTitle")}
                      body={ourText(props.locale, "skills.emptyBody")}
                    />
                  }
                >
                  <LibraryCard>
                    <For each={items()} keyed={(skill) => skill.slug}>
                      {(skill) => (
                        <LibraryRowButton
                          title={skill().slug}
                          subtitle={skill().description}
                          onClick={() => openLibraryHash("skills", skill().slug)}
                        />
                      )}
                    </For>
                  </LibraryCard>
                </Show>
              </div>
            )}
          </Show>
        </LibraryPageShell>
      }
    >
      {(slug) => (
        <LibraryPageShell
          back={{
            label: ourText(props.locale, "skills.title"),
            onClick: () => openLibraryHash("skills"),
          }}
        >
          <Show when={detailLoading()}>
            <h1 class="webui-lib-title" dir="auto">
              {slug()}
            </h1>
            <LibraryLoading locale={props.locale} />
          </Show>
          <Show when={!detailLoading() ? detailError() : null}>
            {(reason) => (
              <>
                <h1 class="webui-lib-title" dir="auto">
                  {slug()}
                </h1>
                <LibraryError locale={props.locale} reason={reason()} onRetry={retryDetail} />
              </>
            )}
          </Show>
          <Show when={!detailLoading() && detailError() === null && detail() === null}>
            <LibraryEmptyPanel title={ourText(props.locale, "skills.gone")} />
          </Show>
          <Show when={!detailLoading() && detailError() === null ? (detail() ?? null) : null}>
            {(loaded) => (
              <>
                <h1 class="webui-lib-title" dir="auto">
                  {loaded().slug}
                </h1>
                <Show when={loaded().description !== undefined && loaded().description !== ""}>
                  <p class="webui-lib-desc" dir="auto">
                    {loaded().description}
                  </p>
                </Show>
                <Show when={loaded().front !== null ? loaded().front : null}>
                  {(front) => <pre class="webui-lib-front">{front()}</pre>}
                </Show>
                <LibraryMarkdownCard locale={props.locale} body={loaded().body} truncated={loaded().truncated} />
              </>
            )}
          </Show>
        </LibraryPageShell>
      )}
    </Show>
  );
}
