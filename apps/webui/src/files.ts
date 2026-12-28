// The files of a message (k-webui-4), as plain data: what an owner's line says of its pictures and
// files, the cards a line shows from them and from its `files` (k-pagefile-1), and the composer's
// rules for the files the owner adds (at most 8 pictures, the text sent, when Send is on).
//
// Callers: `LineFiles.tsx` and `Timeline.tsx` split a line and build its cards; `Composer.tsx` keeps
// its added files by these rules. A test calls each function with fixed data.

import type { ChatLine, LineFile } from "./api";
import { type AttachmentSummary, attachmentMimeTypeForName } from "./ui";

/** The picture line the upload route answers (`imageRefLine`, `apps/gateway/src/agent/image-refs.ts:13`). */
const PICTURE_LINE = /^\[image ref [^,\]]+, (\d+) KB, image\/[\w.+-]+\]$/;
/** The file line the upload route answers (`fileLine`, `apps/gateway/src/channels/page/page-files.ts:17`). */
const FILE_LINE = /^\[file (.+), (\d+) KB, [^\]]+\]$/;

/**
 * The gateway's picture rule, mirrored so the composer can refuse a ninth picture before it uploads:
 * `IMAGE_MIME` and `IMAGE_MAX_BYTES` of `apps/gateway/src/agent/image-refs.ts:8-11`; anything else
 * the route stores as a file.
 */
const PICTURE_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const PICTURE_MAX_BYTES = 5 * 1024 * 1024;
/** The pictures one message may carry: the ref store keeps 8 (`agent/image-refs.ts:5`). */
export const MAX_PICTURES = 8;

/** An owner's line split: the words for the bubble, each picture's size and each file line, in order. */
export type OwnerParts = { body: string; pictures: number[]; fileLines: { path: string; kb: number }[] };

/** Takes the picture and file lines out of an owner's text; every other line stays in the body. */
export function splitOwnerText(text: string): OwnerParts {
  const kept: string[] = [];
  const pictures: number[] = [];
  const fileLines: { path: string; kb: number }[] = [];
  for (const line of text.split("\n")) {
    const picture = PICTURE_LINE.exec(line);
    const file = picture === null ? FILE_LINE.exec(line) : null;
    if (picture !== null) pictures.push(Number(picture[1]));
    else if (file !== null) fileLines.push({ path: file[1] ?? "", kb: Number(file[2]) });
    else kept.push(line);
  }
  return { body: kept.join("\n").trim(), pictures, fileLines };
}

/** The base name of a path. */
const baseName = (path: string): string => path.split("/").at(-1) || path;

/** A file of a line as openbot's attachment: the path is its id, the type from its name, no preview. */
export function fileAttachment(file: LineFile): AttachmentSummary {
  const mimeType = attachmentMimeTypeForName(file.name);
  return {
    id: file.path,
    name: file.name,
    size: file.bytes,
    kind: mimeType.startsWith("image/") ? "image" : "file",
    mimeType,
    previewKind: "none",
    previewUrl: null,
  };
}

/**
 * What a line shows: its bubble's words, its pictures' sizes, the cards of the files that exist
 * (the file lines' first, then the rest of `files`, each path once) and the names of the files its
 * file lines name that are gone (not in `files`).
 */
export type LineShown = { body: string; pictures: number[]; cards: AttachmentSummary[]; gone: string[] };

export function lineShown(line: ChatLine): LineShown {
  const parts: OwnerParts =
    line.kind === "owner_said" ? splitOwnerText(line.text) : { body: line.text, pictures: [], fileLines: [] };
  const files = new Map((line.files ?? []).map((file) => [file.path, file]));
  const shown = new Set<string>();
  const cards: AttachmentSummary[] = [];
  const gone: string[] = [];
  for (const { path } of parts.fileLines) {
    const file = files.get(path);
    if (file === undefined) gone.push(baseName(path));
    else if (!shown.has(path)) {
      shown.add(path);
      cards.push(fileAttachment(file));
    }
  }
  for (const file of line.files ?? []) {
    if (shown.has(file.path)) continue;
    shown.add(file.path);
    cards.push(fileAttachment(file));
  }
  return { body: parts.body, pictures: parts.pictures, cards, gone };
}

/** Whether a line has a picture or a file to show. */
export const hasFiles = (shown: Pick<LineShown, "pictures" | "cards" | "gone">): boolean =>
  shown.pictures.length > 0 || shown.cards.length > 0 || shown.gone.length > 0;

/** One file the owner added to the composer: uploading, failed with the route's reason, or uploaded. */
export type DraftFile = {
  key: string;
  name: string;
  size: number;
  type: string;
  picture: boolean;
  phase: "uploading" | "failed" | "done";
  error: string | null;
  /** The route's line for it, once uploaded. */
  line: string | null;
};

/** Whether the upload route takes this file as a picture (into the ref store) rather than a file. */
export const isPicture = (file: { type: string; size: number }): boolean =>
  PICTURE_TYPES.includes(file.type) && file.size <= PICTURE_MAX_BYTES;

/**
 * Which of the newly added files fit, in order: a picture past the 8 a message carries (counting the
 * pictures already in the composer) is refused and not uploaded; any other file fits.
 */
export function admitFiles<T extends { type: string; size: number }>(
  drafts: readonly DraftFile[],
  added: readonly T[],
): { admitted: T[]; refused: number } {
  let pictures = drafts.filter((draft) => draft.picture).length;
  const admitted: T[] = [];
  let refused = 0;
  for (const file of added) {
    if (!isPicture(file)) admitted.push(file);
    else if (pictures >= MAX_PICTURES) refused += 1;
    else {
      pictures += 1;
      admitted.push(file);
    }
  }
  return { admitted, refused };
}

/** The text sent: the typed words trimmed, then each uploaded file's line on its own line, in the order added. */
export function sentText(typed: string, drafts: readonly DraftFile[]): string {
  const lines = drafts.flatMap((draft) => (draft.phase === "done" && draft.line !== null ? [draft.line] : []));
  return [typed.trim(), ...lines].filter((part) => part !== "").join("\n");
}

/**
 * Send is on when there are typed words or at least one uploaded file, and off while a file uploads.
 * A failed file blocks nothing: it is not sent.
 */
export function canSend(typed: string, drafts: readonly DraftFile[]): boolean {
  if (drafts.some((draft) => draft.phase === "uploading")) return false;
  return typed.trim() !== "" || drafts.some((draft) => draft.phase === "done");
}
