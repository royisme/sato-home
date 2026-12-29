// Purpose: the command palette (k-webui-workdesk-1): its instant items cover spaces, bots, pages and actions and filter
// by the query, the highlight wraps both ways, search hits open a space or a memory file, and the view renders on the
// server as an accessible dialog with a listbox, one selected option and the empty state.
import { renderToString } from "@solidjs/web";
import { createComponent } from "solid-js";
import { describe, expect, it } from "vitest";
import {
  filterItems,
  hitItems,
  localItems,
  memoryKeyOf,
  moveActive,
  ordered,
  type PaletteActions,
  PaletteView,
} from "../src/CommandPalette";

const calls: string[] = [];
const ACTIONS: PaletteActions = {
  openSpace: (conv) => calls.push(`space:${conv}`),
  openBot: (name) => calls.push(`bot:${name}`),
  openPage: (page) => calls.push(`page:${page}`),
  openMemory: (key) => calls.push(`memory:${key}`),
  openSettings: () => calls.push("settings"),
  newSpace: () => calls.push("new-space"),
  newBot: () => calls.push("new-bot"),
};
const THREADS = [
  { conv: "thread:id:1", name: "French" },
  { conv: "chat", name: "Main" },
];
const BOTS = [{ name: "tutor" }];
const noop = () => {};

describe("items", () => {
  it("lists spaces, bots, the five pages and the two actions, and filters by label", () => {
    const items = localItems("en", THREADS, BOTS, ACTIONS);
    expect(items.map((item) => item.section)).toEqual([
      "spaces",
      "spaces",
      "bots",
      "pages",
      "pages",
      "pages",
      "pages",
      "pages",
      "pages",
      "actions",
      "actions",
    ]);
    expect(items.map((item) => item.label)).toContain("Settings");
    expect(filterItems(items, "  fre ").map((item) => item.label)).toEqual(["French"]);
    expect(filterItems(items, "NEW").map((item) => item.id)).toEqual(["action:new-space", "action:new-bot"]);
    expect(filterItems(items, "").length).toBe(items.length);
    const zh = localItems("zh", [], [], ACTIONS).map((item) => item.label);
    expect(zh).toContain("新建空间");
  });
  it("runs the chosen navigation", () => {
    calls.length = 0;
    for (const item of localItems("en", THREADS, BOTS, ACTIONS)) item.run();
    expect(calls).toEqual([
      "space:thread:id:1",
      "space:chat",
      "bot:tutor",
      "page:artifacts",
      "page:bench",
      "page:routines",
      "page:memory",
      "page:skills",
      "settings",
      "new-space",
      "new-bot",
    ]);
  });
  it("search hits open their space or their memory file, and come last", () => {
    calls.length = 0;
    const hits = hitItems(
      [
        { source: "line", path: null, line: null, conv: "thread:id:1", scope: "thread:id:1", snippet: "lesson" },
        { source: "file", path: "home/memory/a.md", line: 2, conv: null, scope: "shared", snippet: "note" },
        { source: "file", path: "workspace/notes/x.md", line: 1, conv: null, scope: "shared", snippet: "other" },
      ],
      ACTIONS,
    );
    for (const hit of hits) hit.run();
    expect(calls).toEqual(["space:thread:id:1", "memory:memory/a.md", "memory:null"]);
    expect(hits[1]?.hint).toBe("home/memory/a.md:2");
    const all = ordered([...hits, ...localItems("en", THREADS, [], ACTIONS)]);
    expect(all.at(-1)?.section).toBe("search");
    expect(all[0]?.section).toBe("spaces");
  });
  it("maps index paths to memory keys", () => {
    expect(memoryKeyOf("home/memory/a.md")).toBe("memory/a.md");
    expect(memoryKeyOf("home/MEMORY.md")).toBe("MEMORY.md");
    expect(memoryKeyOf("workspace/notes/x.md")).toBeNull();
    expect(memoryKeyOf(null)).toBeNull();
  });
});

describe("keyboard", () => {
  it("wraps the highlight at both ends and stays at 0 with nothing", () => {
    expect(moveActive(0, 3, 1)).toBe(1);
    expect(moveActive(2, 3, 1)).toBe(0);
    expect(moveActive(0, 3, -1)).toBe(2);
    expect(moveActive(0, 0, 1)).toBe(0);
  });
});

describe("view", () => {
  const render = (query: string, items = ordered(localItems("en", THREADS, BOTS, ACTIONS)), searching = false) =>
    renderToString(() =>
      createComponent(PaletteView, {
        locale: "en",
        query,
        items,
        active: 1,
        searching,
        onQuery: noop,
        onKeyDown: noop,
        onPick: noop,
        onHover: noop,
        onClose: noop,
      }),
    );
  it("is a modal dialog with a listbox, grouped options and one selected", () => {
    const html = render("");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="Command palette"');
    expect(html).toContain('role="listbox"');
    expect(html.match(/role="option"/g)?.length).toBe(11);
    expect(html.match(/aria-selected="true"/g)?.length).toBe(1);
    for (const word of ["Spaces", "Bots", "Pages", "Actions", "French", "tutor"]) expect(html).toContain(word);
  });
  it("shows the empty state, and the searching state instead of it", () => {
    expect(render("zzz", [])).toContain("No matches");
    const searching = render("zzz", [], true);
    expect(searching).toContain("Searching…");
    expect(searching).not.toContain("No matches");
  });
});
