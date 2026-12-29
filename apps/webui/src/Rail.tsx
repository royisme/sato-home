// The navigation rail (k-webui-5, k-webui-7, k-webui-shell-1): Chats, Bots, Artifacts, Workbench, Routines, Memory
// and Skills, and at the foot Search and Settings, each an icon over its label. Below 720 px it is a bar at the bottom
// of the window, and a room hides it. (k-artifacts-2, k-bench-2) The bar holds Chats, Bots, Artifacts, Workbench and
// More, whose menu holds the rest. (k-webui-workdesk-1) Search opens the command palette, so a touch or mouse user finds it without the
// Cmd/Ctrl+K shortcut.
//
// Callers: `App.tsx`. A test renders it on the server.
import { For } from "solid-js";
import type { Section } from "./chatStore";
import type { LibraryPage } from "./route";
import { type Locale, ourText } from "./text";
import {
  BookOpen,
  Bot,
  Brain,
  Clock,
  ContextMenu,
  Ellipsis,
  FlaskConical,
  MessageCircle,
  Search,
  Settings,
  Shapes,
} from "./ui";

export function Rail(props: {
  locale: Locale;
  section: Section;
  libraryPage: LibraryPage | null;
  settingsOpen: boolean;
  onChats: () => void;
  onBots: () => void;
  onLibrary: (page: LibraryPage) => void;
  onSettings: () => void;
  onSearch: () => void;
}) {
  const sectionCurrent = (section: Section) =>
    !props.settingsOpen && props.libraryPage === null && props.section === section ? "page" : undefined;
  const libraryCurrent = (page: LibraryPage) =>
    !props.settingsOpen && props.libraryPage === page ? "page" : undefined;
  const pages = [
    { page: "routines", key: "rail.routines", icon: Clock },
    { page: "memory", key: "rail.memory", icon: Brain },
    { page: "skills", key: "rail.skills", icon: BookOpen },
  ] as const;
  const inMore = () => props.settingsOpen || pages.some(({ page }) => libraryCurrent(page) !== undefined);

  return (
    <nav class="webui-rail" aria-label={ourText(props.locale, "rail.nav")}>
      <div class="webui-rail-group">
        <button type="button" class="webui-rail-item" aria-current={sectionCurrent("chats")} onClick={props.onChats}>
          <MessageCircle size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "rail.chats")}</span>
        </button>
        <button type="button" class="webui-rail-item" aria-current={sectionCurrent("bots")} onClick={props.onBots}>
          <Bot size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "rail.bots")}</span>
        </button>
        <button
          type="button"
          class="webui-rail-item"
          aria-current={libraryCurrent("artifacts")}
          onClick={() => props.onLibrary("artifacts")}
        >
          <Shapes size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "rail.artifacts")}</span>
        </button>
        <button
          type="button"
          class="webui-rail-item"
          aria-current={libraryCurrent("bench")}
          onClick={() => props.onLibrary("bench")}
        >
          <FlaskConical size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "rail.workbench")}</span>
        </button>
        <For each={pages}>
          {({ page, key, icon }) => (
            <button
              type="button"
              class="webui-rail-item"
              data-phone="more"
              aria-current={libraryCurrent(page)}
              onClick={() => props.onLibrary(page)}
            >
              {icon({ size: 20, "aria-hidden": "true" })}
              <span class="webui-rail-label">{ourText(props.locale, key)}</span>
            </button>
          )}
        </For>
      </div>
      <div class="webui-rail-foot">
        <button
          type="button"
          class="webui-rail-item"
          data-phone="more"
          title={ourText(props.locale, "palette.open")}
          onClick={props.onSearch}
        >
          <Search size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "rail.search")}</span>
        </button>
        <button
          type="button"
          class="webui-rail-item"
          data-phone="more"
          aria-label={ourText(props.locale, "palette.settings")}
          aria-current={props.settingsOpen ? "page" : undefined}
          onClick={props.onSettings}
        >
          <Settings size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "palette.settings")}</span>
        </button>
        <ContextMenu.Root>
          <ContextMenu.Trigger
            as="button"
            press
            class="webui-rail-item webui-rail-more"
            aria-current={inMore() ? "page" : undefined}
          >
            <Ellipsis size={20} aria-hidden="true" />
            <span class="webui-rail-label">{ourText(props.locale, "rail.more")}</span>
          </ContextMenu.Trigger>
          <ContextMenu.Portal>
            <ContextMenu.Content class="webui-more-menu" placed aria-label={ourText(props.locale, "rail.more")}>
              <For each={pages}>
                {({ page, key, icon }) => (
                  <ContextMenu.Item current={libraryCurrent(page) !== undefined} onSelect={() => props.onLibrary(page)}>
                    {icon({ "aria-hidden": "true" })}
                    {ourText(props.locale, key)}
                  </ContextMenu.Item>
                )}
              </For>
              <ContextMenu.Item onSelect={props.onSearch}>
                <Search aria-hidden="true" />
                {ourText(props.locale, "rail.search")}
              </ContextMenu.Item>
              <ContextMenu.Item current={props.settingsOpen} onSelect={props.onSettings}>
                <Settings aria-hidden="true" />
                {ourText(props.locale, "palette.settings")}
              </ContextMenu.Item>
            </ContextMenu.Content>
          </ContextMenu.Portal>
        </ContextMenu.Root>
      </div>
    </nav>
  );
}
