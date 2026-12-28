// A room's timeline (k-webui-1, 12c, 12d, 12h), the room's only scroller: the said lines, event rows, the
// streaming reply, then the cards that wait for the owner. It reads as a messenger does (k-webui-chat-1): the
// owner's bubble at the right, an agent's at the left with its face, name and time over a run of lines, the hour
// over the first line and after a pause, and an answered approval where it was answered. A finished agent line
// has a Copy button that writes the line's markdown source; the intro heads the room once the space's first line
// is read; a round Scroll to end button floats over its bottom while it is more than one screen from its end.
// A line's pictures and files (k-webui-4) show in its bubble or under its event row, and a file's card downloads
// it. At the bottom it follows new lines; at the top it reads older lines while the server has them, keeping the
// view where it was.
//
// Callers: `Room.tsx`.
import { createEffect, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type { Chat } from "./App";
import type { ChatLine } from "./api";
import type { Room } from "./chatStore";
import { AnsweredApprovalCard } from "./conversation/Cards";
import { ChatMessageRow } from "./conversation/ChatMessageRow";
import { type EventKind, EventRow } from "./EventRow";
import { hasFiles, lineShown } from "./files";
import { GenUiLine } from "./genui/GenUiLine";
import { InlineError } from "./InlineError";
import { downloadFile, LineFiles } from "./LineFiles";
import { RoomCards } from "./RoomCards";
import { RoomIntro } from "./RoomDetails";
import { rowKey, shownLines } from "./roomLedger";
import {
  answeredAfter,
  authorShown,
  BUTLER,
  eventText,
  lineMessage,
  memberProfile,
  partialMessage,
  speakerOf,
  timeMarked,
} from "./rows";
import { type Locale, ourText } from "./text";
import { type AgentProfile, ArrowDown, type AttachmentSummary, Button, Copy, IconButton, Tooltip, useText } from "./ui";

/** How near the bottom (px) still counts as at the bottom, and how near the top starts an older read. */
const BOTTOM_SLACK = 48;
const TOP_SLACK = 64;

/** How long a Copy button's tooltip says "Copied". */
const COPIED_MS = 2_000;

/** What a line's Copy writes: the text its row renders from (markdown source, file lines folded out). */
export const copyText = (line: ChatLine): string => lineShown(line).body;

const ignore = (): void => undefined;

/** Opens a link of a message in a new tab, away from the page. */
const openLink = (url: string): void => {
  window.open(url, "_blank", "noopener,noreferrer");
};

export function Timeline(props: {
  chat: Chat;
  conv: string;
  agent: AgentProfile;
  room: Room;
  /** A widget's prompt (k-webui-genui-1): sent through the room's composer path, never an approval. */
  onSendPrompt?: (text: string) => void;
  /** A widget's Expand (k-webui-artifact-1): opens the Artifact Dock on the widget of this line seq. */
  onExpandWidget?: (seq: number) => void;
}) {
  const { t, format } = useText();
  const timeOf = (at: number): string => format.date(new Date(at), { hour: "numeric", minute: "2-digit" });
  const owner = () => ({ kind: "you" as const, name: t("chat.message.you") });
  /** A time mark's words: the hour today, the day and the hour before. */
  const markOf = (at: number): string =>
    new Date(at).toDateString() === new Date().toDateString()
      ? ourText(props.chat.locale, "room.today", { time: timeOf(at) })
      : format.date(new Date(at), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  /** An agent row's author: the bot that speaks, or the butler. */
  const speakerAuthor = (speaker: string) => {
    const profile = memberProfile(speaker, props.chat.locale);
    const botAvatar = props.chat.state().bots?.bots.find((bot) => bot.name === speaker)?.avatar ?? null;
    return {
      kind: "agent" as const,
      name: profile.name,
      agent: profile,
      avatarSeed: profile.avatarSeed,
      avatarConfig: botAvatar,
      bot: speaker === BUTLER ? undefined : speaker,
    };
  };
  let scroller: HTMLDivElement | undefined;
  let list: HTMLDivElement | undefined;
  let atBottom = true;
  let olderFrom: { seq: number; height: number } | null = null;
  /** True while the end is more than one screen below the view: the Scroll to end button shows. */
  const [far, setFar] = createSignal(false);
  const measure = () => {
    if (scroller === undefined) return;
    const below = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    atBottom = below < BOTTOM_SLACK;
    setFar(below > scroller.clientHeight);
  };

  // Syncs with the layout: a resize of the view or of its content moves the end with no scroll event. A view that
  // was at the bottom stays there (a picture that loads, a narrower window); then the button is measured again.
  onSettled(() => {
    if (scroller === undefined) return;
    const observer = new ResizeObserver(() => {
      if (scroller !== undefined && atBottom) scroller.scrollTop = scroller.scrollHeight;
      measure();
    });
    observer.observe(scroller);
    if (list !== undefined) observer.observe(list);
    return () => observer.disconnect();
  });

  const onScroll = () => {
    if (scroller === undefined) return;
    measure();
    const first = props.room.lines[0];
    if (scroller.scrollTop < TOP_SLACK && props.room.older && first !== undefined && olderFrom === null) {
      olderFrom = { seq: first.seq, height: scroller.scrollHeight };
      void props.chat.loader.loadOlder(props.conv).finally(() => {
        // An answer that added nothing leaves the next scroll free to ask again.
        if (olderFrom?.seq === props.room.lines[0]?.seq) olderFrom = null;
      });
    }
  };

  // After the DOM shows new lines: keep the old view in place under prepended lines, else follow
  // the bottom when the owner was there.
  createEffect(
    () => [props.room.lines, props.room.pending, props.room.partial, props.chat.state().attention] as const,
    ([lines]) => {
      if (scroller === undefined) return;
      if (olderFrom !== null && lines[0] !== undefined && lines[0].seq < olderFrom.seq) {
        scroller.scrollTop += scroller.scrollHeight - olderFrom.height;
        olderFrom = null;
      } else if (atBottom) {
        scroller.scrollTop = scroller.scrollHeight;
      }
      measure();
    },
  );
  const toEnd = () => scroller?.scrollTo({ top: scroller.scrollHeight });

  /** Whether an agent's line shows its author (undefined for any other line). */
  const shownAuthor = (line: ChatLine, before: ChatLine | undefined): boolean | undefined =>
    line.kind === "agent_said"
      ? timeMarked(line.at, before) || authorShown(speakerOf(line.speaker), before)
      : undefined;
  /** Openbot's `data-grouped="sender"` on a row that goes on its speaker's run (`ConversationTimeline.tsx:1564`). */
  const grouped = (shows: boolean | undefined): "sender" | undefined => (shows === false ? "sender" : undefined);
  const partialShows = () => authorShown(props.room.partialSpeaker, props.room.lines.at(-1));

  /** A file's card, its preview and its open all download it: the route answers it as an attachment. */
  const openFile = (attachment: AttachmentSummary): void => downloadFile(props.chat.api.fileUrl(attachment.id));

  // A line's files go in as the row's children, the place openbot's own standalone cards take in the
  // bubble, not as `message.attachments`: openbot folds an attachment whose name the text writes into
  // an inline chip, and an agent's `files` are the paths its text writes.
  const said = (line: ChatLine, before: ChatLine | undefined) => {
    const shown = lineShown(line);
    const shows = shownAuthor(line, before);
    return (
      <ChatMessageRow
        message={{ ...lineMessage(line, timeOf(line.at)), body: shown.body }}
        author={line.kind === "owner_said" ? owner() : speakerAuthor(speakerOf(line.speaker))}
        showAuthor={shows}
        showTime={shows}
        actions={line.kind === "agent_said" ? <CopyLine locale={props.chat.locale} text={copyText(line)} /> : undefined}
        actionTime={false}
        agents={[props.agent]}
        onSelectAgent={ignore}
        onOpenLink={openLink}
        onPreview={openFile}
        onAttachmentAction={openFile}
      >
        <Show when={hasFiles(shown)}>
          <LineFiles locale={props.chat.locale} shown={shown} onFile={openFile} />
        </Show>
      </ChatMessageRow>
    );
  };

  return (
    <div class="webui-timeline">
      <div class="conversation-scroll" ref={scroller} onScroll={onScroll}>
        <div class="virtual-chat-list virtual-chat-list-static" ref={list}>
          <Show when={props.room.loaded && !props.room.older}>
            <RoomIntro chat={props.chat} conv={props.conv} agent={props.agent} />
          </Show>
          <Show when={props.room.error}>
            {(reason) => (
              <InlineError
                text={ourText(props.chat.locale, "read.failed", { reason: reason() })}
                onRetry={props.chat.reopen}
              />
            )}
          </Show>
          <Show when={props.room.older}>
            <p class="chat-action-marker webui-room-note">{ourText(props.chat.locale, "room.olderLoading")}</p>
          </Show>
          <Show when={!props.room.loaded && props.room.error === null}>
            <p class="chat-action-marker webui-room-note">{ourText(props.chat.locale, "room.loading")}</p>
          </Show>
          <Show when={props.room.loaded && shownLines(props.room).length === 0 && props.room.partial === null}>
            <p class="chat-action-marker webui-room-note">{ourText(props.chat.locale, "room.empty")}</p>
          </Show>
          {/* A send waiting for its line shows after the lines; its key stays when the line claims it (k-webuiledger-1). */}
          <For each={shownLines(props.room)} keyed={rowKey}>
            {(line, index) => (
              <div
                class="virtual-chat-row"
                data-grouped={grouped(shownAuthor(line(), shownLines(props.room)[index() - 1]))}
              >
                <Show when={timeMarked(line().at, shownLines(props.room)[index() - 1])}>
                  <time class="chat-time-mark" datetime={new Date(line().at).toISOString()}>
                    {markOf(line().at)}
                  </time>
                </Show>
                <Show when={line().missing > 0}>
                  <div class="chat-action-marker" role="status">
                    {ourText(props.chat.locale, "line.missing", { n: line().missing })}
                  </div>
                </Show>
                {/* A widget line with its widget is a card in the column (k-webui-genui-1); without one, an event row. */}
                <Show
                  when={line().kind === "widget" ? line().widget : undefined}
                  fallback={
                    <Show when={eventOf(line())} fallback={said(line(), shownLines(props.room)[index() - 1])}>
                      {(kind) => (
                        <EventRow
                          locale={props.chat.locale}
                          kind={kind()}
                          text={eventText(props.chat.locale, line())}
                          at={line().at}
                          time={timeOf(line().at)}
                          files={lineShown(line())}
                          onOpenLink={openLink}
                          onFile={openFile}
                        />
                      )}
                    </Show>
                  }
                >
                  {(widget) => (
                    <GenUiLine
                      widget={widget()}
                      locale={props.chat.locale}
                      onSendPrompt={props.onSendPrompt}
                      onExpand={
                        props.onExpandWidget === undefined ? undefined : () => props.onExpandWidget?.(line().seq)
                      }
                    />
                  )}
                </Show>
                <For
                  each={answeredAfter(props.chat.answered(), props.conv, line(), shownLines(props.room)[index() + 1])}
                  keyed={(each) => each.request.id}
                >
                  {(each) => (
                    <div class="webui-room-card">
                      <AnsweredApprovalCard
                        command={each().request.summary}
                        decision={each().decision}
                        outcome={ourText(
                          props.chat.locale,
                          each().decision === "allow" ? "approval.allowed" : "approval.denied",
                          { time: timeOf(each().at) },
                        )}
                      />
                    </div>
                  )}
                </For>
              </div>
            )}
          </For>
          <Show when={props.room.partial}>
            {(text) => (
              <div class="virtual-chat-row" data-grouped={grouped(partialShows())}>
                <ChatMessageRow
                  message={partialMessage(text())}
                  author={speakerAuthor(props.room.partialSpeaker)}
                  showAuthor={partialShows()}
                  agents={[props.agent]}
                  onSelectAgent={ignore}
                  onOpenLink={openLink}
                  onPreview={ignore}
                  onAttachmentAction={ignore}
                />
              </div>
            )}
          </Show>
          <RoomCards chat={props.chat} conv={props.conv} />
        </div>
      </div>
      <Show when={far()}>
        <IconButton
          class="webui-scroll-end"
          variant="outline"
          size="icon"
          label={ourText(props.chat.locale, "room.scrollEnd")}
          onClick={toEnd}
        >
          <ArrowDown aria-hidden="true" />
        </IconButton>
      </Show>
    </div>
  );
}

/**
 * An agent line's Copy: writes `text`, then its tooltip opens and says "Copied" for 2 s, driven by the write's
 * success rather than the pointer (openbot's `LabelTooltip` closes on a click and opens only on hover or focus);
 * a refusal shows nothing new. Otherwise the tooltip says "Copy" on hover or keyboard focus, as `IconButton`'s does.
 */
function CopyLine(props: { locale: Locale; text: string }) {
  const [copied, setCopied] = createSignal(false);
  const [hovered, setHovered] = createSignal(false);
  let trigger: HTMLElement | undefined;
  let timer: number | undefined;
  let live = true;
  onCleanup(() => {
    live = false;
    window.clearTimeout(timer);
  });
  const copy = () => {
    navigator.clipboard?.writeText(props.text).then(
      () => {
        if (!live) return;
        window.clearTimeout(timer);
        setCopied(true);
        timer = window.setTimeout(() => setCopied(false), COPIED_MS);
      },
      () => undefined,
    );
  };
  const label = () => ourText(props.locale, copied() ? "line.copied" : "line.copy");
  return (
    <Tooltip.Root
      open={copied() || hovered()}
      onOpenChange={(next) =>
        setHovered(next && trigger !== undefined && (trigger.matches(":hover") || trigger.matches(":focus-visible")))
      }
      placement="top"
      gutter={8}
      openDelay={250}
      closeDelay={75}
    >
      <Tooltip.Trigger
        as={Button}
        ref={(element: HTMLElement) => {
          trigger = element;
        }}
        class="ui-icon-button webui-copy"
        variant="ghost"
        size="icon"
        aria-label={label()}
        onClick={copy}
      >
        <Copy aria-hidden="true" />
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content class="ui-tooltip" data-placement="top">
          {label()}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/** An event line's kind, or undefined for a said line. */
const eventOf = (line: ChatLine): EventKind | undefined =>
  line.kind === "owner_said" || line.kind === "agent_said" ? undefined : line.kind;
