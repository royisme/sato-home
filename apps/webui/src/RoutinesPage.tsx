// Read-only Routines list and detail view (k-webui-7): reads `GET /api/routines` on each route
// change and on Retry (no polling), lists pending routines soonest first, and renders a routine's full text,
// schedule with the owner's time zone, next occurrence (only when enabled) and state.
//
// Callers: `App.tsx` when `libraryOfHash` selects `"routines"`.
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { ChatApi } from "./api";
import {
  LibraryCard,
  LibraryEmptyPanel,
  LibraryError,
  LibraryLoading,
  LibraryPageShell,
  LibraryRowButton,
  LibraryStaticRow,
  reasonOf,
} from "./LibraryParts";
import {
  dueParts,
  type RoutinesList,
  readLatest,
  routineDetailTitle,
  routineRowLine,
  routineRowTitle,
  routineSpaceText,
  routineWhenValue,
} from "./library";
import { openLibraryHash, openRoomHash } from "./route";
import { type Locale, ourText } from "./text";

export function RoutinesPage(props: { api: ChatApi; locale: Locale; routineId: string | null }) {
  const [data, setData] = createSignal<RoutinesList | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [attempt, setAttempt] = createSignal(0);

  // Syncs with `GET /api/routines` on every list or detail route change and on Retry, so a routine
  // changed elsewhere shows its current state; the cleanup drops a read a later change overtook.
  createEffect(
    () => [props.routineId, attempt()] as const,
    () => {
      setLoading(true);
      setError(null);
      return readLatest(() => props.api.listRoutines(), {
        data: (next) => {
          setData(next);
          setLoading(false);
        },
        error: (caught) => {
          setError(reasonOf(caught));
          setLoading(false);
        },
      });
    },
  );

  const retry = () => setAttempt((count) => count + 1);
  const selected = createMemo(() => {
    const id = props.routineId;
    const list = data();
    if (id === null || list === null) return null;
    return list.routines.find((routine) => routine.id === id) ?? null;
  });

  return (
    <Show
      when={props.routineId !== null}
      fallback={
        <LibraryPageShell>
          <h1 class="webui-lib-title">{ourText(props.locale, "routines.title")}</h1>
          <p class="webui-lib-desc">{ourText(props.locale, "routines.description")}</p>
          <Show when={loading()}>
            <LibraryLoading locale={props.locale} />
          </Show>
          <Show when={!loading() ? error() : null}>
            {(reason) => <LibraryError locale={props.locale} reason={reason()} onRetry={retry} />}
          </Show>
          <Show when={!loading() && error() === null ? data() : null}>
            {(list) => (
              <div class="webui-lib-block">
                <Show
                  when={list().routines.length > 0}
                  fallback={
                    <LibraryEmptyPanel
                      title={ourText(props.locale, "routines.emptyTitle")}
                      body={ourText(props.locale, "routines.emptyBody")}
                    />
                  }
                >
                  <LibraryCard>
                    <For each={list().routines} keyed={(routine) => routine.id}>
                      {(routine) => (
                        <LibraryRowButton
                          title={routineRowTitle(routine())}
                          subtitle={routineRowLine(routine(), props.locale)}
                          onClick={() => openLibraryHash("routines", routine().id)}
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
      <LibraryPageShell
        back={{
          label: ourText(props.locale, "routines.title"),
          onClick: () => openLibraryHash("routines"),
        }}
      >
        <Show when={loading()}>
          <h1 class="webui-lib-title">{ourText(props.locale, "routines.untitled")}</h1>
          <LibraryLoading locale={props.locale} />
        </Show>
        <Show when={!loading() ? error() : null}>
          {(reason) => (
            <>
              <h1 class="webui-lib-title">{ourText(props.locale, "routines.untitled")}</h1>
              <LibraryError locale={props.locale} reason={reason()} onRetry={retry} />
            </>
          )}
        </Show>
        <Show when={!loading() && error() === null && data() !== null}>
          <Show when={selected()} fallback={<LibraryEmptyPanel title={ourText(props.locale, "routines.gone")} />}>
            {(routine) => {
              const due = () => dueParts(routine().due);
              const timeZone = () => data()?.timeZone ?? "";
              return (
                <>
                  <h1 class="webui-lib-title" dir="auto">
                    {routineDetailTitle(routine(), props.locale)}
                  </h1>
                  <div class="webui-lib-block">
                    <LibraryCard>
                      <LibraryStaticRow label={ourText(props.locale, "routines.whatItDoes")} value={routine().text} />
                      <LibraryStaticRow
                        label={ourText(props.locale, "routines.when")}
                        value={routineWhenValue(routine(), timeZone(), props.locale)}
                      />
                      <Show when={routine().enabled}>
                        <LibraryStaticRow
                          label={ourText(props.locale, "routines.nextLabel")}
                          value={`${due().date} ${due().time}`}
                        />
                      </Show>
                      <LibraryStaticRow
                        label={ourText(props.locale, "routines.state")}
                        value={ourText(props.locale, routine().enabled ? "routines.stateOn" : "routines.stateOff")}
                      />
                      <Show when={routine().space}>
                        {(space) => (
                          <button
                            type="button"
                            class="webui-lib-row webui-lib-row-btn"
                            onClick={() => openRoomHash(space().conv)}
                          >
                            <span class="webui-lib-row-text">
                              <span class="webui-lib-row-title">{ourText(props.locale, "routines.space")}</span>
                              <span class="webui-lib-row-sub" dir="auto">
                                {routineSpaceText(routine(), props.locale) ?? ""}
                              </span>
                            </span>
                          </button>
                        )}
                      </Show>
                    </LibraryCard>
                  </div>
                </>
              );
            }}
          </Show>
        </Show>
      </LibraryPageShell>
    </Show>
  );
}
