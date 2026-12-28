// The composer's unsent draft across a reload (k-webui-uxfix-1): when the page token expires (the gateway
// restarted, `403 token required`), only a reload gets a new one, so the draft text is kept in
// `sessionStorage` under `ha:draft:<conv>` and put back when that room's composer mounts. A storage the
// browser refuses (private mode, a blocked origin) keeps nothing and never throws.
//
// Callers: `Composer.tsx`; a test passes its own storage.

/** The `sessionStorage` key prefix of a room's kept draft; the conv follows it. */
export const DRAFT_PREFIX = "ha:draft:";

/** The part of `Storage` the drafts use, so a test passes a plain object. */
export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The page's `sessionStorage`, or undefined where reading it throws. */
export function sessionDrafts(): DraftStorage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

/** Keeps `text` as the room's draft; a blank draft removes the kept one. */
export function saveDraft(conv: string, text: string, storage = sessionDrafts()): void {
  try {
    if (text.trim() === "") storage?.removeItem(DRAFT_PREFIX + conv);
    else storage?.setItem(DRAFT_PREFIX + conv, text);
  } catch {
    // A full or refused storage keeps nothing; the draft is still on screen until the reload.
  }
}

/** The room's kept draft, removed as it is read; null when none is kept. */
export function takeDraft(conv: string, storage = sessionDrafts()): string | null {
  try {
    const text = storage?.getItem(DRAFT_PREFIX + conv) ?? null;
    storage?.removeItem(DRAFT_PREFIX + conv);
    return text;
  } catch {
    return null;
  }
}

/** Forgets the room's kept draft, after a send the server took. */
export function clearDraft(conv: string, storage = sessionDrafts()): void {
  try {
    storage?.removeItem(DRAFT_PREFIX + conv);
  } catch {
    // Nothing kept can be read back from a refused storage either.
  }
}
