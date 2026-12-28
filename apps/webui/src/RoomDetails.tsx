// A room's details drawer and its intro (k-webui-6), after OpenBot Cloud's conversation (UI-MAP
// section 2, shots `19` and `20`). The drawer is a 400 px panel at the room's right, opened by the
// header's gear and closed by its X or Escape; the hash carries its open state. It shows the room's
// avatar and name, who answers in the space (the butler, then each of the space's `members` in order,
// each member with an Open button to its bot form) and the space's Pin, the same pin as the sidebar's
// row menu. Under the answerers, "Manage bots" (`RoomMembers.tsx`, k-webui-uxfix-1) puts a bot into the
// space or takes it out; the bot form still edits a bot itself. Above "THIS SPACE" it also lists the
// space's follow-ups read-only (evo-c1): rescheduling or cancelling happens in chat, never here.
// The intro heads the timeline once it has
// read back to the space's first line: the avatar with a dot halo, the name, and who is in the space.
//
// Callers: `Room.tsx`.
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Chat } from "./App";
import { pageToken } from "./api";
import { BotAvatar } from "./avatar/BotAvatar";
import { reasonOf } from "./LibraryParts";
import { type RoutineItem, type RoutinesList, readLatest, readSpaceRoutines, routineRowLine } from "./library";
import { isSpacePinned, spacePin } from "./pins";
import { ManageBots } from "./RoomMembers";
import { setDetailsHash } from "./route";
import { BUTLER, memberProfile } from "./rows";
import { type Locale, ourText } from "./text";
import { type AgentProfile, Button, IconButton, Pin, PinOff, X } from "./ui";

/** One who answers in a space: the butler (no member) or one of its bots. */
export type Answerer = { id: string; name: string; profile: AgentProfile; member: string | null };

/** Who answers in a space, in order: the butler with the room's avatar, then each member as listed. */
export function answerers(room: AgentProfile, members: readonly string[], locale: Locale): Answerer[] {
  const butler = { id: BUTLER, name: ourText(locale, "member.butler"), profile: room, member: null };
  return [butler, ...members.map((member) => ({ ...profileOf(member, locale), member }))];
}

const profileOf = (member: string, locale: Locale): Omit<Answerer, "member"> => {
  const profile = memberProfile(member, locale);
  return { id: profile.id, name: profile.name, profile };
};

/** The intro's line: the butler and the members, comma-joined. */
export function withNames(members: readonly string[], locale: Locale): string {
  const names = [ourText(locale, "member.butler"), ...members].join(ourText(locale, "bot.spaceSeparator"));
  return ourText(locale, "room.with", { names });
}

/** The space's members as the list gives them; none for a room the list does not hold. */
export const membersOf = (chat: Chat, conv: string): string[] =>
  chat.state().threads?.find((thread) => thread.conv === conv)?.members ?? [];

export function RoomIntro(props: { chat: Chat; conv: string; agent: AgentProfile }) {
  return (
    <div class="webui-intro">
      <div class="webui-intro-orb">
        <BotAvatar seed={props.agent.avatarSeed} name={props.agent.name} size={56} track="page" />
      </div>
      <div class="webui-intro-text">
        <h2 class="webui-intro-name" dir="auto">
          {props.agent.name}
        </h2>
        <p class="webui-intro-line">{withNames(membersOf(props.chat, props.conv), props.chat.locale)}</p>
      </div>
    </div>
  );
}

/** One follow-up as the drawer states it: title or first line, schedule, reason, state. */
export type FollowupRow = { id: string; title: string; line: string; reason?: string; enabled: boolean };

/** The drawer's read-only follow-up rows for one space's routines (evo-c1, D7 = a: no writes here). */
export function followupRows(routines: readonly RoutineItem[], locale: Locale): FollowupRow[] {
  return routines.map((routine) => ({
    id: routine.id,
    title: routine.title !== undefined && routine.title !== "" ? routine.title : (routine.text.split("\n")[0] ?? ""),
    line: routineRowLine(routine, locale),
    ...(routine.reason === undefined || routine.reason === "" ? {} : { reason: routine.reason }),
    enabled: routine.enabled,
  }));
}

/** A space key (`thread:id:<n>`); must not match a name or a fixed conversation. */
const SPACE_CONV = /^thread:id:\d+$/;

/**
 * The space's follow-ups above "THIS SPACE" (evo-c1): read-only lines in the server's order, with
 * loading, empty and error states inline and one note that rescheduling happens in chat. The read
 * is dropped when the drawer leaves the space (`readLatest`'s cancel). The agent changes follow-ups
 * in a turn, so the list is read again after each idle of the open room; the rows shown stay on
 * screen while that read runs (evo-review-fixes).
 */
