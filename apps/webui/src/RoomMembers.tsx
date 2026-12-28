// The details drawer's "Manage bots" (k-webui-uxfix-1): a native disclosure under who answers in a space,
// with one checkbox per bot of the bots list. A toggle writes the space's whole member list through
// `PUT /api/members` over the version the list read, then reads the bots again; a `409` reads them again
// and says so, `403 token required` offers a reload, and every checkbox is disabled while a write runs.
// The server's cap of eight members disables each unchecked bot once the space is full.
//
// Callers: `RoomDetails.tsx`; a test calls `toggledMembers` and `saveMembers` with fake routes.
import { createMemo, createSignal, For, Show } from "solid-js";
import { type BotsList, type ChatApi, isTokenExpired, Stale } from "./api";
import { reasonOf } from "./chatStore";
import { type Locale, ourText } from "./text";

/** The most bots a space holds, as `apps/gateway/src/channels/page/bots.ts` refuses more (`MEMBERS_MAX`). */
export const MEMBERS_MAX = 8;

/** What the members control reads of the chat. */
export type MembersChat = {
  locale: Locale;
  state: () => { bots: BotsList | null };
  refreshBots: () => Promise<void>;
  api: Pick<ChatApi, "setMembers">;
};

/** How a members write ended. */
export type MembersOutcome =
  | { kind: "done" }
  | { kind: "stale" }
  | { kind: "expired" }
  | { kind: "failed"; reason: string };

/** The members after `name` is put in (at the end, once) or taken out, the others in their order. */
export function toggledMembers(members: readonly string[], name: string, on: boolean): string[] {
  const others = members.filter((member) => member !== name);
  return on ? [...others, name] : others;
}

/**
 * Writes `next` as the members of `conv` over the version the bots list read, then reads the bots again.
 * A space the list no longer holds, or a `409`, ends `stale` after a new read.
 */
export async function saveMembers(chat: MembersChat, conv: string, next: readonly string[]): Promise<MembersOutcome> {
  const space = chat.state().bots?.spaces.find((each) => each.conv === conv);
  if (space === undefined) {
    await chat.refreshBots();
    return { kind: "stale" };
  }
  try {
    await chat.api.setMembers(conv, next, space.version);
    await chat.refreshBots();
    return { kind: "done" };
  } catch (error) {
    if (error instanceof Stale) {
      await chat.refreshBots();
      return { kind: "stale" };
    }
    if (isTokenExpired(error)) return { kind: "expired" };
    return { kind: "failed", reason: reasonOf(error) };
  }
}

/** The line a refused write shows. */
function noticeText(ended: MembersOutcome, locale: Locale): string {
  if (ended.kind === "failed") return ourText(locale, "members.failed", { reason: ended.reason });
  return ourText(locale, ended.kind === "expired" ? "composer.expired" : "members.stale");
}

export function ManageBots(props: { chat: MembersChat; conv: string }) {
  const locale = props.chat.locale;
  const space = createMemo(() => props.chat.state().bots?.spaces.find((each) => each.conv === props.conv));
  const bots = () => props.chat.state().bots?.bots ?? [];
  const [saving, setSaving] = createSignal(false);
  const [outcome, setOutcome] = createSignal<MembersOutcome | null>(null);
  const full = () => (space()?.members.length ?? 0) >= MEMBERS_MAX;

  const toggle = (input: HTMLInputElement, name: string) => {
    const members = space()?.members ?? [];
    const on = input.checked;
    if (saving()) return;
    setSaving(true);
    setOutcome(null);
    // A rejection (a failed re-read of the bots) is a failed write too; nothing is left unhandled.
    void saveMembers(props.chat, props.conv, toggledMembers(members, name, on))
      .catch((error: unknown) => ({ kind: "failed" as const, reason: reasonOf(error) }))
      .then((ended) => {
        // A refused write leaves the box as the server still holds it.
        if (ended.kind !== "done") input.checked = !on;
        setOutcome(ended.kind === "done" ? null : ended);
      })
      .finally(() => setSaving(false));
  };

  return (
    <Show when={space()}>
      {(shown) => (
        <details class="webui-members">
          <summary class="webui-members-summary">{ourText(locale, "members.manage")}</summary>
          <Show
            when={bots().length > 0}
            fallback={<p class="webui-details-who-line">{ourText(locale, "members.none")}</p>}
          >
            <ul class="webui-members-list" aria-busy={saving() ? "true" : undefined}>
              <For each={bots()} keyed={(bot) => bot.name}>
                {(bot) => {
                  const member = () => shown().members.includes(bot().name);
                  return (
                    <li>
                      <label
                        class="webui-members-row"
                        data-disabled={saving() || (!member() && full()) ? "true" : undefined}
                      >
                        <input
                          type="checkbox"
                          checked={member()}
                          disabled={saving() || (!member() && full())}
                          onChange={(event) => toggle(event.currentTarget, bot().name)}
                        />
                        <span dir="auto">{bot().name}</span>
                      </label>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>
          <Show when={full()}>
            <p class="webui-details-who-line">{ourText(locale, "members.full", { max: MEMBERS_MAX })}</p>
          </Show>
          <Show when={outcome()}>
            {(ended) => (
              <p class="webui-members-notice" role={ended().kind === "stale" ? "status" : "alert"}>
                {noticeText(ended(), locale)}
                <Show when={ended().kind === "expired"}>
                  <button type="button" class="ha-composer-notice-action" onClick={() => window.location.reload()}>
                    {ourText(locale, "composer.reload")}
                  </button>
                </Show>
              </p>
            )}
          </Show>
        </details>
      )}
    </Show>
  );
}
