// The two pieces a row, a tile and a heading share (k-artifacts-2): the kind's square (a thumbnail for a
// picture) and the title with its folder.
//
// Callers: `ArtifactsList.tsx`, `ArtifactDetail.tsx` and `DockArtifacts.tsx`.
import { Show } from "solid-js";
import { AppWindow, AudioLines, File, Image } from "../ui";
import type { Artifact } from "./artifactsApi";
import { type ArtifactKind, kindOf } from "./model";

const TONES: Record<ArtifactKind, string> = {
  document: "doc",
  picture: "image",
  audio: "audio",
  widget: "code",
  other: "archive",
};

const ICONS = { document: File, picture: Image, audio: AudioLines, widget: AppWindow, other: File };

export function ArtifactVisual(props: { item: Artifact; fileUrl: (path: string) => string }) {
  const picture = () => (props.item.kind === "file" && kindOf(props.item) === "picture" ? props.item : undefined);
  return (
    <Show
      when={picture()}
      fallback={
        <span class="attachment-file-visual" data-file-tone={TONES[kindOf(props.item)]} aria-hidden="true">
          {ICONS[kindOf(props.item)]({ "aria-hidden": "true" })}
        </span>
      }
    >
      {(file) => <img class="attachment-file-image" alt="" loading="lazy" src={props.fileUrl(file().path)} />}
    </Show>
  );
}

export function ArtifactName(props: { folder: string; title: string }) {
  return (
    <>
      <Show when={props.folder !== ""}>
        <span class="artifacts-folder">{props.folder}</span>
      </Show>
      {props.title}
    </>
  );
}
