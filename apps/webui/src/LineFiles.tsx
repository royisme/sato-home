// What a line carries besides its words (k-webui-4, 4 to 6): each picture as a label (its bytes live
// only in the ref store, so there is nothing to preview), each file as openbot's `AttachmentCards`
// card whose download opens the file route, and a file that is gone as a card with its name and no
// action (openbot's card always offers download and open, so this one is ours, on its classes).
//
// Callers: `Timeline.tsx` in a said line's bubble (as `ChatMessageRow`'s children) and `EventRow.tsx`
// under an event row.
import { For, Show } from "solid-js";
import { AttachmentCards, attachmentReferenceTone } from "./conversation/Cards";
import type { LineShown } from "./files";
import { type Locale, ourText } from "./text";
import { type AttachmentSummary, File as FileIcon, Image as ImageIcon, useText } from "./ui";

/** Starts the download of a file of the agent's home: the route answers it as an attachment. */
export function downloadFile(url: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = "";
  link.rel = "noopener";
  link.click();
}

export function LineFiles(props: {
  locale: Locale;
  shown: Pick<LineShown, "pictures" | "cards" | "gone">;
  onFile: (attachment: AttachmentSummary) => void;
}) {
  const { t } = useText();
  return (
    <>
      <For each={props.shown.pictures}>
        {(kb) => (
          <p class="webui-picture-label">
            <ImageIcon aria-hidden="true" />
            <span>{ourText(props.locale, "line.picture", { kb })}</span>
          </p>
        )}
      </For>
      <Show when={props.shown.cards.length > 0 || props.shown.gone.length > 0}>
        <div class="message-attachments-group">
          <Show when={props.shown.cards.length > 0}>
            <AttachmentCards
              attachments={props.shown.cards}
              onPreview={(attachment) => props.onFile(attachment)}
              onAction={(attachment) => props.onFile(attachment)}
            />
          </Show>
          <Show when={props.shown.gone.length > 0}>
            <div class="message-attachments">
              <For each={props.shown.gone}>
                {(name) => (
                  <div class="message-attachment" data-status="missing">
                    <span class="webui-file-gone">
                      <span class="attachment-file-visual" data-file-tone={attachmentReferenceTone(name)}>
                        <FileIcon aria-hidden="true" />
                      </span>
                      <span class="attachment-file-copy">
                        <strong title={name}>{name}</strong>
                        <small>{t("attachment.notFound")}</small>
                      </span>
                    </span>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </>
  );
}
