// The Cmd/Ctrl+K command palette (k-webui-workdesk-1): one dialog that finds a space, a bot, a library page or an
// action as the owner types, and, from two characters on, the host's read-only FTS5 search over journal history and
// notes (`GET /api/workdesk/search`, debounced 180 ms; an answer older than the newest request is dropped). A
// conversation hit opens its space, a memory-file hit its Memory page. Arrow keys move the highlight, Enter runs it,
// Escape or a backdrop click closes. The pure helpers are exported for the tests; `PaletteView` only renders.
//
// Callers: `App.tsx` renders `CommandPalette` while the palette is open (Cmd/Ctrl+K or the rail's Search button).
import { createSignal, onCleanup, onSettled } from "solid-js";
import type { ChatApiDeps } from "./api";
import type { LibraryPage } from "./route";
import { type Locale, ourText, type TextKey } from "./text";
import { Search } from "./ui";
import { fetchSearch, type SearchHit } from "./workdeskApi";

export type PaletteSection = "spaces" | "bots" | "pages" | "actions" | "search";
export type PaletteItem = { id: string; section: PaletteSection; label: string; hint?: string; run: () => void };

/** What a chosen item does; `App.tsx` gives the real navigation. */
export type PaletteActions = {
  openSpace: (conv: string) => void;
  openBot: (name: string) => void;
  openPage: (page: LibraryPage) => void;
  openMemory: (key: string | null) => void;
  openSettings: () => void;
  newSpace: () => void;
  newBot: () => void;
};

const SECTIONS: readonly PaletteSection[] = ["spaces", "bots", "pages", "actions", "search"];
const SECTION_TEXT: Record<PaletteSection, TextKey> = {
  spaces: "palette.spaces",
  bots: "palette.bots",
  pages: "palette.pages",
  actions: "palette.actions",
  search: "palette.search",
};

/** The query length from which the history search runs, and its debounce. */
export const SEARCH_MIN = 2;
export const SEARCH_DEBOUNCE_MS = 180;

/** The instant items: every listed space and bot, the library pages and Settings, and the two create actions. */
export function localItems(
  locale: Locale,
  threads: readonly { conv: string; name: string }[],
  bots: readonly { name: string }[],
  actions: PaletteActions,
): PaletteItem[] {
  const text = (key: TextKey) => ourText(locale, key);
  const pages: [LibraryPage, TextKey][] = [
    ["artifacts", "rail.artifacts"],
    ["bench", "rail.workbench"],
    ["routines", "rail.routines"],
    ["memory", "rail.memory"],
    ["skills", "rail.skills"],
  ];
  return [
    ...threads.map((thread) => ({
      id: `space:${thread.conv}`,
      section: "spaces" as const,
      label: thread.name,
      run: () => actions.openSpace(thread.conv),
    })),
    ...bots.map((bot) => ({
      id: `bot:${bot.name}`,
      section: "bots" as const,
      label: bot.name,
      run: () => actions.openBot(bot.name),
    })),
    ...pages.map(([page, key]) => ({
      id: `page:${page}`,
      section: "pages" as const,
      label: text(key),
      run: () => actions.openPage(page),
    })),
    { id: "page:settings", section: "pages", label: text("palette.settings"), run: actions.openSettings },
    { id: "action:new-space", section: "actions", label: text("palette.newSpace"), run: actions.newSpace },
    { id: "action:new-bot", section: "actions", label: text("palette.newBot"), run: actions.newBot },
  ];
}

/** The items whose label or hint holds the query (case-insensitive); all of them for an empty query. */
export function filterItems(items: readonly PaletteItem[], query: string): PaletteItem[] {
  const wanted = query.trim().toLowerCase();
  if (wanted === "") return [...items];
  return items.filter(
    (item) => item.label.toLowerCase().includes(wanted) || (item.hint ?? "").toLowerCase().includes(wanted),
  );
}

/** The highlight after a move of `delta`, wrapping at both ends; 0 when there is nothing. */
export function moveActive(active: number, count: number, delta: number): number {
  if (count <= 0) return 0;
  return (((active + delta) % count) + count) % count;
}

/** A memory page key for an index path (`home/memory/a.md` is `memory/a.md`, `home/MEMORY.md` is `MEMORY.md`), else null. */
export function memoryKeyOf(path: string | null): string | null {
  const match = path === null ? null : /^(?:home|persona)\/(.+)$/.exec(path);
  if (match === null) return null;
  const rest = match[1] ?? "";
  return rest.startsWith("memory/") || (!rest.includes("/") && rest.endsWith(".md")) ? rest : null;
}

/** The search hits as items: a conversation line opens its space, a file line its memory page (or the list). */
export function hitItems(hits: readonly SearchHit[], actions: PaletteActions): PaletteItem[] {
  return hits.map((hit, index) => {
    const conv = hit.conv;
    const where = hit.path === null ? (conv ?? hit.scope) : `${hit.path}${hit.line === null ? "" : `:${hit.line}`}`;
    return {
      id: `hit:${index}:${where}`,
      section: "search",
      label: hit.snippet,
      hint: where,
      run: conv !== null ? () => actions.openSpace(conv) : () => actions.openMemory(memoryKeyOf(hit.path)),
    };
  });
}

