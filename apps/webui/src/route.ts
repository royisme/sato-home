// The open room is a place the owner navigates to, so it is a route (`docs/web-rules.md`): the hash
// `#/<encodeURIComponent(conv)>`, read on load and on `hashchange`. The gateway serves the web page
// at `/webui/`, so room navigation stays in the hash (k-pageview-1, k-webaddr-1).
// The room's details drawer is view state the URL carries, as the cloud's `?settings=true`: the hash
// holds `?details` while it is open. (evo-a1) `?to=<encoded bot name>` preselects a bot for the room's
// composer, which takes it once; no encoded conv or name holds a raw `?` or `&`. (k-webui-7) The library
// pages (`artifacts`, `bench`, `routines`, `memory`, `skills`) and their details use `#/<page>` and `#/<page>/<key>`,
// and the Workbench compares two batches at `#/bench/<a>/<b>` (k-bench-2); a room's encoded conv never holds a raw
// `/` and never equals those names.
//
// Callers: `App.tsx` reads the hash through `subscribeHash`, `readHash`, `libraryOfHash` and
// `detailsOf`; `Composer.tsx` reads and takes the preselection; `Sidebar.tsx`, `BotForm.tsx`,
// `SpaceDialog.tsx`, `WaitingGroup.tsx` and a notification's click set it with `openRoomHash`;
// `Room.tsx` and `RoomDetails.tsx` open and close the drawer with `setDetailsHash`; `Rail.tsx` and the
// library pages navigate with `openLibraryHash` and `clearHash`. A test calls the plain functions with
// its own hash text.

/** The parameter a room's hash carries while its details drawer is open. */
const DETAILS = "details";

/** The parameter that preselects a bot for the room's composer (evo-a1). */
const TO = "to=";

/** A hash cut at its first `?`: the path, and the parameters after it (`&` or a further `?` between them). */
function partsOf(hash: string): { path: string; params: string[] } {
  const at = hash.indexOf("?");
  return at < 0 ? { path: hash, params: [] } : { path: hash.slice(0, at), params: hash.slice(at + 1).split(/[?&]/) };
}

/** The pages on the rail beside the chats (k-webui-7; Artifacts, k-artifacts-2; the Workbench, k-bench-2). */
export type LibraryPage = "artifacts" | "bench" | "routines" | "memory" | "skills";

/** A parsed library hash: its page and optional decoded detail key (`null` for the list). Only the Workbench has a
 * second key, the other batch of a comparison. */
export type LibraryRoute = { page: LibraryPage; key: string | null; other?: string };

const isLibraryPage = (value: string): value is LibraryPage =>
  value === "artifacts" || value === "bench" || value === "routines" || value === "memory" || value === "skills";

/** One decoded detail key; null when it is empty or its percent-escape is malformed. */
function keyOf(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded) || null;
  } catch {
    return null;
  }
}

/** The hash that opens a library list (`#/routines`) or one detail (`#/memory/<encoded>`). */
export function libraryHash(page: LibraryPage, key: string | null = null): string {
  return key === null ? `#/${page}` : `#/${page}/${encodeURIComponent(key)}`;
}

/**
 * The library page and optional detail key a hash names, or null when it names a room, is empty,
 * has a trailing slash (`#/routines/`), extra segments, or a malformed percent-escape.
 */
export function libraryOfHash(hash: string): LibraryRoute | null {
  if (!hash.startsWith("#/")) return null;
  const rest = hash.slice(2);
  if (isLibraryPage(rest)) return { page: rest, key: null };
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const page = rest.slice(0, slash);
  if (!isLibraryPage(page)) return null;
  const [first = "", second, ...more] = rest.slice(slash + 1).split("/");
  if (more.length > 0 || (second !== undefined && page !== "bench")) return null;
  const key = keyOf(first);
  if (key === null) return null;
  if (second === undefined) return { page, key };
  const other = keyOf(second);
  return other === null ? null : { page, key, other };
}

/** Opens a library list or detail by setting the hash. */
export function openLibraryHash(page: LibraryPage, key: string | null = null): void {
  window.location.hash = libraryHash(page, key);
}

/** Opens two Workbench batches side by side; the first is A. */
export function openBenchCompare(a: string, b: string): void {
  window.location.hash = `${libraryHash("bench", a)}/${encodeURIComponent(b)}`;
}

/** Clears the hash so no library page or room is open. */
export function clearHash(): void {
  if (window.location.hash !== "") window.location.hash = "";
}

/** The hash that opens a conversation's room, with its details drawer open when `details` and `to` preselected. */
export function hashFor(conv: string, details = false, to?: string): string {
  const params = [...(to === undefined ? [] : [`${TO}${encodeURIComponent(to)}`]), ...(details ? [DETAILS] : [])];
  return `#/${encodeURIComponent(conv)}${params.length === 0 ? "" : `?${params.join("&")}`}`;
}

/** The conversation a hash names, or null when it names none or cannot be decoded. */
export function convOfHash(hash: string): string | null {
  const room = partsOf(hash).path;
  if (!room.startsWith("#/") || room.length === 2) return null;
  try {
    return decodeURIComponent(room.slice(2));
  } catch {
    return null; // a malformed escape opens no room
  }
}

/** The room to open: the hash's conversation when it is one of the listed threads, else null. */
export function openRoomOf(hash: string, threads: readonly { conv: string }[]): string | null {
  const conv = convOfHash(hash);
  return conv !== null && threads.some((thread) => thread.conv === conv) ? conv : null;
}

/** True when a hash that names a room has its details drawer open. */
export const detailsOf = (hash: string): boolean => partsOf(hash).params.includes(DETAILS) && convOfHash(hash) !== null;

/** The bot a room's hash preselects, or null when it names none or cannot be decoded. */
export function preselectedBotOfHash(hash: string): string | null {
  const param = partsOf(hash).params.find((each) => each.startsWith(TO));
  if (param === undefined || convOfHash(hash) === null) return null;
  try {
    return decodeURIComponent(param.slice(TO.length)) || null;
  } catch {
    return null; // a malformed escape preselects no one
  }
}

/** The hash without its preselection, everything else kept. */
export function withoutPreselected(hash: string): string {
  const { path, params } = partsOf(hash);
  const kept = params.filter((each) => !each.startsWith(TO));
  return kept.length === 0 ? path : `${path}?${kept.join("&")}`;
}

/** Takes the preselection out of the address, with no history entry and no `hashchange`. */
export function dropPreselected(): void {
  window.history.replaceState(window.history.state, "", withoutPreselected(window.location.hash));
}

/** The page's hash now. */
export const readHash = (): string => window.location.hash;

/** Calls `listener` on every hash change until the returned function is called. */
export function subscribeHash(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

/** Opens a conversation's room by setting the hash, with a bot preselected or the drawer open. */
export function openRoomHash(conv: string, opts: { to?: string; details?: boolean } = {}): void {
  window.location.hash = hashFor(conv, opts.details, opts.to);
}

/** Opens or closes the open room's details drawer by setting the hash. */
export function setDetailsHash(conv: string, open: boolean): void {
  window.location.hash = hashFor(conv, open);
}
