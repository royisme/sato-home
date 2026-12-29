// The chat app's one place of state (k-webui-1, k-webui-5, `docs/web-rules.md`): the zustand store
// of `chatStore.ts` with its loader, the owner's seen seqs, and the open room from the hash. It reads
// the list, the attention and the bots on load, after each `idle` of the open room, after each
// approval answer and every 15 s; it opens the room's newest lines, then its stream. The shell
// follows OpenBot Cloud (UI-MAP section 0): a 56 px labelled `Rail` (`Chats`, `Bots`, `Settings` at
// the foot), a 272 px section sidebar with a 16 px collapse/show edge handle saved under the fold
// preference (and Cmd/Ctrl+B), and the bordered main pane starting at x=360 (x=80 when hidden).
// Below 720 px the rail stays and the section sidebar or the room fills the rest. (k-webui-6) It holds
// the page's pins, which the sidebar's row menu and the room's details drawer both change, and starts
// the one notifier on the store. (k-webui-workdesk-1) Cmd/Ctrl+K, or the rail's Search button, opens the command
// palette over every pane; its New space opens the same `SpaceDialog` the sidebar opens.
//
// Callers: `main.tsx` renders it once.
import { createEffect, createMemo, createSignal, Match, onCleanup, onSettled, Show, Switch } from "solid-js";
import {
  type ApprovalDecision,
  type ApprovalResult,
  type AskingRequest,
  type ChatApi,
  createChatApi,
  pageToken,
} from "./api";
import type { QuestionApiDeps } from "./api-questions";
import { ArtifactsPage } from "./artifacts/ArtifactsPage";
import { BotForm } from "./BotForm";
import { BenchPage } from "./bench/BenchPage";
import { measureModel } from "./bench/draft";
import { CommandPalette, type PaletteActions } from "./CommandPalette";
import type { ChatLoader, Section } from "./chatStore";
import { type ChatState, createChatLoader, createChatStore } from "./chatStore";
import { MemoryPage } from "./MemoryPage";
import { createNotifier, openFromNotice, pagePermission, showNotice } from "./notify";
import { createPins, pageStorage } from "./pins";
import { readSidebarClosed, sidebarShortcut, writeSidebarClosed } from "./prefs";
import { Rail } from "./Rail";
import { Room } from "./Room";
import { RoutinesPage } from "./RoutinesPage";
import { openRoomStream } from "./roomStream";
import {
  clearHash,
  convOfHash,
  detailsOf,
  libraryOfHash,
  openLibraryHash,
  openRoomHash,
  openRoomOf,
  readHash,
  subscribeHash,
} from "./route";
import type { AnsweredApproval } from "./rows";
import { Settings, type SettingsChoices } from "./Settings";
import { Sidebar } from "./Sidebar";
import { SkillsPage } from "./SkillsPage";
import { SpaceDialog } from "./SpaceDialog";
import type { Seen } from "./seen";
import { createSeen } from "./seen";
import { type Locale, ourText } from "./text";

/** How often the list and the attention are read again with nothing else happening. */
export const REFRESH_MS = 15_000;

/** Below this width the app shows the rail beside one pane (section sidebar or room). */
const NARROW_QUERY = "(max-width: 719px)";

