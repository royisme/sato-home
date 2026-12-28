// The section sidebar (k-webui-5, UI-MAP sections 1 and 3): switches between Chats ("Spaces") and
// Bots.
// - Chats: a search field filtering space names and `last.text` with helper line and dashed no-hit panel, beside it
//   the Add a space button opening `SpaceDialog`, `WaitingGroup`, pinned spaces then unpinned newest-first, and
//   right-click context menu with Pin / Unpin (`src/pins.ts`). (k-webui-shell-1) A row is the avatar, the name and
//   its age, and under them the newest line or, while the space waits for the owner, "[Needs you]" and the request.
// - Bots: search by bot name beside the `+` New bot button opening empty `BotForm`, with
//   dashed no-hit panel, pinned bots (`SidebarPinnedGroup`), then collapsible bot rows (all start
//   expanded, saved in `localStorage`) listing each space whose `members` hold the bot (or "In no
//   space yet."). (evo-a1) A bot's row or tile enters its one space with the bot preselected, else
//   opens its rows and focuses the first; a bot in no space joins one through `SpaceDialog`.
//
// Callers: `App.tsx`.
import { createMemo, createSignal, For, flush, onCleanup, Show } from "solid-js";
import type { Chat } from "./App";
import { type Bot as BotRead, Stale, type ThreadSummary } from "./api";
import { forRoom } from "./attention";
import { BotAvatar } from "./avatar/BotAvatar";
import { BotRow } from "./BotRow";
import { markdownPlainText } from "./conversation/MarkdownMessageText";
import { InlineError } from "./InlineError";
import {
  BOT_ID,
  botPin,
  isSpacePinned,
  pageStorage,
  readCollapsedBots,
  spacePin,
  unpinnedBots,
  writeCollapsedBots,
} from "./pins";
import { openRoomHash } from "./route";
import {
  botSpaces,
  filterBots,
  filterSpaces,
  formatRelativeAge,
  listView,
  memberProfile,
  orderSpaces,
  rowState,
  sectionBodies,
  threadAgent,
} from "./rows";
import { SpaceDialog } from "./SpaceDialog";
import { SidebarDialogs, SidebarPinnedGroup } from "./sidebar/SidebarParts";
import { createSidebarScope, type SidebarProps, SidebarScopeContext } from "./sidebar/scope";
import { ourText } from "./text";
import { ContextMenu, Pin, PinOff, Plus, Search, type SidebarAgentState, useText } from "./ui";
import { WaitingGroup } from "./WaitingGroup";

const ignore = (): void => undefined;
const ignoreAsync = async (): Promise<void> => undefined;
const NO_BOTS: readonly BotRead[] = [];
const AGE_TICK_MS = 30_000;

