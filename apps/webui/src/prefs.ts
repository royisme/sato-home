// The owner's saved choices in this browser (k-webui-3): the sidebar folded, the colour scheme and the
// language, each under one `localStorage` key, as openbot keeps its left panel closed under one key
// (`src/renderer/src/layout.tsx:111-112`, `:155`). A value this app does not know reads as the default.
// Also the sidebar's shortcut: Cmd+B on a Mac, Ctrl+B elsewhere, as openbot's `toggleSidebar`.
//
// Callers: `main.tsx` reads the scheme and the language at load; `App.tsx` reads and writes the fold
// and handles the shortcut; `Settings.tsx` writes the scheme and the language. Tests pass a fake storage.
import { type AppAppearance, isAppAppearance } from "./ui";

export const SIDEBAR_CLOSED_KEY = "webui.sidebar.closed";
export const APPEARANCE_KEY = "webui.appearance";
export const LANGUAGE_KEY = "webui.language";

/** The part of `localStorage` the choices use. */
export type PrefsStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The language choice: the system's, or one of the two catalogs this app has. */
export type LanguageChoice = "system" | "en" | "zh";

/** True when the sidebar was folded; `"true"` or absent. */
export function readSidebarClosed(storage: PrefsStorage): boolean {
  return storage.getItem(SIDEBAR_CLOSED_KEY) === "true";
}

export function writeSidebarClosed(storage: PrefsStorage, closed: boolean): void {
  if (closed) storage.setItem(SIDEBAR_CLOSED_KEY, "true");
  else storage.removeItem(SIDEBAR_CLOSED_KEY);
}

/** The saved scheme; `system` when none or an unknown one is saved. */
export function readAppearance(storage: PrefsStorage): AppAppearance {
  const saved = storage.getItem(APPEARANCE_KEY);
  return isAppAppearance(saved) ? saved : "system";
}

export function writeAppearance(storage: PrefsStorage, appearance: AppAppearance): void {
  storage.setItem(APPEARANCE_KEY, appearance);
}

/** The saved language; `system` when none or an unknown one is saved. */
export function readLanguage(storage: PrefsStorage): LanguageChoice {
  const saved = storage.getItem(LANGUAGE_KEY);
  return saved === "en" || saved === "zh" ? saved : "system";
}

export function writeLanguage(storage: PrefsStorage, language: LanguageChoice): void {
  storage.setItem(LANGUAGE_KEY, language);
}

/** The part of a `keydown` event the shortcut reads. */
export type ShortcutEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing"
>;

/**
 * Cmd+B on a Mac, Ctrl+B elsewhere, with no other modifier, and never while an IME composition is
 * open. The letter is read from `key`, else from `code`, as openbot's `shortcutCodeOfEvent` does.
 */
export function isSidebarShortcut(event: ShortcutEvent, mac: boolean): boolean {
  if (event.isComposing) return false;
  const code = /^[a-z]$/i.test(event.key) ? `Key${event.key.toUpperCase()}` : event.code;
  if (code !== "KeyB" || event.altKey || event.shiftKey) return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** On the shortcut, saves the flipped fold and returns it; otherwise null and nothing is saved. */
export function sidebarShortcut(event: ShortcutEvent, mac: boolean, storage: PrefsStorage): boolean | null {
  if (!isSidebarShortcut(event, mac)) return null;
  const closed = !readSidebarClosed(storage);
  writeSidebarClosed(storage, closed);
  return closed;
}