/** Cmd is the shortcut's key on a Mac (and an iPad that says Mac), Ctrl elsewhere. */
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** What every screen reads and calls; built once by `App`. */
export type Chat = {
  locale: Locale;
  /** The routes, for the calls that are no read of the store: upload, add a space, a file's URL (k-webui-4). */
  api: ChatApi;
  state: () => ChatState;
  loader: ChatLoader;
  seen: Seen;
  /** Changes after every seen mark, so a row re-reads its unread mark. */
  seenVersion: () => number;
  /** The open room's conv, or null. */
  openConv: () => string | null;
  /** True while the open room's details drawer is open (the hash says so, k-webui-6). */
  details: () => boolean;
  /** The page's pinned spaces and bots (k-webui-5), one copy for every screen. */
  pins: ReturnType<typeof createPins>;
  /** Reads the list and the attention again. */
  refresh: () => void;
  /** The calls of the single-choice question cards (evo-a2). */
  questionDeps: QuestionApiDeps;
  /** Answers one approval; the list and the attention are read again after the answer. */
  answer: (request: AskingRequest, decision: ApprovalDecision) => Promise<ApprovalResult>;
  /** The approvals answered on this page since it loaded; a room shows its own. */
  answered: () => readonly AnsweredApproval[];
  /** Reads a room's newest lines again and reopens its stream (the retry of a failed read). */
  reopen: () => void;
  /** Opens Settings. */
  openSettings: () => void;
  /** Switches the rail's section sidebar (`chats` | `bots`). */
  setSection: (section: Section) => void;
  /** Reads the bots again, and the list, whose spaces carry the members a bot write changes. */
  refreshBots: () => Promise<void>;
  /** The bot form in the room pane: `name` null to add a bot; null when no form is open. */
  botForm: () => BotFormTarget | null;
  /** Opens the form of a bot, or the empty form with null. */
  openBotForm: (name: string | null) => void;
  closeBotForm: () => void;
};

/** One opening of the bot form; a new opening is a new object, so the form starts again. */
export type BotFormTarget = { name: string | null };

