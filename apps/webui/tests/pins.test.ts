// Purpose: bot pins (k-botform-1 3a) live in localStorage, take a bot out of the Bots rows and into
// openbot's pinned group, come back on Unpin, show nothing for a gone bot, go on delete, and leave
// the Bots section with no `bot.none` line when every bot is pinned; (k-webui-5) space pins sit
// beside them and survive a reorder of the bots, and the collapsed bots are kept.
import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import {
  botPin,
  COLLAPSED_BOTS_KEY,
  createPins,
  isSpacePinned,
  PINS_KEY,
  type PinStorage,
  pinnedSpaces,
  readCollapsedBots,
  readPins,
  spacePin,
  unpinnedBots,
  writeCollapsedBots,
  writePins,
} from "../src/pins";
import { memberProfile } from "../src/rows";
import { createSidebarScope, type SidebarProps } from "../src/sidebar/scope";

/** A storage held in a map, as the browser's `localStorage` holds strings. */
function fakeStorage(): PinStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

const BOTS = [memberProfile("a", "en"), memberProfile("翻译", "en")];

/** The listeners openbot's scope adds to the page; the tests run with no DOM, so they go nowhere. */
const noListeners = { addEventListener: () => undefined, removeEventListener: () => undefined };

/** Openbot's sidebar scope over our agents, with the pins given: what its pinned group resolves. */
function pinnedGroup(agents: SidebarProps["agents"], pinnedItems: SidebarProps["pinnedItems"]): string[] {
  vi.stubGlobal("document", noListeners);
  vi.stubGlobal("window", noListeners);
  return createRoot((dispose) => {
    const ignore = () => undefined;
    const scope = createSidebarScope({
      serverName: "homeAgent",
      agents,
      activeAgentId: "",
      people: [],
      directThreads: [],
      activeDirectMemberId: null,
      agentStates: {},
      agentMoods: {},
      layout: { revision: 0, sections: [], order: [], agentAssignments: {}, agentOrder: [] },
      collapsedSectionIds: [],
      onMutateLayout: async () => undefined,
      onToggleSection: ignore,
      pinnedItems,
      peopleOrder: [],
      onPin: ignore,
      onUnpin: ignore,
      onReorderPinned: ignore,
      onReorderPeople: ignore,
      onSelectAgent: ignore,
      onSelectPerson: ignore,
      createSupported: true,
      onCreateAgent: ignore,
      onEditAgent: ignore,
      onDeleteAgent: async () => undefined,
      compact: false,
      onExpand: ignore,
      marketplaceSupported: false,
      onOpenSearch: ignore,
      onOpenMarketplace: ignore,
      layoutMutable: false,
      deleteSupported: true,
    });
    const ids = scope.resolvedPinnedItems().map((item) => item.chat.id);
    dispose();
    vi.unstubAllGlobals();
    return ids;
  });
}

