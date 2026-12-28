// One said line of a room (k-webui-own-3): the author's face and name, the bubble with the message's
// Markdown, what the caller puts under the words, and the actions beside the bubble. The class names are the ones
// `app.css` places and sizes.
//
// Callers: `Timeline.tsx`, for a kept line and for the reply that is still streaming.
import type { JSX } from "@solidjs/web";
import { children, Show } from "solid-js";
import { BotAvatar } from "../avatar/BotAvatar";
import type { BotAvatarConfig, BotAvatarSummary } from "../avatar/types";
import type { AgentMessage, AgentProfile, AttachmentSummary } from "../ui";
import { MarkdownMessageText } from "./MarkdownMessageText";

export type ChatMessageAuthor =
  | { kind: "you"; name: string }
  | {
      kind: "agent";
      name: string;
      agent: AgentProfile;
      avatarSeed?: string;
      avatarConfig?: BotAvatarConfig | BotAvatarSummary | null;
      /** The speaking bot's plain name; none for the butler. */
      bot?: string;
    };

export type ChatMessageRowProps = {
  message: AgentMessage;
  author: ChatMessageAuthor;
  /**
   * Agent lines only. `true` shows the face and the name; `false` keeps their column empty, for a further line of the
   * same author (`authorShown` in `rows.ts`).
   */
  showAuthor?: boolean;
  showTime?: boolean;
  actions?: JSX.Element;
  /** `false` keeps the time out of the action row. */
  actionTime?: false;
  agents?: readonly AgentProfile[];
  onSelectAgent?: (id: string) => void;
  onOpenLink?: (href: string) => void;
  onPreview?: (attachment: AttachmentSummary) => void;
  onAttachmentAction?: (attachment: AttachmentSummary) => void;
  children?: JSX.Element;
};

export function ChatMessageRow(props: ChatMessageRowProps) {
  const agentAuthor = () => (props.author.kind === "agent" ? props.author : null);
  const named = () => (props.showAuthor === true ? agentAuthor() : null);
  const gutter = () => agentAuthor() !== null && props.showAuthor === false;
  const time = () => (
    <time class="message-time" datetime={props.message.createdAt}>
      {props.message.time}
    </time>
  );
  const timeShown = () => props.showTime !== false && props.message.time !== "";
  // Resolved once: reading the prop again would build the buttons again.
  const actions = children(() => props.actions);
  const actionTime = () => timeShown() && props.actionTime !== false && named() === null;
  return (
    <article
      class={[
        "message-entry",
        agentAuthor() === null ? "message-entry-user" : "message-entry-agent",
        { "message-entry-with-author": named() !== null },
      ]}
      aria-label={props.author.name}
      data-streaming={props.message.streaming ? "" : undefined}
    >
      <Show when={gutter()}>
        <span class="message-author-gutter" aria-hidden="true" />
      </Show>
      <Show when={named()}>
        {(author) => (
          <>
            <span class="message-author-avatar">
              <BotAvatar
                seed={author().avatarSeed ?? author().agent.avatarSeed}
                name={author().name}
                bot={author().bot}
                config={author().avatarConfig ?? null}
                size={36}
                mood="idle"
                track="none"
              />
            </span>
            <header class="message-author">
              <span class="message-author-name" dir="auto">
                {author().name}
              </span>
              <Show when={timeShown()}>{time()}</Show>
            </header>
          </>
        )}
      </Show>
      <div class="message-shell">
        <div class="ui-bubble">
          <div class="ui-bubble-content">
            <Show when={props.message.body !== "" || props.message.streaming}>
              <div class="message-copy message-markdown">
                <MarkdownMessageText
                  body={props.message.body}
                  agents={props.agents}
                  onSelectAgent={props.onSelectAgent}
                  onOpenLink={props.onOpenLink}
                />
                <Show when={props.message.streaming}>
                  <span class="message-caret" aria-hidden="true" />
                </Show>
              </div>
            </Show>
            {props.children}
          </div>
        </div>
        <Show when={Boolean(actions()) || actionTime()}>
          <div class="message-action-row">
            {actions()}
            <Show when={actionTime()}>{time()}</Show>
          </div>
        </Show>
      </div>
    </article>
  );
}