export function App(props: { locale: Locale; choices: SettingsChoices }) {
  const api: ChatApi = createChatApi({ fetch: (url, init) => window.fetch(url, init), token: pageToken });
  const storage = window.localStorage;
  const store = createChatStore();
  store.getState().setSidebarHidden(readSidebarClosed(storage));
  const loader = createChatLoader(store, api);
  const seen = createSeen(storage);

  const [state, setState] = createSignal<ChatState>(store.getState(), { equals: false });
  onCleanup(store.subscribe((next) => setState(next)));
  const [seenVersion, setSeenVersion] = createSignal(seen.version());
  onCleanup(seen.subscribe(() => setSeenVersion(seen.version())));
  const [hash, setHash] = createSignal(readHash());
  onCleanup(subscribeHash(() => setHash(readHash())));

  /** The active read-only library route (`#/routines`, `#/memory`, `#/skills` or a detail), else null. */
  const library = createMemo(() => libraryOfHash(hash()));

  /** The hash's conv while the list is unread; once read, only a listed thread opens. Never opens for library hashes. */
  const openConv = createMemo(() => {
    if (library() !== null) return null;
    const threads = state().threads;
    return threads === null ? convOfHash(hash()) : openRoomOf(hash(), threads);
  });

  const refresh = () => {
    void loader.refreshThreads();
    void loader.refreshAttention();
  };
  refresh();
  void loader.refreshBots();
  const timer = window.setInterval(refresh, REFRESH_MS);
  onCleanup(() => window.clearInterval(timer));

  const [answered, setAnswered] = createSignal<readonly AnsweredApproval[]>([]);
  const answer = async (request: AskingRequest, decision: ApprovalDecision): Promise<ApprovalResult> => {
    try {
      const result = await api.approve(request.id, decision, request.revision, request.digest);
      const attention = store.getState().attention;
      if (result === "applied" && attention !== null) {
        setAnswered((earlier) => [...earlier, { request, decision, at: Date.now() }]);
        const requests = attention.requests.filter((each) => each.id !== request.id);
        store.getState().setAttention({ ...attention, requests });
      }
      return result;
    } finally {
      refresh();
    }
  };

  const [opens, setOpens] = createSignal(0);
  createEffect(
    () => [openConv(), opens()] as const,
    ([conv]) => {
      if (conv === null) return undefined;
      let live = true;
      let close: (() => void) | undefined;
      void loader.openRoom(conv).then((written) => {
        if (!live || !written) return;
        close = openRoomStream(
          {
            store,
            token: pageToken,
            createSource: (url) => new EventSource(url),
            setTimer: (run, ms) => setTimeout(run, ms),
            clearTimer: (handle) => clearTimeout(handle),
            onIdle: refresh,
            onAttention: refresh,
          },
          conv,
        );
      });
      return () => {
        live = false;
        close?.();
      };
    },
  );

  const narrowQuery = window.matchMedia(NARROW_QUERY);
  const [narrow, setNarrow] = createSignal(narrowQuery.matches);
  const setHidden = (next: boolean) => {
    writeSidebarClosed(storage, next);
    store.getState().setSidebarHidden(next);
  };
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [botForm, setBotForm] = createSignal<BotFormTarget | null>(null);
  const [paletteOpen, setPaletteOpen] = createSignal(false);
  const [addingSpace, setAddingSpace] = createSignal(false);

  const notifier = createNotifier({
    locale: props.locale,
    permission: pagePermission,
    hidden: () => document.visibilityState === "hidden",
    openConv: () => openConv(),
    show: (notice) =>
      showNotice(
        notice,
        openFromNotice({
          closeSettings: () => setSettingsOpen(false),
          closeBotForm: () => setBotForm(null),
          openRoom: openRoomHash,
        }),
      ),
  });
  onCleanup(store.subscribe(notifier.update));

  // Syncs with the window: its width (one pane below 720 px) and the sidebar's shortcut.
  onSettled(() => {
    const onWidth = (event: MediaQueryListEvent) => setNarrow(event.matches);
    const onKey = (event: KeyboardEvent) => {
      if (narrowQuery.matches || settingsOpen() || library() !== null) return;
      const next = sidebarShortcut(event, MAC, storage);
      if (next === null) return;
      event.preventDefault();
      store.getState().setSidebarHidden(next);
    };
    const onPaletteKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      if (!(MAC ? event.metaKey : event.ctrlKey)) return;
      event.preventDefault();
      setPaletteOpen((open) => !open);
    };
    narrowQuery.addEventListener("change", onWidth);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keydown", onPaletteKey);
    return () => {
      narrowQuery.removeEventListener("change", onWidth);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keydown", onPaletteKey);
    };
  });

  const chat: Chat = {
    locale: props.locale,
    api,
    state,
    loader,
    seen,
    seenVersion,
    openConv,
    details: () => library() === null && detailsOf(hash()),
    pins: createPins(pageStorage()),
    refresh,
    questionDeps: { fetch: (url, init) => window.fetch(url, init), token: pageToken },
    answer,
    answered,
    reopen: () => setOpens((count) => count + 1),
    openSettings: () => setSettingsOpen(true),
    setSection: (section) => store.getState().setSection(section),
    refreshBots: async () => {
      await Promise.all([loader.refreshBots(), loader.refreshThreads()]);
    },
    botForm,
    openBotForm: (name) => setBotForm({ name }),
    closeBotForm: () => setBotForm(null),
  };

  const sidebarHidden = () => !narrow() && library() === null && state().sidebarHidden;
  const edgeLabel = () => ourText(props.locale, state().sidebarHidden ? "sidebar.show" : "sidebar.hide");
  const openSection = (section: Section) => {
    setSettingsOpen(false);
    if (library() !== null) clearHash();
    chat.setSection(section);
  };
  const leavePane = () => {
    setSettingsOpen(false);
    setBotForm(null);
  };
  const paletteActions: PaletteActions = {
    openSpace: (conv) => {
      leavePane();
      openRoomHash(conv);
    },
    openBot: (name) => {
      openSection("bots");
      setBotForm({ name });
    },
    openPage: (page) => {
      leavePane();
      openLibraryHash(page);
    },
    openMemory: (key) => {
      leavePane();
      openLibraryHash("memory", key);
    },
    openSettings: () => chat.openSettings(),
    newSpace: () => {
      openSection("chats");
      setAddingSpace(true);
    },
    newBot: () => {
      openSection("bots");
      setBotForm({ name: null });
    },
  };

  return (
    <div
      class="webui-window"
      data-sidebar-hidden={sidebarHidden() ? "true" : undefined}
      data-pane={
        settingsOpen()
          ? "settings"
          : library() !== null
            ? "library"
            : botForm() === null && openConv() === null
              ? "list"
              : "room"
      }
    >
      <Rail
        locale={props.locale}
        section={state().section}
        libraryPage={library()?.page ?? null}
        settingsOpen={settingsOpen()}
        onChats={() => openSection("chats")}
        onBots={() => openSection("bots")}
        onLibrary={(page) => {
          setSettingsOpen(false);
          setBotForm(null);
          openLibraryHash(page);
        }}
        onSettings={() => chat.openSettings()}
        onSearch={() => setPaletteOpen(true)}
      />
      <Show
        when={settingsOpen()}
        fallback={
          <>
            <Show when={library() === null}>
              <Sidebar chat={chat} />
              <button
                type="button"
                class="webui-edge-handle"
                aria-label={edgeLabel()}
                title={edgeLabel()}
                onClick={() => setHidden(!state().sidebarHidden)}
              >
                <span class="webui-edge-pill" aria-hidden="true" />
              </button>
            </Show>
            <div class="webui-main">
              <Show
                when={library()}
                fallback={
                  <Show
                    keyed
                    when={botForm()}
                    fallback={
                      <Show keyed when={openConv()} fallback={<RoomPlaceholder chat={chat} />}>
                        {(conv) => <Room chat={chat} conv={conv} />}
                      </Show>
                    }
                  >
                    {(target) => (
                      <Show when={state().bots !== null}>
                        <BotForm chat={chat} name={target.name} onClose={() => setBotForm(null)} />
                      </Show>
                    )}
                  </Show>
                }
              >
                {(route) => (
                  <Switch>
                    <Match when={route().page === "artifacts"}>
                      <ArtifactsPage
                        deps={chat.questionDeps}
                        fileUrl={(path) => api.fileUrl(path)}
                        threads={state().threads ?? []}
                        locale={props.locale}
                        id={route().key}
                      />
                    </Match>
                    <Match when={route().page === "bench"}>
                      <BenchPage
                        deps={chat.questionDeps}
                        locale={props.locale}
                        first={route().key}
                        second={route().other ?? null}
                      />
                    </Match>
                    <Match when={route().page === "routines"}>
                      <RoutinesPage api={api} locale={props.locale} routineId={route().key} />
                    </Match>
                    <Match when={route().page === "memory"}>
                      <MemoryPage api={api} locale={props.locale} filePath={route().key} />
                    </Match>
                    <Match when={route().page === "skills"}>
                      <SkillsPage api={api} locale={props.locale} slug={route().key} />
                    </Match>
                  </Switch>
                )}
              </Show>
            </div>
          </>
        }
      >
        <div class="webui-main webui-main-settings">
          <Settings
            locale={props.locale}
            choices={props.choices}
            onClose={() => setSettingsOpen(false)}
            onMeasure={(id) => {
              measureModel(pageStorage(), id);
              setSettingsOpen(false);
              setBotForm(null);
              openLibraryHash("bench");
            }}
          />
        </div>
      </Show>
      <Show when={paletteOpen()}>
        <CommandPalette
          locale={props.locale}
          deps={{ fetch: (url, init) => window.fetch(url, init), token: pageToken }}
          threads={state().threads ?? []}
          bots={state().bots?.bots ?? []}
          actions={paletteActions}
          onClose={() => setPaletteOpen(false)}
        />
      </Show>
      <Show when={addingSpace()}>
        <SpaceDialog chat={chat} onClose={() => setAddingSpace(false)} />
      </Show>
    </div>
  );
}

/** The right pane with no room open. */
function RoomPlaceholder(props: { chat: Chat }) {
  return (
    <main class="conversation-panel webui-placeholder">
      <p>{ourText(props.chat.locale, "room.choose")}</p>
    </main>
  );
}