/** The items in section order, as the list shows them and the highlight counts them. */
export const ordered = (items: readonly PaletteItem[]): PaletteItem[] =>
  SECTIONS.flatMap((section) => items.filter((item) => item.section === section));

export function PaletteView(props: {
  locale: Locale;
  query: string;
  items: readonly PaletteItem[];
  active: number;
  searching: boolean;
  onQuery: (query: string) => void;
  onKeyDown: (event: KeyboardEvent) => void;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
  onClose: () => void;
  inputRef?: (element: HTMLInputElement) => void;
}) {
  const text = (key: TextKey) => ourText(props.locale, key);
  const optionId = (index: number) => `cmdk-option-${index}`;
  const groups = () =>
    SECTIONS.map((section) => ({
      section,
      entries: props.items.map((item, index) => ({ item, index })).filter(({ item }) => item.section === section),
    })).filter((group) => group.entries.length > 0);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a backdrop click closes; the input handles Escape.
    <div
      class="cmdk-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div class="cmdk-dialog" role="dialog" aria-modal="true" aria-label={text("palette.label")}>
        <div class="cmdk-input-row">
          <Search aria-hidden="true" />
          <input
            ref={props.inputRef}
            class="cmdk-input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="cmdk-listbox"
            aria-activedescendant={props.items.length > 0 ? optionId(props.active) : undefined}
            aria-label={text("palette.label")}
            placeholder={text("palette.placeholder")}
            autocomplete="off"
            spellcheck={false}
            value={props.query}
            onInput={(event) => props.onQuery(event.currentTarget.value)}
            onKeyDown={(event) => props.onKeyDown(event)}
          />
        </div>
        <div class="cmdk-list" id="cmdk-listbox" role="listbox" aria-label={text("palette.label")}>
          {groups().map((group) => (
            <div class="cmdk-group" role="presentation">
              <div class="cmdk-group-label" aria-hidden="true">
                {text(SECTION_TEXT[group.section])}
              </div>
              {group.entries.map(({ item, index }) => (
                // biome-ignore lint/a11y/useFocusableInteractive: focus stays on the input, which points here by aria-activedescendant.
                <div
                  id={optionId(index)}
                  class="cmdk-option"
                  role="option"
                  aria-selected={index === props.active ? "true" : "false"}
                  onMouseMove={() => props.onHover(index)}
                  onClick={() => props.onPick(index)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") props.onPick(index);
                  }}
                >
                  <span class="cmdk-option-label">{item.label}</span>
                  {item.hint === undefined ? null : <span class="cmdk-option-hint">{item.hint}</span>}
                </div>
              ))}
            </div>
          ))}
          {props.items.length === 0 && !props.searching ? <p class="cmdk-empty">{text("palette.empty")}</p> : null}
          {props.searching ? (
            <p class="cmdk-status" role="status">
              {text("palette.searching")}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function CommandPalette(props: {
  locale: Locale;
  deps: ChatApiDeps;
  threads: readonly { conv: string; name: string }[];
  bots: readonly { name: string }[];
  actions: PaletteActions;
  onClose: () => void;
}) {
  const [query, setQuery] = createSignal("");
  const [hits, setHits] = createSignal<SearchHit[]>([]);
  const [searching, setSearching] = createSignal(false);
  const [active, setActive] = createSignal(0);
  let input: HTMLInputElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Grows per request; an answer whose number is not the newest is dropped. */
  let generation = 0;
  onCleanup(() => {
    generation += 1;
    if (timer !== undefined) clearTimeout(timer);
  });
  // Syncs with the document: the input takes the focus when the palette opens.
  onSettled(() => input?.focus({ preventScroll: true }));

  const items = () =>
    ordered([
      ...filterItems(localItems(props.locale, props.threads, props.bots, props.actions), query()),
      ...hitItems(hits(), props.actions),
    ]);

  const changeQuery = (next: string) => {
    setQuery(next);
    setActive(0);
    if (timer !== undefined) clearTimeout(timer);
    const wanted = next.trim();
    generation += 1;
    if (wanted.length < SEARCH_MIN) {
      setHits([]);
      setSearching(false);
      return;
    }
    const mine = generation;
    setSearching(true);
    timer = setTimeout(() => {
      fetchSearch(props.deps, wanted)
        .then((answer) => {
          if (mine === generation) setHits(answer.hits);
        })
        .catch(() => {
          if (mine === generation) setHits([]);
        })
        .finally(() => {
          if (mine === generation) setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
  };

  const pick = (index: number) => {
    const item = items()[index];
    if (item === undefined) return;
    props.onClose();
    item.run();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const count = items().length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive((now) => moveActive(now, count, event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      pick(active());
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    }
  };

  return (
    <PaletteView
      locale={props.locale}
      query={query()}
      items={items()}
      active={Math.min(active(), Math.max(0, items().length - 1))}
      searching={searching()}
      onQuery={changeQuery}
      onKeyDown={onKeyDown}
      onPick={pick}
      onHover={setActive}
      onClose={props.onClose}
      inputRef={(element) => {
        input = element;
      }}
    />
  );
}
