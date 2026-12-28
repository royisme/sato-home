// Verifies the saved choices (fold, scheme, language) and the sidebar shortcut: each key reads and writes, an unknown value reads as the default, the address's scheme and a saved language win, and Cmd/Ctrl+B flips the fold except during an IME composition.
import { describe, expect, it } from "vitest";
import {
  APPEARANCE_KEY,
  LANGUAGE_KEY,
  type PrefsStorage,
  readAppearance,
  readLanguage,
  readSidebarClosed,
  type ShortcutEvent,
  SIDEBAR_CLOSED_KEY,
  sidebarShortcut,
  writeAppearance,
  writeLanguage,
  writeSidebarClosed,
} from "../src/prefs";
import { schemeChoice } from "../src/scheme";
import { chosenLocale } from "../src/text";

/** A `localStorage` of plain entries. */
function storage(entries: Record<string, string> = {}): PrefsStorage & { entries: Record<string, string> } {
  return {
    entries,
    getItem: (key) => entries[key] ?? null,
    setItem: (key, value) => {
      entries[key] = value;
    },
    removeItem: (key) => {
      delete entries[key];
    },
  };
}

/** A `keydown` of B with the given modifiers. */
function key(modifiers: Partial<ShortcutEvent> = {}): ShortcutEvent {
  return {
    key: "b",
    code: "KeyB",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...modifiers,
  };
}

describe("saved choices", () => {
  it('saves the fold as "true" or nothing', () => {
    const saved = storage();
    expect(readSidebarClosed(saved)).toBe(false);
    writeSidebarClosed(saved, true);
    expect(saved.entries).toEqual({ [SIDEBAR_CLOSED_KEY]: "true" });
    expect(readSidebarClosed(saved)).toBe(true);
    writeSidebarClosed(saved, false);
    expect(saved.entries).toEqual({});
    expect(readSidebarClosed(storage({ [SIDEBAR_CLOSED_KEY]: "yes" }))).toBe(false);
  });

  it("saves the scheme and reads an unknown one as system", () => {
    const saved = storage();
    expect(readAppearance(saved)).toBe("system");
    writeAppearance(saved, "light");
    expect(saved.entries[APPEARANCE_KEY]).toBe("light");
    expect(readAppearance(saved)).toBe("light");
    expect(readAppearance(storage({ [APPEARANCE_KEY]: "blue" }))).toBe("system");
  });

  it("saves the language and reads an unknown one as system", () => {
    const saved = storage();
    expect(readLanguage(saved)).toBe("system");
    writeLanguage(saved, "zh");
    expect(saved.entries[LANGUAGE_KEY]).toBe("zh");
    expect(readLanguage(saved)).toBe("zh");
    expect(readLanguage(storage({ [LANGUAGE_KEY]: "fr" }))).toBe("system");
  });

  it("lets the address's scheme win over the saved one", () => {
    expect(schemeChoice("?scheme=dark", "light")).toBe("dark");
    expect(schemeChoice("?scheme=light", "dark")).toBe("light");
    expect(schemeChoice("", "light")).toBe("light");
    expect(schemeChoice("?scheme=blue", "dark")).toBe("dark");
  });

  it("lets a saved language win over the browser's", () => {
    expect(chosenLocale("en", "zh-CN")).toBe("en");
    expect(chosenLocale("zh", "en-US")).toBe("zh");
    expect(chosenLocale("system", "zh-TW")).toBe("zh");
    expect(chosenLocale("system", "fr-FR")).toBe("en");
  });
});

describe("the sidebar shortcut", () => {
  it("flips the saved fold on Cmd+B on a Mac and Ctrl+B elsewhere", () => {
    const saved = storage();
    expect(sidebarShortcut(key({ metaKey: true }), true, saved)).toBe(true);
    expect(readSidebarClosed(saved)).toBe(true);
    expect(sidebarShortcut(key({ metaKey: true }), true, saved)).toBe(false);
    expect(readSidebarClosed(saved)).toBe(false);
    expect(sidebarShortcut(key({ ctrlKey: true }), false, saved)).toBe(true);
    expect(readSidebarClosed(saved)).toBe(true);
  });

  it("reads the key's code when the layout's letter is not latin", () => {
    const saved = storage();
    expect(sidebarShortcut(key({ key: "и", metaKey: true }), true, saved)).toBe(true);
  });

  it("does nothing during an IME composition, with another modifier, or on another key", () => {
    const saved = storage();
    expect(sidebarShortcut(key({ metaKey: true, isComposing: true }), true, saved)).toBeNull();
    expect(sidebarShortcut(key({ ctrlKey: true }), true, saved)).toBeNull();
    expect(sidebarShortcut(key({ metaKey: true }), false, saved)).toBeNull();
    expect(sidebarShortcut(key({ metaKey: true, shiftKey: true }), true, saved)).toBeNull();
    expect(sidebarShortcut(key({ key: "n", code: "KeyN", metaKey: true }), true, saved)).toBeNull();
    expect(saved.entries).toEqual({});
  });
});
