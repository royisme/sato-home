// What the Artifacts list and viewer work out from the route's items (k-artifacts-2): the kind of each, the folder
// that tells two equal titles apart, the room, the age's and size's words, the filters and a CSV's rows. Pure.
//
// Callers: `ArtifactsPage.tsx`, `ArtifactViewer.tsx`, `ArtifactPage.tsx` and `DockArtifacts.tsx`. A test calls each.
import { formatBytes } from "../dock/workspaceApi";
import { formatRelativeAge } from "../rows";
import { type Locale, ourText, type TextKey } from "../text";
import type { Artifact } from "./artifactsApi";

export type ArtifactKind = "document" | "picture" | "audio" | "widget" | "other";
export const KINDS: readonly ArtifactKind[] = ["document", "picture", "audio", "widget", "other"];

const PICTURE = /\.(png|jpe?g|webp|gif)$/i;
const AUDIO = /\.(wav|mp3|m4a|ogg)$/i;
const DOCUMENT = /\.(md|txt|html|svg|csv|pdf|json)$/i;

export function kindOf(item: Artifact): ArtifactKind {
  if (item.kind !== "file") return "widget";
  if (PICTURE.test(item.title)) return "picture";
  if (AUDIO.test(item.title)) return "audio";
  return DOCUMENT.test(item.title) ? "document" : "other";
}

/** What shows an item's content: its widget, the browser (picture, audio), or its text. */
export type ViewerKind = "widget" | "picture" | "audio" | "text";
export function viewerOf(item: Artifact): ViewerKind {
  const kind = kindOf(item);
  return kind === "widget" || kind === "picture" || kind === "audio" ? kind : "text";
}

/** How a text file is shown, by its extension. */
export type TextShape = "markdown" | "table" | "frame" | "plain";
export function textShapeOf(title: string): TextShape {
  if (/\.md$/i.test(title)) return "markdown";
  if (/\.csv$/i.test(title)) return "table";
  return /\.(html|svg)$/i.test(title) ? "frame" : "plain";
}

/** The folder names of a file's place in the run directory, from its id `f:<path>`; none for a widget. */
const foldersOf = (item: Artifact): string[] => (item.kind === "file" ? item.id.slice(2).split("/").slice(0, -1) : []);

/** The whole folder of a file, "" at the root or for a widget. */
export const folderPath = (item: Artifact): string => foldersOf(item).join("/");

/**
 * The folder to show before each title that is not alone in the whole list, keyed by id: as many parent folders
 * as tell it apart from the other files of that title, ending in `/`.
 */
export function foldersShown(items: readonly Artifact[]): Map<string, string> {
  const titles = new Map<string, Artifact[]>();
  for (const item of items) {
    if (item.kind !== "file") continue;
    titles.set(item.title, [...(titles.get(item.title) ?? []), item]);
  }
  const shown = new Map<string, string>();
  for (const same of titles.values()) {
    if (same.length < 2) continue;
    for (const item of same) {
      const mine = foldersOf(item);
      const others = same.filter((other) => other !== item).map(foldersOf);
      for (let steps = 1; steps <= mine.length; steps++) {
        const tail = mine.slice(-steps).join("/");
        const alone = others.every((other) => other.slice(-steps).join("/") !== tail);
        if (!alone && steps < mine.length) continue;
        shown.set(item.id, `${tail}/`);
        break;
      }
    }
  }
  return shown;
}

const PLACES: Record<string, TextKey> = { device: "artifacts.place.device", self: "artifacts.place.self" };

/** The room an item belongs to, in words; "" when it has none. */
export function placeOf(item: Artifact, locale: Locale): string {
  if (item.space !== null) return item.space;
  if (item.conv === "telegram") return "Telegram";
  const key = item.conv === null ? undefined : PLACES[item.conv];
  return key === undefined ? "" : ourText(locale, key);
}

const KIND_WORDS: Record<ArtifactKind, TextKey> = {
  document: "artifacts.kind.document",
  picture: "artifacts.kind.picture",
  audio: "artifacts.kind.audio",
  widget: "artifacts.kind.widget",
  other: "artifacts.kind.other",
};

/** The one word for an item's kind; a chart says so. */
export const kindWord = (item: Artifact, locale: Locale): string =>
  ourText(locale, item.kind === "chart" ? "artifacts.kind.chart" : KIND_WORDS[kindOf(item)]);

export const sizeOf = (item: Artifact): string => (item.kind === "file" ? formatBytes(item.bytes) : "");

export const ageOf = (at: number, now: number, locale: Locale): string => formatRelativeAge(at, now, locale);

/** A day and time for the origin list. */
export const dayOf = (at: number, locale: Locale): string =>
  new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);

/** A row's second line: the task's objective; else the folder, or the kind when the title already says the folder. */
export function subOf(item: Artifact, shown: string, locale: Locale): string {
  if (item.kind === "file" && item.task !== undefined) return item.task.objective;
  const folder = folderPath(item);
  return shown === "" && folder !== "" ? folder : kindWord(item, locale);
}

export type Filters = { query: string; kind: ArtifactKind | "all"; room: string };
export const NO_FILTERS: Filters = { query: "", kind: "all", room: "" };

/** The items that fit every filter. The name filter reads the shown folder too. */
export function filterArtifacts(
  items: readonly Artifact[],
  filters: Filters,
  folders: ReadonlyMap<string, string>,
  locale: Locale,
): Artifact[] {
  const needle = filters.query.trim().toLowerCase();
  return items.filter(
    (item) =>
      (filters.kind === "all" || kindOf(item) === filters.kind) &&
      (filters.room === "" || placeOf(item, locale) === filters.room) &&
      `${folders.get(item.id) ?? ""}${item.title}`.toLowerCase().includes(needle),
  );
}

/** The rooms the list's items name, each once, in the list's order. */
export const roomsOf = (items: readonly Artifact[], locale: Locale): string[] => [
  ...new Set(items.map((item) => placeOf(item, locale)).filter((place) => place !== "")),
];

/** The rows of a CSV text: a quoted field keeps its commas, quotes (doubled) and line breaks. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[at + 1] === '"') field += text[++at];
      else quoted = false;
    } else if (char === '"' && field === "") quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[at + 1] === "\n") at++;
      rows.push([...row, field]);
      row = [];
      field = "";
    } else field += char;
  }
  if (field !== "" || row.length > 0) rows.push([...row, field]);
  return rows;
}

/** The item's room among the page's listed threads, which "Open room" needs; undefined when it has none here. */
export const roomConvOf = (item: Artifact | undefined, threads: readonly { conv: string }[]): string | undefined =>
  threads.find((thread) => thread.conv === item?.conv)?.conv;

/** The id's widget line seq (`w:<seq>`). */
export const widgetSeqOf = (id: string): number => Number(id.slice(2));
