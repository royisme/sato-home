// Verifies hash routing (#/<conv>) and monotonic per-conversation seen high-water persistence.
import { describe, expect, it } from "vitest";
import { convOfHash, detailsOf, hashFor, openRoomOf } from "../src/route";
import { createSeen, isUnread, newestShownSeq } from "../src/seen";

describe("chat/route", () => {
  const threads = [
    { conv: "main", name: "Main", lastSeq: 12 },
    { conv: "side/room", name: "Side", lastSeq: 4 },
    { conv: "thread:法语学习", name: "法语学习", lastSeq: 9 },
  ];

  it("parses and formats #/<conv> hashes including non-ASCII ids and opens no room on empty/unknown hash", () => {
    const hash = hashFor("side/room");
    expect(hash).toBe("#/side%2Froom");
    expect(convOfHash(hash)).toBe("side/room");

    const cjkHash = hashFor("thread:法语学习");
    expect(cjkHash).toBe("#/thread%3A%E6%B3%95%E8%AF%AD%E5%AD%A6%E4%B9%A0");
    expect(convOfHash(cjkHash)).toBe("thread:法语学习");
    expect(openRoomOf(cjkHash, threads)).toBe("thread:法语学习");

    expect(convOfHash("#/")).toBeNull();
    expect(convOfHash("#/%ZZ")).toBeNull();
    expect(convOfHash("")).toBeNull();

    expect(openRoomOf("", threads)).toBeNull();
    expect(openRoomOf("#", threads)).toBeNull();
    expect(openRoomOf("#/", threads)).toBeNull();
    expect(openRoomOf("#/side%2Froom", threads)).toBe("side/room");
    expect(openRoomOf("#/missing", threads)).toBeNull();
  });

  it("carries the details drawer after the room's conv without changing the room it opens (k-webui-6)", () => {
    const open = hashFor("thread:法语学习", true);
    expect(open).toBe("#/thread%3A%E6%B3%95%E8%AF%AD%E5%AD%A6%E4%B9%A0?details");
    expect(convOfHash(open)).toBe("thread:法语学习");
    expect(openRoomOf(open, threads)).toBe("thread:法语学习");
    expect(detailsOf(open)).toBe(true);
    expect(detailsOf(hashFor("thread:法语学习"))).toBe(false);
    expect(detailsOf("#/?details")).toBe(false);
    expect(convOfHash(hashFor("a?details"))).toBe("a?details");
    expect(detailsOf(hashFor("a?details"))).toBe(false);
  });
});

describe("chat/seen", () => {
  it("computes newestShownSeq from shown lines only (0 when empty)", () => {
    expect(newestShownSeq([])).toBe(0);
    expect(newestShownSeq([{ seq: 3 }, { seq: 12 }, { seq: 8 }])).toBe(12);
  });

  it("advances monotonically, survives invalid stored text and detects unread state", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    store.set("homeagent.chat.seen.main", "not-a-number");
    const seen = createSeen(storage);
    expect(seen.seenSeq("main")).toBe(0);

    seen.markSeen("main", 10);
    expect(seen.seenSeq("main")).toBe(10);
    expect(seen.version()).toBe(1);

    // Lower seq must never move the watermark backward or notify listeners.
    seen.markSeen("main", 8);
    expect(seen.seenSeq("main")).toBe(10);
    expect(seen.version()).toBe(1);

    expect(isUnread(10, seen.seenSeq("main"))).toBe(false);
    expect(isUnread(11, seen.seenSeq("main"))).toBe(true);
  });
});
