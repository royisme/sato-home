// The reads of what the agent made (k-artifacts-2): `GET /api/artifacts`, `/widget` and `/text`
// (`apps/gateway/src/channels/page/artifacts.ts`, `docs/code/interfaces.md` section 11). Each answer is checked
// once here and passed inward typed; a failed read rejects with the server's reason.
//
// Callers: `ArtifactsPage.tsx`, `ArtifactViewer.tsx` and `DockArtifacts.tsx`. A test passes its own `fetch` and token.
import type { ChatApiDeps } from "../api";
import { type ChatWidget, type Fields, isChatWidget, isNumber, isObject, isString } from "../api-validate";

type ItemBase = { id: string; title: string; at: number; conv: string | null; space: string | null };
export type FileArtifact = ItemBase & {
  kind: "file";
  path: string;
  bytes: number;
  modifiedAt: number;
  task?: { id: string; objective: string };
};
export type WidgetArtifact = ItemBase & { kind: "html" | "chart" };
export type Artifact = FileArtifact | WidgetArtifact;
export type ArtifactList = { items: Artifact[]; truncated: boolean };
export type ArtifactText = { name: string; bytes: number; truncated: boolean; content: string };
/** A text read's three answers: the text, a file gone or no longer listed (404), or a binary file (415). */
export type TextAnswer = { kind: "text"; value: ArtifactText } | { kind: "gone" } | { kind: "binary" };

const isNullable = (value: unknown): value is string | null => value === null || isString(value);
const isTask = (value: unknown) => isObject(value) && isString(value.id) && isString(value.objective);

const isItemBase = (value: Fields): boolean =>
  isString(value.id) &&
  isString(value.title) &&
  isNumber(value.at) &&
  isNullable(value.conv) &&
  isNullable(value.space);

export const isArtifact = (value: unknown): value is Artifact =>
  isObject(value) &&
  isItemBase(value) &&
  (value.kind === "html" ||
    value.kind === "chart" ||
    (value.kind === "file" &&
      isString(value.path) &&
      isNumber(value.bytes) &&
      isNumber(value.modifiedAt) &&
      (value.task === undefined || isTask(value.task))));

export const isArtifactList = (value: unknown): value is ArtifactList =>
  isObject(value) &&
  Array.isArray(value.items) &&
  value.items.every(isArtifact) &&
  typeof value.truncated === "boolean";

const isArtifactText = (value: unknown): value is ArtifactText =>
  isObject(value) &&
  isString(value.name) &&
  isNumber(value.bytes) &&
  typeof value.truncated === "boolean" &&
  isString(value.content);

/** One GET of an artifacts route with the parameters and the token. */
const get = (deps: ChatApiDeps, route: string, params: Record<string, string>) =>
  deps.fetch(`/api/artifacts${route}?${new URLSearchParams({ ...params, token: deps.token() }).toString()}`);

/** The answer of an OK response, checked by `valid`; anything else rejects with the server's reason. */
async function checkedBody<T>(response: Response, valid: (value: unknown) => value is T): Promise<T> {
  if (!response.ok) {
    const reason = (await response.text()).trim();
    throw new Error(reason === "" ? `${response.status} ${response.statusText}`.trim() : reason);
  }
  const body: unknown = await response.json();
  if (!valid(body)) throw new Error("unexpected answer from /api/artifacts");
  return body;
}

/** Everything the agent named, newest first; with `conv`, one conversation's. */
export const fetchArtifacts = async (deps: ChatApiDeps, conv?: string): Promise<ArtifactList> =>
  checkedBody(await get(deps, "", conv === undefined ? {} : { conv }), isArtifactList);

/** The widget of one journal line; null when it is gone (404). */
export async function fetchWidget(deps: ChatApiDeps, seq: number): Promise<ChatWidget | null> {
  const response = await get(deps, "/widget", { seq: String(seq) });
  return response.status === 404 ? null : checkedBody(response, isChatWidget);
}

export async function fetchText(deps: ChatApiDeps, path: string): Promise<TextAnswer> {
  const response = await get(deps, "/text", { path });
  if (response.status === 404) return { kind: "gone" };
  if (response.status === 415) return { kind: "binary" };
  return { kind: "text", value: await checkedBody(response, isArtifactText) };
}