function SpaceFollowUps(props: { chat: Chat; conv: string }) {
  const locale = props.chat.locale;
  const [data, setData] = createSignal<RoutinesList | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  /** The room's idle count: it moves when a turn of the room ends. */
  const idles = createMemo(() => props.chat.state().rooms[props.conv]?.idles ?? 0);
  /** The space the rows on screen were read for: a read of the same space again keeps them shown. */
  let shownConv: string | undefined;

  createEffect(
    () => [props.conv, idles()] as const,
    ([conv]) => {
      if (!SPACE_CONV.test(conv)) {
        setLoading(false);
        return;
      }
      if (shownConv !== conv) {
        shownConv = conv;
        setLoading(true);
        setError(null);
      }
      return readLatest(
        () => readSpaceRoutines({ fetch: (url, init) => window.fetch(url, init), token: pageToken }, conv),
        {
          data: (next) => {
            setData(next);
            setError(null);
            setLoading(false);
          },
          error: (caught) => {
            setError(reasonOf(caught));
            setLoading(false);
          },
        },
      );
    },
  );

  return (
    <Show when={SPACE_CONV.test(props.conv)}>
      <hr class="webui-details-rule" />
      <p class="webui-details-label">{ourText(locale, "space.followups")}</p>
      <Show when={loading()}>
        <p class="webui-details-who-line">{ourText(locale, "space.followups.loading")}</p>
      </Show>
      <Show when={!loading() ? error() : null}>
        {(reason) => <p class="webui-details-who-line">{ourText(locale, "read.failed", { reason: reason() })}</p>}
      </Show>
      <Show when={!loading() && error() === null ? data() : null}>
        {(list) => (
          <Show
            when={list().routines.length > 0}
            fallback={<p class="webui-details-who-line">{ourText(locale, "space.followups.empty")}</p>}
          >
            <ul class="webui-details-list">
              <For each={followupRows(list().routines, locale)} keyed={(row) => row.id}>
                {(row) => (
                  <li class="webui-details-row">
                    <span class="webui-details-who">
                      <span class="webui-details-who-name" dir="auto">
                        {row().title}
                      </span>
                      <span class="webui-details-who-line">{row().line}</span>
                      <Show when={row().reason}>
                        {(reasonText) => (
                          <span class="webui-details-who-line" dir="auto">
                            {reasonText()}
                          </span>
                        )}
                      </Show>
                    </span>
                    <span class="webui-details-who-line">
                      {ourText(locale, row().enabled ? "routines.stateOn" : "routines.stateOff")}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        )}
      </Show>
      <p class="webui-details-who-line">{ourText(locale, "space.followups.note")}</p>
    </Show>
  );
}

export function RoomDetails(props: { chat: Chat; conv: string; agent: AgentProfile }) {
  const locale = props.chat.locale;
  const close = () => setDetailsHash(props.conv, false);
  const pinned = () => isSpacePinned(props.conv, props.chat.pins.items());
  const togglePin = () =>
    pinned() ? props.chat.pins.unpin(spacePin(props.conv)) : props.chat.pins.pin(spacePin(props.conv));
  const openBot = (name: string) => {
    close();
    props.chat.openBotForm(name);
  };

  // Syncs with the window: Escape closes the drawer unless something inside took it (a picker, a field).
  createEffect(
    () => props.conv,
    () => {
      const onKey = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        close();
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    },
  );

  return (
    <aside class="webui-details" aria-label={ourText(locale, "room.details")}>
      <IconButton
        class="webui-details-close"
        variant="ghost"
        size="icon"
        label={ourText(locale, "room.detailsClose")}
        onClick={close}
      >
        <X aria-hidden="true" />
      </IconButton>
      <div class="webui-details-head">
        <div class="webui-details-orb">
          <BotAvatar seed={props.agent.avatarSeed} name={props.agent.name} size={48} track="hover" />
        </div>
        <h2 class="webui-details-name" dir="auto">
          {props.agent.name}
        </h2>
      </div>
      <p class="webui-details-label">{ourText(locale, "room.answerers")}</p>
      <ul class="webui-details-list">
        <For each={answerers(props.agent, membersOf(props.chat, props.conv), locale)} keyed={(each) => each.id}>
          {(each) => {
            const avatarSummary = () => {
              const member = each().member;
              return member === null ? undefined : props.chat.state().bots?.bots.find((b) => b.name === member)?.avatar;
            };
            return (
              <li class="webui-details-row">
                <span class="webui-details-avatar">
                  <BotAvatar
                    seed={each().profile.avatarSeed}
                    name={each().name}
                    bot={each().member ?? undefined}
                    config={avatarSummary() ?? null}
                    size={28}
                    track="hover"
                  />
                </span>
                <span class="webui-details-who">
                  <span class="webui-details-who-name" dir="auto">
                    {each().name}
                  </span>
                  <Show when={each().member === null}>
                    <span class="webui-details-who-line">{ourText(locale, "room.butlerLine")}</span>
                  </Show>
                </span>
                <Show when={each().member}>
                  {(member) => (
                    <Button variant="outline" size="sm" onClick={() => openBot(member())}>
                      {ourText(locale, "room.open")}
                    </Button>
                  )}
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
      <ManageBots chat={props.chat} conv={props.conv} />
      <SpaceFollowUps chat={props.chat} conv={props.conv} />
      <hr class="webui-details-rule" />
      <p class="webui-details-label">{ourText(locale, "room.thisSpace")}</p>
      <Button variant="outline" fullWidth class="webui-details-pin" onClick={togglePin}>
        <Show when={pinned()} fallback={<Pin aria-hidden="true" />}>
          <PinOff aria-hidden="true" />
        </Show>
        {ourText(locale, pinned() ? "space.unpin" : "space.pin")}
      </Button>
    </aside>
  );
}
