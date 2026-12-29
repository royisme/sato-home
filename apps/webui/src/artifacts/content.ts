// What one opened artifact shows (k-artifacts-2): the read its type needs and that read's answer. A widget or
// chart comes from its line, a picture or audio file from the file route by the browser itself, and every other
// file as text.
//
// Callers: `ArtifactContent.tsx`. A test calls `loadContent` with its own `fetch`.
import { createEffect, createSignal, untrack } from "solid-js";
import type { ChatApiDeps } from "../api";
import type { ChatWidget } from "../api-validate";
import { reasonOf } from "../chatStore";
import { type Artifact, type ArtifactText, fetchText, fetchWidget } from "./artifactsApi";
import { viewerOf, widgetSeqOf } from "./model";

export type Content =
  | { kind: "loading" }
  | { kind: "failed"; reason: string }
  | { kind: "gone" }
  | { kind: "refused" }
  | { kind: "widget"; widget: ChatWidget }
  | { kind: "text"; text: ArtifactText }
  | { kind: "media"; media: "picture" | "audio" };

export async function loadContent(deps: ChatApiDeps, item: Artifact): Promise<Content> {
  const viewer = viewerOf(item);
  if (viewer === "picture" || viewer === "audio") return { kind: "media", media: viewer };
  try {
    if (item.kind !== "file") {
      const widget = await fetchWidget(deps, widgetSeqOf(item.id));
      return widget === null ? { kind: "gone" } : { kind: "widget", widget };
    }
    const answer = await fetchText(deps, item.path);
    if (answer.kind === "text") return { kind: "text", text: answer.value };
    return { kind: answer.kind === "gone" ? "gone" : "refused" };
  } catch (caught) {
    return { kind: "failed", reason: reasonOf(caught) };
  }
}

/**
 * The content of the item `item` names now, read again when the item (or its file) changes or on `retry`.
 * `refuse` is for a picture or audio the browser could not show.
 */
export function createContent(deps: ChatApiDeps, item: () => Artifact | undefined) {
  const [content, setContent] = createSignal<Content>({ kind: "loading" });
  const [attempt, setAttempt] = createSignal(0);
  const version = () => {
    const now = item();
    return now === undefined ? "" : `${now.id}|${now.kind === "file" ? now.modifiedAt : now.at}`;
  };
  createEffect(
    () => [version(), attempt()] as const,
    () => {
      const now = untrack(item);
      if (now === undefined) return undefined;
      let live = true;
      setContent({ kind: "loading" });
      void loadContent(deps, now).then((next) => {
        if (live) setContent(next);
      });
      return () => {
        live = false;
      };
    },
  );
  return {
    content,
    retry: () => setAttempt((count) => count + 1),
    refuse: () => setContent({ kind: "refused" }),
  };
}