describe("pins", () => {
  it("pinning a bot stores it in localStorage as openbot's agent pin", () => {
    const storage = fakeStorage();
    const pins = createRoot(() => createPins(storage));
    pins.pin(botPin("a"));
    pins.pin(botPin("a"));
    expect(pins.items()).toEqual([{ kind: "agent", id: "bot:a" }]);
    expect(JSON.parse(storage.values.get(PINS_KEY) ?? "null")).toEqual([{ kind: "agent", id: "bot:a" }]);
    expect(readPins(storage)).toEqual([{ kind: "agent", id: "bot:a" }]);
  });
  it("takes a pinned bot out of the Bots rows and into the pinned group; Unpin puts it back", () => {
    const pins = createRoot(() => createPins(fakeStorage()));
    pins.pin(botPin("a"));
    expect(unpinnedBots(BOTS, pins.items()).map((bot) => bot.id)).toEqual(["bot:翻译"]);
    expect(pinnedGroup(BOTS, pins.items())).toEqual(["bot:a"]);
    pins.unpin(botPin("a"));
    expect(unpinnedBots(BOTS, pins.items()).map((bot) => bot.id)).toEqual(["bot:a", "bot:翻译"]);
    expect(pinnedGroup(BOTS, pins.items())).toEqual([]);
  });
  it("a pin of a bot not in the list shows nothing", () => {
    const items = [botPin("gone"), botPin("a")];
    expect(pinnedGroup(BOTS, items)).toEqual(["bot:a"]);
  });
  it("a successful delete's unpin removes the bot's pin from storage", () => {
    const storage = fakeStorage();
    const pins = createRoot(() => createPins(storage));
    pins.pin(botPin("a"));
    pins.pin(botPin("翻译"));
    pins.unpin(botPin("a"));
    expect(readPins(storage)).toEqual([{ kind: "agent", id: "bot:翻译" }]);
  });
  it("with every bot pinned the Bots rows list no bot", () => {
    expect(unpinnedBots(BOTS, [botPin("a"), botPin("翻译")])).toEqual([]);
  });
  it("a storage that throws or holds no list leaves no pins and keeps them in memory", () => {
    const broken: PinStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(readPins(broken)).toEqual([]);
    expect(() => writePins(broken, [botPin("a")])).not.toThrow();
    const pins = createRoot(() => createPins(broken));
    pins.pin(botPin("a"));
    expect(pins.items()).toEqual([{ kind: "agent", id: "bot:a" }]);
    const junk = fakeStorage();
    junk.values.set(PINS_KEY, "{not json");
    expect(readPins(junk)).toEqual([]);
  });
  it("stores space pins alongside bot pins and ignores gone spaces", () => {
    const storage = fakeStorage();
    const pins = createRoot(() => createPins(storage));
    pins.pin(botPin("a"));
    pins.pin(spacePin("thread:法语"));
    pins.pin(spacePin("thread:gone"));
    expect(readPins(storage)).toEqual([
      { kind: "agent", id: "bot:a" },
      { kind: "channel", id: "thread:法语" },
      { kind: "channel", id: "thread:gone" },
    ]);
    expect(isSpacePinned("thread:法语", pins.items())).toBe(true);
    expect(pinnedSpaces([{ conv: "thread:法语" }, { conv: "thread:周末计划" }], pins.items())).toEqual([
      { conv: "thread:法语" },
    ]);
  });
  it("reordering the pinned bots keeps the space pins", () => {
    const storage = fakeStorage();
    const pins = createRoot(() => createPins(storage));
    pins.pin(botPin("a"));
    pins.pin(spacePin("thread:法语"));
    pins.pin(botPin("翻译"));
    pins.reorder([botPin("翻译"), botPin("a")]);
    expect(readPins(storage)).toEqual([botPin("翻译"), botPin("a"), spacePin("thread:法语")]);
  });
  it("a change in one tab starts from the pins another tab stored, so a bot reorder keeps a space pinned there and brings back no pin removed there", () => {
    const storage = fakeStorage();
    const first = createRoot(() => createPins(storage));
    first.pin(botPin("a"));
    first.pin(botPin("翻译"));
    const second = createRoot(() => createPins(storage));
    first.pin(spacePin("thread:法语"));
    second.reorder([botPin("翻译"), botPin("a")]);
    expect(readPins(storage)).toEqual([botPin("翻译"), botPin("a"), spacePin("thread:法语")]);
    second.pin(botPin("b"));
    first.unpin(botPin("a"));
    expect(readPins(storage)).toEqual([botPin("翻译"), spacePin("thread:法语"), botPin("b")]);
    second.reorder([botPin("a"), botPin("b"), botPin("翻译")]);
    expect(readPins(storage)).toEqual([botPin("b"), botPin("翻译"), spacePin("thread:法语")]);
  });
  it("persists collapsed bot names so all bots start expanded by default", () => {
    const storage = fakeStorage();
    expect(readCollapsedBots(storage)).toEqual([]);
    writeCollapsedBots(storage, ["a"]);
    expect(JSON.parse(storage.values.get(COLLAPSED_BOTS_KEY) ?? "null")).toEqual(["a"]);
    expect(readCollapsedBots(storage)).toEqual(["a"]);
  });
});
