// One event row of a room (k-webui-1, 12d): a `wake`, `note`, `command` or `summary` line on
// openbot's chat-action-marker classes, with the kind's label, the text's first line and the time.
// With more lines, a toggle (closed by default) shows the rest as markdown. The text is the route's
// (d-pagetext-1), never the instruction the model was given. The files the text names (k-webui-4) show
// as openbot's cards under the row. A `member_unavailable` line (evo-0a) is a status sentence alone,
// with no label beside it.
//
// Callers: `Timeline.tsx`, one per event line.
import { createSignal, Show } from "solid-js";
import type { ChatLine } from "./api";
import { MarkdownMessageText } from "./conversation/MarkdownMessageText";
import { hasFiles, type LineShown } from "./files";
import { LineFiles } from "./LineFiles";
import { splitEvent } from "./rows";
import { eventLabelKey, type Locale, ourText } from "./text";
import { type AttachmentSummary, Button, ChevronDown, Marker, MarkerContent } from "./ui";

/** The kinds of a line that is not said. */
export type EventKind = Exclude<ChatLine["kind"], "owner_said" | "agent_said">;

export function EventRow(props: {
  locale: Locale;
  kind: EventKind;
  text: string;
  at: number;
  time: string;
  files: Pick<LineShown, "pictures" | "cards" | "gone">;
  onOpenLink: (url: string) => void;
  onFile: (attachment: AttachmentSummary) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const parts = () => splitEvent(props.text);
  const label = () => ourText(props.locale, eventLabelKey(props.kind));
  return (
    <>
      <Marker
        class={`chat-action-marker chat-action-marker-${props.kind}`}
        role="group"
        aria-label={`${label()}: ${parts().first}`}
      >
        <div class="chat-action-marker-summary">
          <MarkerContent class="chat-action-marker-content">
            <Show when={props.kind !== "member_unavailable"}>
              <span class="chat-action-marker-label">{label()}</span>
            </Show>
            <span class="webui-event-first" dir="auto">
              {parts().first}
            </span>
            <time class="chat-action-marker-time" datetime={new Date(props.at).toISOString()}>
              {props.time}
            </time>
            <Show when={parts().rest !== null}>
              <Button
                variant="ghost"
                size="icon-xs"
                class="chat-action-history-toggle"
                type="button"
                aria-expanded={open() ? "true" : "false"}
                aria-label={label()}
                onClick={() => setOpen((current) => !current)}
              >
                <ChevronDown class="ha-disclosure" aria-hidden="true" />
              </Button>
            </Show>
          </MarkerContent>
          <Show when={open() ? parts().rest : null}>
            {(rest) => (
              <div class="chat-action-message-text message-copy message-markdown">
                <MarkdownMessageText
                  body={rest()}
                  agents={[]}
                  onSelectAgent={() => undefined}
                  onOpenLink={props.onOpenLink}
                />
              </div>
            )}
          </Show>
        </div>
      </Marker>
      <Show when={hasFiles(props.files)}>
        <LineFiles locale={props.locale} shown={props.files} onFile={props.onFile} />
      </Show>
    </>
  );
}
