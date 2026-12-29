// One open room (k-webui-1, 12c, 12e, 12h, 12i; k-webui-6 after OpenBot Cloud's conversation, UI-MAP
// section 2): a column of the header (the room's avatar and name, below 720 px with a back control
// that clears the hash; at the right the panel button that opens the details drawer), the timeline (the only
// scroller), `AgentActivityIndicator` (the ring with its words: a turn runs, an approval or a question waits, or
// the last reply failed), the notification offer and
// the composer; beside it, while the hash says so, the Artifact Dock (k-webui-artifact-1: Artifacts, Files, Tasks
// and the old details drawer as its Space tab), which lies over the room's right side while the room is under
// 760 px wide (k-webui-6b). A widget's Expand opens the dock on that widget. The newest line shown is marked seen.
//
// Callers: `App.tsx`, keyed by the open conv.

import { createEffect, createMemo, createSignal, onSettled, Show } from "solid-js";
import type { Chat } from "./App";
import { forRoom } from "./attention";
import { BotAvatar } from "./avatar/BotAvatar";
import { Composer } from "./Composer";
import type { Room as RoomState } from "./chatStore";
import { AgentActivityIndicator } from "./conversation/ComposerParts";
import { ArtifactDock, type DockTab } from "./dock/ArtifactDock";
import { offerShown, pagePermission, saveNotNow } from "./notify";
import { pageStorage } from "./pins";
import { setDetailsHash } from "./route";
import { BUTLER, threadAgent } from "./rows";
import { newestShownSeq } from "./seen";
import { Timeline } from "./Timeline";
import { ourText } from "./text";
import { Button, ChevronLeft, IconButton, PanelRight, type RingState, useText } from "./ui";

/** Under this width (px) the room cannot hold the 400 px drawer beside a 360 px column: the drawer lies over it (k-webui-6b). */
const NARROW_ROOM = 760;

const EMPTY_ROOM: RoomState = {
  lines: [],
  older: false,
  loaded: false,
  error: null,
  sentSeq: null,
  running: false,
  streamOpen: false,
  partial: null,
  partialSpeaker: BUTLER,
  failed: false,
  idles: 0,
  to: [],
  entry: 0,
  liveAt: {},
  pending: [],
};

