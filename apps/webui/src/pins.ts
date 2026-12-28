// Pinned bots (k-botform-1 acceptance 3a, rows B12 and B14) and pinned spaces (k-webui-5, row S10),
// kept as openbot's web client keeps its pins: a list of `{ kind: "agent", id: "bot:<name>" }` and
// `{ kind: "channel", id: <conv> }` in the browser's `localStorage`
// (`src/renderer/src/features/sidebar/sidebar-preferences.ts:20-29,134-149`), with no server sync; and
// the bots whose spaces the Bots sidebar shows folded. A storage that cannot be read or written
// (private mode, a full quota) leaves them in memory for this page only. The pure helpers say which
// bots the Bots rows list and which spaces are pinned, so a test runs them with no DOM.
//
// Callers: `App.tsx` makes the page's one `createPins` for `Sidebar.tsx` and `RoomDetails.tsx` (k-webui-6),
// `Sidebar.tsx` and `Room.tsx` read `pageStorage`; a test calls each function with a fake storage.
import { type Accessor, createSignal } from "solid-js";
import { type SidebarPinnedItem, sidebarPinnedItemKey } from "./ui";

/** The `localStorage` key of the pins. */
export const PINS_KEY = "homeagent.webui.pins";

/** The `localStorage` key of the collapsed bots in the Bots sidebar (all start expanded). */
export const COLLAPSED_BOTS_KEY = "homeagent.webui.bots.collapsed";

/** The prefix of a bot row's id (`memberProfile` of `rows.ts`). */
export const BOT_ID = "bot:";

/** The storage the pins live in: the browser's `localStorage`, or a test's stand-in. */
export type PinStorage = Pick<Storage, "getItem" | "setItem">;

const isPin = (value: unknown): value is SidebarPinnedItem =>
  typeof value === "object" &&
  value !== null &&
  "kind" in value &&
  (value.kind === "agent" || value.kind === "channel") &&
  "id" in value &&
  typeof value.id === "string";

/** The pins stored (none when none or junk is stored), or `null` when there is no storage or it cannot be read. */
function storedPins(storage: PinStorage | undefined): SidebarPinnedItem[] | null {
  if (storage === undefined) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(PINS_KEY);
  } catch {
    return null;
  }
  try {
    const value = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(value) ? value.filter(isPin).map((pin) => ({ kind: pin.kind, id: pin.id })) : [];
  } catch {
    return [];
  }
}

/** The pins stored, or none when there are none or the stored value cannot be read. */
export const readPins = (storage: PinStorage | undefined): SidebarPinnedItem[] => storedPins(storage) ?? [];

/** Stores the pins; a storage that refuses keeps them in memory only. Whether they were stored. */
export function writePins(storage: PinStorage | undefined, items: readonly SidebarPinnedItem[]): boolean {
  try {
    storage?.setItem(PINS_KEY, JSON.stringify(items));
    return storage !== undefined;
  } catch {
    return false; // The pins still hold for this page (see the file's first lines).
  }
}

/** The pin of a bot. */
export const botPin = (name: string): SidebarPinnedItem => ({ kind: "agent", id: `${BOT_ID}${name}` });

/** The pin of a space. */
export const spacePin = (conv: string): SidebarPinnedItem => ({ kind: "channel", id: conv });

/** Whether `conv` is currently pinned. */
export const isSpacePinned = (conv: string, items: readonly SidebarPinnedItem[]): boolean =>
  items.some((item) => item.kind === "channel" && item.id === conv);

/** The pinned spaces in pin order; a pin whose thread is gone yields nothing. */
export function pinnedSpaces<T extends { conv: string }>(
  spaces: readonly T[],
  items: readonly SidebarPinnedItem[],
): T[] {
  const byConv = new Map(spaces.map((space) => [space.conv, space]));
  const result: T[] = [];
  for (const item of items) {
    if (item.kind !== "channel") continue;
    const found = byConv.get(item.id);
    if (found !== undefined) result.push(found);
  }
  return result;
}

/** The collapsed bot names stored (empty by default so all bots start expanded). */
export function readCollapsedBots(storage: PinStorage | undefined): string[] {
  try {
    const raw = storage?.getItem(COLLAPSED_BOTS_KEY);
    if (raw === null || raw === undefined) return [];
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

/** Stores the collapsed bot names; a storage that refuses keeps them in memory only. */
export function writeCollapsedBots(storage: PinStorage | undefined, names: readonly string[]): void {
  try {
    storage?.setItem(COLLAPSED_BOTS_KEY, JSON.stringify(names));
  } catch {
    // Kept in memory only when storage rejects writes.
  }
}

/** `items` with `item` at the end, once (openbot's `pinSidebarItem`). */
export const withPin = (items: readonly SidebarPinnedItem[], item: SidebarPinnedItem): SidebarPinnedItem[] =>
  items.some((each) => sidebarPinnedItemKey(each) === sidebarPinnedItemKey(item)) ? [...items] : [...items, item];

/** `items` without `item` (openbot's `unpinSidebarItem`). */
export const withoutPin = (items: readonly SidebarPinnedItem[], item: SidebarPinnedItem): SidebarPinnedItem[] =>
  items.filter((each) => sidebarPinnedItemKey(each) !== sidebarPinnedItemKey(item));

/** The bots the Bots rows list: those not pinned, as openbot's list leaves pinned agents out. */
export function unpinnedBots<T extends { id: string }>(bots: readonly T[], items: readonly SidebarPinnedItem[]): T[] {
  const pinned = new Set(items.filter((item) => item.kind === "agent").map((item) => item.id));
  return bots.filter((bot) => !pinned.has(bot.id));
}

/** The page's pins: read once, and each change starts from the pins stored now, since another tab of the page
 * may have changed them; while this page's last write failed, its own copy is the newest. */
export function createPins(storage: PinStorage | undefined): {
  items: Accessor<SidebarPinnedItem[]>;
  pin: (item: SidebarPinnedItem) => void;
  unpin: (item: SidebarPinnedItem) => void;
  reorder: (items: SidebarPinnedItem[]) => void;
} {
  const [items, setItems] = createSignal<SidebarPinnedItem[]>(readPins(storage));
  let stored = true;
  const change = (next: (current: SidebarPinnedItem[]) => SidebarPinnedItem[]) => {
    const result = next((stored ? storedPins(storage) : null) ?? items());
    setItems(result);
    stored = writePins(storage, result);
  };
  return {
    items,
    pin: (item) => change((current) => withPin(current, item)),
    unpin: (item) => change((current) => withoutPin(current, item)),
    // Openbot's pinned group reorders the bot pins it shows, which may be stale: a pin another tab removed stays
    // removed, and every other stored pin (the space pins of k-webui-5, a bot pinned in another tab) keeps its place
    // after them.
    reorder: (next) =>
      change((current) => {
        const has = (items: readonly SidebarPinnedItem[], item: SidebarPinnedItem) =>
          items.some((each) => sidebarPinnedItemKey(each) === sidebarPinnedItemKey(item));
        const kept = next.filter((item) => has(current, item));
        return [...kept, ...current.filter((item) => !has(kept, item))];
      }),
  };
}

/** The browser's `localStorage`, or none when reading it throws (a page that may not store). */
export function pageStorage(): PinStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}