export function Sidebar(props: { chat: Chat }) {
  const { t, format } = useText();
  const locale = props.chat.locale;
  const storage = pageStorage();
  const pins = props.chat.pins;
  const [adding, setAdding] = createSignal(false);
  /** The bot the join dialog is for (row S19), or null. */
  const [joining, setJoining] = createSignal<string | null>(null);
  /** A pinned bot whose row a click on its tile asked for, since a pinned bot has none otherwise. */
  const [revealed, setRevealed] = createSignal<string | null>(null);
  let sidebar: HTMLElement | undefined;
  const [spaceQuery, setSpaceQuery] = createSignal("");
  const [botQuery, setBotQuery] = createSignal("");
  const [collapsedBots, setCollapsedBots] = createSignal<string[]>(readCollapsedBots(storage));
  const [now, setNow] = createSignal(Date.now());
  const ageTimer = window.setInterval(() => setNow(Date.now()), AGE_TICK_MS);
  onCleanup(() => window.clearInterval(ageTimer));

  const botOfId = (id: string): string | null => (id.startsWith(BOT_ID) ? id.slice(BOT_ID.length) : null);
  const formatMonthDay = (date: Date) => format.date(date, { month: "short", day: "numeric" });
  const ageOf = (thread: ThreadSummary): string =>
    thread.last === null ? "" : formatRelativeAge(thread.last.at, now(), locale, formatMonthDay);

  const botList = createMemo(() => props.chat.state().bots?.bots ?? NO_BOTS);
  const botAgents = createMemo(() =>
    botList().map((bot) => ({
      ...memberProfile(bot.name, locale),
      preview:
        bot.spaces.length === 0
          ? ourText(locale, "bot.nospace")
          : bot.spaces.join(ourText(locale, "bot.spaceSeparator")),
    })),
  );

  const enterSpace = (conv: string, bot: string) => {
    props.chat.closeBotForm();
    openRoomHash(conv, { to: bot });
  };
  /** A bot's row or tile (D1): into its one space, else its rows, opened, with the first one focused. */
  const enterBot = (name: string) => {
    const threads = props.chat.state().threads;
    if (threads === null) return;
    const [first, ...rest] = botSpaces(name, threads);
    if (first !== undefined && rest.length === 0) {
      enterSpace(first.conv, name);
      return;
    }
    setRevealed(name);
    if (collapsedBots().includes(name)) toggleBotExpanded(name);
    // The row and its spaces are in the document only once the signals are applied.
    flush();
    sidebar?.querySelector<HTMLElement>(`[data-bot="${CSS.escape(name)}"] .webui-bot-children button`)?.focus();
  };

  const selectAgent = (id: string) => {
    const bot = botOfId(id);
    if (bot !== null) {
      enterBot(bot);
      return;
    }
    props.chat.closeBotForm();
    openRoomHash(id);
  };

  const editAgent = (id: string) => {
    const bot = botOfId(id);
    if (bot !== null) props.chat.openBotForm(bot);
  };

  const deleteAgent = async (id: string): Promise<void> => {
    const name = botOfId(id);
    if (name === null) return;
    try {
      const bot = props.chat.state().bots?.bots.find((each) => each.name === name);
      if (bot === undefined) throw new Stale("");
      await props.chat.api.deleteBot(name, bot.version);
      pins.unpin(botPin(name));
      if (props.chat.botForm()?.name === name) props.chat.closeBotForm();
    } catch (error) {
      throw error instanceof Stale ? new Error(ourText(locale, "bot.stale")) : error;
    } finally {
      await props.chat.refreshBots();
    }
  };

  const activeBotId = () => {
    const form = props.chat.botForm();
    if (form === null || form.name === null) return "";
    return `${BOT_ID}${form.name}`;
  };

  const botScopeProps: SidebarProps = {
    serverName: "homeAgent",
    onOpenServerSettings: () => props.chat.openSettings(),
    get agents() {
      return botAgents();
    },
    get activeAgentId() {
      return activeBotId();
    },
    people: [],
    directThreads: [],
    activeDirectMemberId: null,
    agentStates: {},
    agentMoods: {},
    layout: { revision: 0, sections: [], order: [], agentAssignments: {}, agentOrder: [] },
    collapsedSectionIds: [],
    onMutateLayout: ignoreAsync,
    onToggleSection: ignore,
    get pinnedItems() {
      return pins.items().filter((item) => item.kind === "agent");
    },
    peopleOrder: [],
    onPin: pins.pin,
    onUnpin: pins.unpin,
    onReorderPinned: pins.reorder,
    onReorderPeople: ignore,
    onSelectAgent: selectAgent,
    onSelectPerson: ignore,
    avatarOf: (id) => botList().find((bot) => bot.name === botOfId(id))?.avatar,
    createSupported: true,
    onCreateAgent: () => props.chat.openBotForm(null),
    onCreateChannel: () => setAdding(true),
    onEditAgent: editAgent,
    onDeleteAgent: deleteAgent,
    compact: false,
    onExpand: ignore,
    marketplaceSupported: false,
    onOpenSearch: ignore,
    onOpenMarketplace: ignore,
    layoutMutable: false,
    deleteSupported: true,
    deleteDescription: ourText(locale, "bot.delete.description"),
  };
  const botScope = createSidebarScope(botScopeProps);

  const toggleBotExpanded = (name: string) => {
    const current = collapsedBots();
    const next = current.includes(name) ? current.filter((item) => item !== name) : [...current, name];
    setCollapsedBots(next);
    writeCollapsedBots(storage, next);
  };

  const allThreads = () => props.chat.state().threads;
  const filteredSpaces = createMemo(() => filterSpaces(allThreads() ?? [], spaceQuery()));
  const orderedSpaces = createMemo(() => orderSpaces(filteredSpaces(), pins.items()));
  const spaceStates = createMemo(() => {
    props.chat.seenVersion();
    const states: Record<string, SidebarAgentState> = {};
    for (const thread of allThreads() ?? []) {
      const state = rowState(thread, props.chat.seen.seenSeq(thread.conv), props.chat.openConv());
      if (state !== undefined) states[thread.conv] = state;
    }
    return states;
  });

  const filteredBotAgents = createMemo(() => {
    const query = botQuery().trim();
    if (query === "") {
      const rows = unpinnedBots(botAgents(), pins.items());
      const shown = botAgents().find((agent) => agent.id === `${BOT_ID}${revealed()}`);
      return shown === undefined || rows.includes(shown) ? rows : [shown, ...rows];
    }
    const allowed = new Set(filterBots(botList(), query).map((bot) => `${BOT_ID}${bot.name}`));
    return botAgents().filter((agent) => allowed.has(agent.id));
  });
  const botView = () => listView(props.chat.state().bots?.bots, botQuery(), filteredBotAgents().length);
  const spaceView = () => listView(allThreads(), spaceQuery(), orderedSpaces().all.length);
  // The Chats body stays mounted while Bots shows, so an approval in flight keeps its row (k-webui-5b).
  const bodies = () => sectionBodies(props.chat.state().section);

  return (
    <aside
      ref={sidebar}
      class="sidebar webui-sidebar"
      aria-label={ourText(locale, props.chat.state().section === "chats" ? "section.spaces" : "section.bots")}
    >
      <Show when={bodies().bots === "shown"}>
        <SidebarScopeContext value={botScope}>
          <SearchBox
            value={botQuery()}
            placeholder={ourText(locale, "bots.search")}
            helper={ourText(locale, "bots.helper")}
            onInput={setBotQuery}
            add={ourText(locale, "bot.add")}
            onAdd={() => props.chat.openBotForm(null)}
          />
          <nav aria-label={t("sidebar.nav.label")} class="webui-sidebar-scroll webui-bots">
            <Show when={props.chat.state().botsError}>
              {(reason) => (
                <InlineError
                  text={ourText(locale, "read.failed", { reason: reason() })}
                  onRetry={() => void props.chat.refreshBots()}
                />
              )}
            </Show>
            <Show when={botQuery().trim() === ""}>
              <SidebarPinnedGroup />
            </Show>
            <Show when={botView() === "empty"}>
              <p class="empty-search">{ourText(locale, "bot.none")}</p>
            </Show>
            <Show when={botView() === "noHit"}>
              <DashedPanel
                title={ourText(locale, "bots.noneTitle")}
                body={ourText(locale, "bots.noneBody", { query: botQuery().trim() })}
              />
            </Show>
            <Show when={botView() === "rows"}>
              <div class="webui-bot-list">
                <For each={filteredBotAgents()} keyed={(agent) => agent.id}>
                  {(agent) => {
                    const botName = () => agent().id.slice(BOT_ID.length);
                    const spaces = createMemo(() => botSpaces(botName(), allThreads() ?? []));
                    return (
                      <BotRow
                        locale={locale}
                        agent={agent()}
                        name={botName()}
                        avatar={props.chat.state().bots?.bots.find((each) => each.name === botName())?.avatar}
                        active={activeBotId() === agent().id}
                        pinned={pins.items().some((item) => item.kind === "agent" && item.id === agent().id)}
                        expanded={!collapsedBots().includes(botName())}
                        spaces={spaces()}
                        openConv={props.chat.openConv()}
                        ageOf={ageOf}
                        onEnter={() => enterBot(botName())}
                        onEdit={() => props.chat.openBotForm(botName())}
                        onToggle={() => toggleBotExpanded(botName())}
                        onSpace={(conv) => enterSpace(conv, botName())}
                        onJoin={() => setJoining(botName())}
                      />
                    );
                  }}
                </For>
              </div>
            </Show>
          </nav>
          <SidebarDialogs />
        </SidebarScopeContext>
      </Show>
      <div class="webui-section-body" hidden={bodies().chats === "hidden"}>
        <SearchBox
          value={spaceQuery()}
          placeholder={ourText(locale, "search.placeholder")}
          helper={ourText(locale, "search.helper")}
          onInput={setSpaceQuery}
          add={ourText(locale, "space.add")}
          onAdd={() => setAdding(true)}
        />
        <nav aria-label={t("sidebar.nav.label")} class="webui-sidebar-scroll webui-spaces">
          <WaitingGroup chat={props.chat} />
          <ListState chat={props.chat} />
          <Show when={spaceView() === "empty"}>
            <DashedPanel title={ourText(locale, "list.empty")} body={ourText(locale, "list.emptyBody")} />
          </Show>
          <Show when={spaceView() === "noHit"}>
            <DashedPanel
              title={ourText(locale, "search.noneTitle")}
              body={ourText(locale, "search.noneBody", { query: spaceQuery().trim() })}
            />
          </Show>
          <Show when={spaceView() === "rows"}>
            <div class="webui-space-list">
              <For each={orderedSpaces().all} keyed={(thread) => thread.conv}>
                {(thread) => {
                  const agent = createMemo(() => threadAgent(thread()));
                  const pinned = () => isSpacePinned(thread().conv, pins.items());
                  const active = () => props.chat.openConv() === thread().conv && props.chat.botForm() === null;
                  const unread = () => spaceStates()[thread().conv]?.kind === "unread";
                  /** The oldest request that waits for the owner in this space. */
                  const waits = () => {
                    const attention = props.chat.state().attention;
                    return attention === null ? undefined : forRoom(attention, thread().conv)[0];
                  };
                  const pinItem = () => spacePin(thread().conv);
                  return (
                    <ContextMenu.Root modal={false}>
                      <ContextMenu.Trigger
                        as="button"
                        type="button"
                        class={["webui-space-row", { "is-active": active() }]}
                        aria-pressed={active() ? "true" : "false"}
                        onClick={() => {
                          props.chat.closeBotForm();
                          openRoomHash(thread().conv);
                        }}
                      >
                        <span class="webui-row-avatar">
                          <BotAvatar
                            seed={agent().avatarSeed}
                            name={thread().name}
                            size={40}
                            mood="idle"
                            track="none"
                          />
                        </span>
                        <span class="webui-row-text">
                          <span class="webui-row-line">
                            <span class="webui-row-name" dir="auto">
                              {thread().name}
                            </span>
                            <Show when={thread().last !== null}>
                              <span class="webui-row-age">{ageOf(thread())}</span>
                            </Show>
                          </span>
                          <span class="webui-row-line">
                            <span class="webui-row-last" dir="auto">
                              <Show when={waits()} fallback={agent().preview}>
                                {(request) => (
                                  <>
                                    <span class="webui-row-needs">{ourText(locale, "row.needsYou")}</span>{" "}
                                    {markdownPlainText(request().summary)}
                                  </>
                                )}
                              </Show>
                            </span>
                            <Show when={unread()}>
                              <span class="webui-row-unread" aria-hidden="true" />
                            </Show>
                          </span>
                        </span>
                      </ContextMenu.Trigger>
                      <ContextMenu.Portal>
                        <ContextMenu.Content class="agent-context-menu" aria-label={thread().name}>
                          <ContextMenu.Item onSelect={() => (pinned() ? pins.unpin(pinItem()) : pins.pin(pinItem()))}>
                            <Show when={pinned()} fallback={<Pin aria-hidden="true" />}>
                              <PinOff aria-hidden="true" />
                            </Show>
                            <span>{ourText(locale, pinned() ? "space.unpin" : "space.pin")}</span>
                          </ContextMenu.Item>
                        </ContextMenu.Content>
                      </ContextMenu.Portal>
                    </ContextMenu.Root>
                  );
                }}
              </For>
            </div>
          </Show>
        </nav>
      </div>
      <Show when={adding()}>
        <SpaceDialog chat={props.chat} onClose={() => setAdding(false)} />
      </Show>
      <Show when={joining()} keyed>
        {(bot) => <SpaceDialog chat={props.chat} bot={bot} onClose={() => setJoining(null)} />}
      </Show>
    </aside>
  );
}

