// The navigation rail (k-webui-5, k-webui-7, k-webui-shell-1): Chats, Bots, Routines, Memory and Skills, and at the
// foot Search and Settings, each an icon over its label. Below 720 px it is a bar at the bottom of the window, and a
// room hides it. (k-webui-workdesk-1) Search opens the command palette, so a touch or mouse user finds it without the
// Cmd/Ctrl+K shortcut.
//
// Callers: `App.tsx`.
import type { Section } from "./chatStore";
import type { LibraryPage } from "./route";
import { type Locale, ourText } from "./text";
import { BookOpen, Bot, Brain, Clock, MessageCircle, Search, Settings } from "./ui";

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
          aria-current={libraryCurrent("routines")}
          onClick={() => props.onLibrary("routines")}
        >
          <Clock size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "rail.routines")}</span>
        </button>
        <button
          type="button"
          class="webui-rail-item"
          aria-current={libraryCurrent("memory")}
          onClick={() => props.onLibrary("memory")}
        >
          <Brain size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "rail.memory")}</span>
        </button>
        <button
          type="button"
          class="webui-rail-item"
          aria-current={libraryCurrent("skills")}
          onClick={() => props.onLibrary("skills")}
        >
          <BookOpen size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "rail.skills")}</span>
        </button>
      </div>
      <div class="webui-rail-foot">
        <button
          type="button"
          class="webui-rail-item"
          title={ourText(props.locale, "palette.open")}
          onClick={props.onSearch}
        >
          <Search size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "rail.search")}</span>
        </button>
        <button
          type="button"
          class="webui-rail-item"
          aria-label={ourText(props.locale, "palette.settings")}
          aria-current={props.settingsOpen ? "page" : undefined}
          onClick={props.onSettings}
        >
          <Settings size={20} aria-hidden="true" />
          <span class="webui-rail-label">{ourText(props.locale, "palette.settings")}</span>
        </button>
      </div>
    </nav>
  );
}
