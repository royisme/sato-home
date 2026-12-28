// Verifies a sidebar row's plain-text preview and unread mark, an event row's split, and the cloud sidebar's search filter, relative age, space order, list view and a bot's spaces (k-webui-5), and the section bodies that keep an approval in flight across a rail switch (k-webui-5b).
import { describe, expect, it } from "vitest";
import type { Bot, ThreadSummary } from "../src/api";
import { spacePin } from "../src/pins";
import {
  botSpaces,
  filterBots,
  filterSpaces,
  formatRelativeAge,
  listView,
  orderSpaces,
  rowState,
  sectionBodies,
  splitEvent,
  threadAgent,
} from "../src/rows";

const thread = (lastSeq: number, text: string | null): ThreadSummary => ({
  conv: "thread:法语",
  name: "法语",
  lastSeq,
  last: text === null ? null : { kind: "agent_said", at: 1_700_000_000_000, text },
  members: [],
});

describe("sidebar rows", () => {
  it("previews a markdown last line as plain text and dates the row by it", () => {
    const agent = threadAgent(thread(4, "**Bonjour** — see [the list](https://example.com) and `code`"));
    expect(agent.preview).toBe("Bonjour — see the list and code");
    expect(agent.name).toBe("法语");
    expect(agent.avatarSeed).toBe("thread:法语");
    expect(agent.updatedAt).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it("has no preview and no time for a thread with no line", () => {
    const agent = threadAgent(thread(0, null));
    expect(agent.preview).toBe("");
    expect(agent.updatedAt).toBeNull();
  });

  it("marks a row unread while lastSeq is past the seen seq, never the open room", () => {
    expect(rowState(thread(5, "x"), 4, null)).toEqual({ kind: "unread", count: 0 });
    expect(rowState(thread(5, "x"), 5, null)).toBeUndefined();
    expect(rowState(thread(5, "x"), 4, "thread:法语")).toBeUndefined();
  });
});

describe("event rows", () => {
  it("has no rest (no toggle) for one line", () => {
    expect(splitEvent("  woke at 7  ")).toEqual({ first: "woke at 7", rest: null });
    expect(splitEvent("woke at 7\n\n")).toEqual({ first: "woke at 7", rest: null });
  });

  it("splits the first line from the rest", () => {
    expect(splitEvent("ran a command\n- one\n- two")).toEqual({ first: "ran a command", rest: "- one\n- two" });
  });
});

describe("cloud sidebar helpers", () => {
  const spaces: ThreadSummary[] = [
    {
      conv: "thread:empty-b",
      name: "Beta empty",
      lastSeq: 0,
      last: null,
      members: ["a"],
    },
    {
      conv: "thread:older",
      name: "Home",
      lastSeq: 3,
      last: { kind: "agent_said", at: 1_700_000_010_000, text: "Check the **thermostat** tomorrow" },
      members: ["a", "b"],
    },
    {
      conv: "thread:newest",
      name: "Weekend",
      lastSeq: 5,
      last: { kind: "owner_said", at: 1_700_000_050_000, text: "Pack gloves" },
      members: ["b"],
    },
    {
      conv: "thread:empty-a",
      name: "Alpha empty",
      lastSeq: 0,
      last: null,
      members: [],
    },
  ];

  it("filters spaces by name or latest line case-insensitively", () => {
    expect(filterSpaces(spaces, "HOME").map((s) => s.conv)).toEqual(["thread:older"]);
    expect(filterSpaces(spaces, "THERMOSTAT").map((s) => s.conv)).toEqual(["thread:older"]);
    expect(filterSpaces(spaces, "gloves").map((s) => s.conv)).toEqual(["thread:newest"]);
    expect(filterSpaces(spaces, "zzz")).toEqual([]);
    expect(filterSpaces(spaces, "   ").length).toBe(4);
  });

  it("formats relative age at all boundaries", () => {
    const now = 1_700_000_000_000;
    const fmt = (d: Date) => `M${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
    expect(formatRelativeAge(now - 59_000, now, "en", fmt)).toBe("now");
    expect(formatRelativeAge(now - 59_000, now, "zh", fmt)).toBe("刚刚");
    expect(formatRelativeAge(now - 60_000, now, "en", fmt)).toBe("1m");
    expect(formatRelativeAge(now - 59 * 60_000, now, "en", fmt)).toBe("59m");
    expect(formatRelativeAge(now - 23 * 3_600_000, now, "en", fmt)).toBe("23h");
    expect(formatRelativeAge(now - 6 * 86_400_000, now, "en", fmt)).toBe("6d");
    expect(formatRelativeAge(now - 7 * 86_400_000, now, "en", fmt)).toBe(fmt(new Date(now - 7 * 86_400_000)));
  });

  it("shows a list's search result only once the list is known, a known empty list included", () => {
    expect(listView(null, "", 0)).toBe("unknown");
    expect(listView(undefined, "plan", 0)).toBe("unknown");
    expect(listView([], "", 0)).toBe("empty");
    expect(listView([], "plan", 0)).toBe("noHit");
    expect(listView(spaces, "zzz", 0)).toBe("noHit");
    expect(listView(spaces, "home", 1)).toBe("rows");
    expect(listView(spaces, "  ", 0)).toBe("rows");
  });

  it("keeps the Chats body, with its waiting group, mounted across Chats -> Bots -> Chats", () => {
    // A switch only hides the Chats body, so an Allow or Deny in flight keeps its disabled pair and its notice.
    const walk = (["chats", "bots", "chats"] as const).map(sectionBodies);
    expect(walk).toEqual([
      { chats: "shown", bots: "absent" },
      { chats: "hidden", bots: "shown" },
      { chats: "shown", bots: "absent" },
    ]);
  });

  it("orders spaces: pinned first, then newest last.at, then no-line by name", () => {
    const pins = [spacePin("thread:gone"), spacePin("thread:older")];
    const ordered = orderSpaces(spaces, pins);
    expect(ordered.pinned.map((s) => s.conv)).toEqual(["thread:older"]);
    expect(ordered.unpinned.map((s) => s.conv)).toEqual(["thread:newest", "thread:empty-a", "thread:empty-b"]);
    expect(ordered.all.map((s) => s.conv)).toEqual([
      "thread:older",
      "thread:newest",
      "thread:empty-a",
      "thread:empty-b",
    ]);
  });

  it("finds a bot's spaces from members and filters bots by name only", () => {
    expect(botSpaces("a", spaces).map((s) => s.conv)).toEqual(["thread:older", "thread:empty-b"]);
    expect(botSpaces("c", spaces)).toEqual([]);
    const bots: Bot[] = [
      { name: "Planner", model: "", thinking: "", text: "Weather", version: "v1", spaces: [] },
      { name: "翻译", model: "", thinking: "", text: "French", version: "v1", spaces: [] },
    ];
    expect(filterBots(bots, "plan").map((b) => b.name)).toEqual(["Planner"]);
    expect(filterBots(bots, "Weather")).toEqual([]);
  });
});
