// One bot of the Bots sidebar (rows B2, B3, B15 and S19; split from `Sidebar.tsx`, evo-a1): openbot's
// avatar and row menu, the bot's name (a click enters it), the edit button, the chevron, and under it
// the spaces whose members hold the bot, or the entry that joins or creates one. It holds no state:
// the sidebar decides what a click does.
//
// Callers: `Sidebar.tsx`, one per listed bot.
import { For, Show } from "solid-js";
import type { ThreadSummary } from "./api";
import { BotAvatar } from "./avatar/BotAvatar";
import type { BotAvatarSummary } from "./avatar/types";
import { SidebarAgentContextMenu } from "./sidebar/SidebarParts";
import { type Locale, ourText } from "./text";
import { type AgentProfile, ChevronDown, ContextMenu, Pencil } from "./ui";

export function BotRow(props: {
  locale: Locale;
  agent: AgentProfile;
  name: string;
  avatar?: BotAvatarSummary;
  /** True while the bot's form shows. */
  active: boolean;
  pinned: boolean;
  expanded: boolean;
  spaces: readonly ThreadSummary[];
  openConv: string | null;
  ageOf: (space: ThreadSummary) => string;
  onEnter: () => void;
  onEdit: () => void;
  onToggle: () => void;
  onSpace: (conv: string) => void;
  onJoin: () => void;
}) {
  return (
    <div class="webui-bot-group" data-bot={props.name}>
      <ContextMenu.Root modal={false}>
        <ContextMenu.Trigger as="div" class={["webui-bot-row", { "is-active": props.active }]}>
          <button type="button" class="webui-bot-main" onClick={() => props.onEnter()}>
            <span class="webui-row-avatar">
              <BotAvatar
                seed={`bot:${props.name}`}
                name={props.name}
                bot={props.name}
                config={props.avatar ?? null}
                size={40}
                mood="idle"
                track="none"
              />
            </span>
            <span class="webui-row-name" dir="auto">
              {props.name}
            </span>
          </button>
          <button
            type="button"
            class="webui-bot-edit"
            aria-label={ourText(props.locale, "bots.edit", { name: props.name })}
            title={ourText(props.locale, "bots.edit", { name: props.name })}
            onClick={() => props.onEdit()}
          >
            <Pencil aria-hidden="true" />
          </button>
          <button
            type="button"
            class="webui-bot-chevron"
            aria-expanded={props.expanded ? "true" : "false"}
            aria-label={ourText(props.locale, props.expanded ? "bots.spacesHide" : "bots.spacesShow", {
              name: props.name,
            })}
            onClick={() => props.onToggle()}
          >
            <ChevronDown class="ha-disclosure" aria-hidden="true" />
          </button>
        </ContextMenu.Trigger>
        <SidebarAgentContextMenu agent={props.agent} pinned={props.pinned} />
      </ContextMenu.Root>
      <Show when={props.expanded}>
        <div class="webui-bot-children">
          <Show
            when={props.spaces.length > 0}
            fallback={
              <button type="button" class="webui-bot-join" onClick={() => props.onJoin()}>
                {ourText(props.locale, "bot.join")}
              </button>
            }
          >
            <For each={props.spaces} keyed={(space) => space.conv}>
              {(space) => (
                <button
                  type="button"
                  class={["webui-bot-space-row", { "is-active": props.openConv === space().conv }]}
                  onClick={() => props.onSpace(space().conv)}
                >
                  <span class="webui-bot-space-name" dir="auto">
                    {space().name}
                  </span>
                  <Show when={space().last !== null}>
                    <span class="webui-row-age">{props.ageOf(space())}</span>
                  </Show>
                </button>
              )}
            </For>
          </Show>
        </div>
      </Show>
    </div>
  );
}