export function Room(props: { chat: Chat; conv: string }) {
  const { t } = useText();
  const locale = props.chat.locale;
  const thread = createMemo(() => props.chat.state().threads?.find((item) => item.conv === props.conv));
  const agent = createMemo(() =>
    threadAgent(thread() ?? { conv: props.conv, name: props.conv, lastSeq: 0, last: null }),
  );
  const room = () => props.chat.state().rooms[props.conv] ?? EMPTY_ROOM;
  /** What of this room waits for the owner: an approval before a question, as the waiting group orders them. */
  const waits = (): "approval" | "question" | null => {
    const attention = props.chat.state().attention;
    const requests = attention === null ? [] : forRoom(attention, props.conv);
    if (requests.length === 0) return null;
    return requests.some((request) => request.kind !== "question") ? "approval" : "question";
  };
  const roomMood = () => {
    if (room().failed) return "failed" as const;
    if (waits() !== null) return "waiting" as const;
    if (room().running) return "working" as const;
    return "idle" as const;
  };
  /** The activity line's ring: the same state as the avatar's mood, and no line while idle. */
  const activity = (): RingState | null => {
    const mood = roomMood();
    return mood === "idle" ? null : mood;
  };
  const activityWords = (state: RingState): string => {
    if (state === "failed") return ourText(locale, "room.failed");
    if (state === "waiting")
      return waits() === "question" ? ourText(locale, "question.waiting") : t("chat.activity.waitingForApproval");
    return ourText(locale, "activity.responding");
  };
  const details = () => props.chat.details();
  /** The dock's tab and its selected artifact: the panel button opens the Space tab, a widget's Expand its own artifact. */
  const [dockTab, setDockTab] = createSignal<DockTab>("space");
  const [artifactSeq, setArtifactSeq] = createSignal<number | null>(null);
  const expandWidget = (seq: number) => {
    setArtifactSeq(seq);
    setDockTab("artifacts");
    if (!details()) setDetailsHash(props.conv, true);
  };
  /** A widget's prompt (k-webui-genui-1) goes the composer's send path; no approval is ever answered here. */
  const sendPrompt = (text: string) => {
    if (text.trim() !== "") void props.chat.loader.send(props.conv, text.trim());
  };
  /** The notification offer: hidden by either button, whatever the browser answers. */
  const [offered, setOffered] = createSignal(offerShown(pagePermission(), pageStorage()));
  const notNow = () => {
    saveNotNow(pageStorage());
    setOffered(false);
  };
  const enable = () => {
    setOffered(false);
    // The browser shows its own answer; the banner is gone whatever it is (k-webui-6, acceptance 6).
    Notification.requestPermission().catch(() => undefined);
  };

  /** True while the room's own width (it depends on the sidebar too, not only the window) is under `NARROW_ROOM`. */
  const [narrow, setNarrow] = createSignal(false);
  let root: HTMLElement | undefined;
  // Syncs with the layout: the room's width, which a resize of the window or the sidebar changes.
  onSettled(() => {
    if (root === undefined) return;
    const observer = new ResizeObserver(() => {
      if (root !== undefined) setNarrow(root.clientWidth < NARROW_ROOM);
    });
    observer.observe(root);
    return () => observer.disconnect();
  });

  createEffect(
    () => newestShownSeq(room().lines),
    (seq) => props.chat.seen.markSeen(props.conv, seq),
  );

  return (
    <main
      class="webui-room"
      ref={root}
      data-details={details() ? "open" : undefined}
      data-narrow={narrow() ? "true" : undefined}
    >
      <div class="conversation-panel webui-room-column">
        <header class="conversation-header webui-room-header">
          <div class="conversation-heading-group">
            <IconButton class="page-header-back" variant="ghost" label={t("common.back")} onClick={() => clearRoom()}>
              <ChevronLeft size={20} />
            </IconButton>
            <span class="conversation-title webui-room-title">
              <BotAvatar
                seed={agent().avatarSeed}
                name={agent().name}
                size={32}
                mood={roomMood()}
                track="hover"
                moving
              />
              <h1 class="conversation-agent-heading" dir="auto">
                <span class="conversation-agent-name">{agent().name}</span>
              </h1>
            </span>
          </div>
          <div class="conversation-header-actions">
            <IconButton
              class="webui-room-gear"
              variant="ghost"
              size="icon"
              label={ourText(locale, "room.details")}
              aria-expanded={details() ? "true" : "false"}
              data-current={details() ? "true" : undefined}
              onClick={() => setDetailsHash(props.conv, !details())}
            >
              <PanelRight size={20} aria-hidden="true" />
            </IconButton>
          </div>
        </header>
        <Timeline
          chat={props.chat}
          conv={props.conv}
          agent={agent()}
          room={room()}
          onSendPrompt={sendPrompt}
          onExpandWidget={expandWidget}
        />
        <Show when={activity()}>
          {(state) => (
            <div class="virtual-chat-row-activity webui-activity">
              <AgentActivityIndicator agent={agent()} state={state()} label={activityWords(state())} />
            </div>
          )}
        </Show>
        <Show when={offered()}>
          <div class="webui-notify">
            <p class="webui-notify-text">{ourText(locale, "notify.offer")}</p>
            <Button variant="ghost" size="sm" onClick={notNow}>
              {ourText(locale, "notify.notNow")}
            </Button>
            <Button variant="outline" size="sm" onClick={enable}>
              {ourText(locale, "notify.enable")}
            </Button>
          </div>
        </Show>
        <Composer chat={props.chat} conv={props.conv} running={room().running} />
      </div>
      <Show when={details()}>
        <ArtifactDock
          chat={props.chat}
          conv={props.conv}
          agent={agent()}
          lines={room().lines}
          activeTab={dockTab()}
          selectedArtifactSeq={artifactSeq()}
          onTabChange={setDockTab}
          onClearArtifact={() => setArtifactSeq(null)}
          onClose={() => setDetailsHash(props.conv, false)}
          onSendPrompt={sendPrompt}
        />
      </Show>
    </main>
  );
}

/** Back to the list: the hash names no room. */
function clearRoom(): void {
  window.location.hash = "";
}
