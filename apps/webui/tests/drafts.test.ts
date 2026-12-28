// Purpose: the composer's kept draft (k-webui-uxfix-1) saves under `ha:draft:<conv>`, comes back once and is
// cleared, and a storage that throws keeps nothing without failing the composer.
import { describe, expect, it } from "vitest";
import { clearDraft, DRAFT_PREFIX, type DraftStorage, saveDraft, takeDraft } from "../src/drafts";

/** A storage over a plain map, as `sessionStorage` answers. */
function memoryStorage(): DraftStorage & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

/** A storage the browser refuses: every call throws. */
const refusing: DraftStorage = {
  getItem: () => {
    throw new Error("denied");
  },
  setItem: () => {
    throw new Error("denied");
  },
  removeItem: () => {
    throw new Error("denied");
  },
};

describe("drafts", () => {
  it("keeps a draft per conv and gives it back once", () => {
    const storage = memoryStorage();
    saveDraft("thread:id:1", "你好 @a", storage);
    saveDraft("chat", "other", storage);
    expect(storage.items.get(`${DRAFT_PREFIX}thread:id:1`)).toBe("你好 @a");
    expect(takeDraft("thread:id:1", storage)).toBe("你好 @a");
    expect(takeDraft("thread:id:1", storage)).toBeNull();
    expect(takeDraft("chat", storage)).toBe("other");
  });

  it("removes the kept draft for a blank text and after a send", () => {
    const storage = memoryStorage();
    saveDraft("chat", "words", storage);
    saveDraft("chat", "   ", storage);
    expect(storage.items.size).toBe(0);
    saveDraft("chat", "words", storage);
    clearDraft("chat", storage);
    expect(takeDraft("chat", storage)).toBeNull();
  });

  it("keeps nothing and never throws when the storage refuses or is missing", () => {
    expect(() => saveDraft("chat", "words", refusing)).not.toThrow();
    expect(takeDraft("chat", refusing)).toBeNull();
    expect(() => clearDraft("chat", refusing)).not.toThrow();
    expect(takeDraft("chat", undefined)).toBeNull();
  });
});
