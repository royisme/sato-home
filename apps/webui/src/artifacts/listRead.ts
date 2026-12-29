// The artifacts list as the page and the dock hold it (k-artifacts-2): read when `when` changes or on retry, the
// last good answer staying on screen while the next one is on its way.
//
// Callers: `ArtifactsPage.tsx` and `DockArtifacts.tsx`.
import { createEffect, createSignal, untrack } from "solid-js";
import type { ChatApiDeps } from "../api";
import { reasonOf } from "../chatStore";
import { type ArtifactList, fetchArtifacts } from "./artifactsApi";

export type ListLoad = { kind: "loading" } | { kind: "failed"; reason: string } | { kind: "ready"; list: ArtifactList };

export function createList(deps: ChatApiDeps, when: () => string, conv: () => string | undefined) {
  const [load, setLoad] = createSignal<ListLoad>({ kind: "loading" });
  const [attempt, setAttempt] = createSignal(0);
  let readConv: string | undefined;
  createEffect(
    () => [when(), conv(), attempt()] as const,
    ([, room]) => {
      let live = true;
      // Another room's list must not stand in for this one's.
      if (room !== readConv || untrack(load).kind === "failed") setLoad({ kind: "loading" });
      readConv = room;
      void fetchArtifacts(deps, room)
        .then((list) => {
          if (live) setLoad({ kind: "ready", list });
        })
        .catch((caught: unknown) => {
          if (live) setLoad({ kind: "failed", reason: reasonOf(caught) });
        });
      return () => {
        live = false;
      };
    },
  );
  return { load, retry: () => setAttempt((count) => count + 1) };
}