/** A section's head: its search field and, beside it, the button that adds a space or a bot. */
function SearchBox(props: {
  value: string;
  placeholder: string;
  helper: string;
  onInput: (value: string) => void;
  add: string;
  onAdd: () => void;
}) {
  return (
    <div class="webui-search-block">
      <div class="webui-search-row">
        <div class="webui-search-box">
          <Search class="webui-search-icon" aria-hidden="true" />
          <input
            type="search"
            class="webui-search-input"
            value={props.value}
            placeholder={props.placeholder}
            aria-label={props.placeholder}
            onInput={(event) => props.onInput(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && props.value !== "") {
                event.preventDefault();
                props.onInput("");
              }
            }}
          />
        </div>
        <button
          type="button"
          class="webui-header-action"
          aria-label={props.add}
          title={props.add}
          onClick={() => props.onAdd()}
        >
          <Plus aria-hidden="true" />
        </button>
      </div>
      <Show when={props.value !== ""}>
        <p class="webui-search-helper">{props.helper}</p>
      </Show>
    </div>
  );
}

function DashedPanel(props: { title: string; body: string }) {
  return (
    <div class="webui-dashed-panel">
      <p class="webui-dashed-title">{props.title}</p>
      <p class="webui-dashed-body">{props.body}</p>
    </div>
  );
}

/** The list's loading and failed states; a failed read keeps the last good list. */
function ListState(props: { chat: Chat }) {
  const threads = () => props.chat.state().threads;
  const error = () => props.chat.state().threadsError ?? props.chat.state().attentionError;
  return (
    <>
      <Show when={error()}>
        {(reason) => (
          <InlineError
            text={ourText(props.chat.locale, "read.failed", { reason: reason() })}
            onRetry={props.chat.refresh}
          />
        )}
      </Show>
      <Show when={threads() === null && error() === null}>
        <p class="webui-list-note">{ourText(props.chat.locale, "list.loading")}</p>
      </Show>
    </>
  );
}
