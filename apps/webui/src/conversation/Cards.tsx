// The cards of a room (k-webui-own-3): a message's files, and the block that holds an approval or a
// question with its state, its error and its buttons.
//
// Callers: `LineFiles.tsx` (files), `RoomCards.tsx` (approval, block), `QuestionCard.tsx` (block) and
// `ComposerParts.tsx` (a file's picture and size).
import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import {
  type AgentApproval,
  type AttachmentSummary,
  attachmentMimeTypeForName,
  Button,
  File as FileIcon,
  Image as ImageIcon,
  type UiBlockStatus,
  useText,
} from "../ui";

export type AttachmentTone = "image" | "code" | "doc" | "archive" | "audio" | "video" | "file";

const toneOf = (tone: AttachmentTone, extensions: string): [string, AttachmentTone][] =>
  extensions.split(" ").map((extension) => [extension, tone]);

const TONES: ReadonlyMap<string, AttachmentTone> = new Map([
  ...toneOf("image", "heic heif tif tiff psd"),
  ...toneOf(
    "code",
    "ts tsx js jsx mjs cjs json jsonc css scss html htm xml yaml yml toml ini sh bash zsh py rb rs go java kt swift c h cc cpp hpp cs php lua sql vue svelte diff patch ipynb",
  ),
  ...toneOf("doc", "pdf doc docx odt rtf txt md markdown csv tsv xls xlsx ods ppt pptx odp key pages numbers epub log"),
  ...toneOf("archive", "zip tar gz tgz bz2 xz 7z rar zst dmg"),
  ...toneOf("audio", "m4a aac flac ogg oga opus aiff"),
  ...toneOf("video", "mov m4v mkv avi"),
]);

/** What kind of file a name says it is, for its card's colour and picture. */
export function attachmentReferenceTone(name: string): AttachmentTone {
  const dot = name.lastIndexOf(".");
  const tone = dot < 0 ? undefined : TONES.get(name.slice(dot + 1).toLowerCase());
  if (tone !== undefined) return tone;
  const mime = attachmentMimeTypeForName(name);
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return "file";
}

/** A size in the largest unit that leaves at least 1, with one decimal under 10: `812 B`, `4.2 KB`, `37 MB`. */
export function fileSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${shown} ${units[unit]}`;
}

/** The square with a file's icon, in the colour of its kind. */
export function FileVisual(props: { name: string }) {
  const tone = () => attachmentReferenceTone(props.name);
  return (
    <span class="attachment-file-visual" data-file-tone={tone()} aria-hidden="true">
      <Show when={tone() === "image"} fallback={<FileIcon aria-hidden="true" />}>
        <ImageIcon aria-hidden="true" />
      </Show>
    </span>
  );
}

/** A message's files. A press previews a picture that has a preview, and is the file's action (a download) else. */
export function AttachmentCards(props: {
  attachments: readonly AttachmentSummary[];
  onPreview?: (attachment: AttachmentSummary) => void;
  onAction?: (attachment: AttachmentSummary) => void;
}) {
  const press = (attachment: AttachmentSummary) => {
    if (attachment.previewKind === "image" && props.onPreview !== undefined) props.onPreview(attachment);
    else props.onAction?.(attachment);
  };
  return (
    <div class="message-attachments">
      <For each={props.attachments} keyed={(attachment) => attachment.id}>
        {(attachment) => (
          <button
            type="button"
            class="message-attachment"
            data-kind={attachment().kind}
            onClick={() => press(attachment())}
          >
            <Show
              when={attachment().previewKind === "image" ? attachment().previewUrl : null}
              fallback={<FileVisual name={attachment().name} />}
            >
              {(url) => <img class="attachment-file-image" src={url()} alt="" loading="lazy" />}
            </Show>
            <span class="attachment-file-copy">
              <strong title={attachment().name}>{attachment().name}</strong>
              <small>{fileSize(attachment().size)}</small>
            </span>
          </button>
        )}
      </For>
    </div>
  );
}

export type UiBlockCardProps = {
  class?: string;
  /** What the owner answered, once they did. */
  decision?: "allow" | "deny";
  status: UiBlockStatus;
  title: string;
  subtitle?: string;
  /** The card waits for the owner's answer. */
  waiting?: boolean;
  waitingLabel?: string;
  /** An answer is on its way. */
  busy?: boolean;
  outcome?: string;
  error?: string | null;
  actions?: JSX.Element;
  children?: JSX.Element;
};

export function UiBlockCard(props: UiBlockCardProps) {
  const { t } = useText();
  const titleId = createUniqueId();
  const pending = () => props.status === "pending";
  return (
    <section
      class={["ui-block-card", props.class]}
      data-status={props.status}
      data-decision={props.decision}
      aria-labelledby={titleId}
      aria-busy={props.busy ? "true" : undefined}
    >
      <div class="ui-block-body">
        <header class="ui-block-header">
          <div class="ui-block-heading">
            <h3 class="ui-block-title" id={titleId} dir="auto">
              {props.title}
            </h3>
            <Show when={props.subtitle}>
              <p class="ui-block-subtitle" dir="auto">
                {props.subtitle}
              </p>
            </Show>
          </div>
          <Show when={props.waiting === true && pending() && props.busy !== true}>
            <span class="ui-block-status" role="status">
              {props.waitingLabel ?? t("chat.activity.waitingForApproval")}
            </span>
          </Show>
        </header>
        {props.children}
        <Show when={props.error}>
          <p class="ui-block-error" role="alert">
            {props.error}
          </p>
        </Show>
        <Show when={props.outcome}>
          <p class="ui-block-outcome" role="status">
            {props.outcome}
          </p>
        </Show>
      </div>
      <Show when={pending()}>
        <div class="ui-block-actions">{props.actions}</div>
      </Show>
    </section>
  );
}

/** Said when an answer did not arrive; `ui/i18n.tsx` has no text for it. */
const NOT_SENT = {
  en: "Your answer was not accepted. Try again.",
  zh: "你的回答没有送达，请重试。",
} as const;

export function ApprovalCard(props: {
  approval: AgentApproval;
  onApprove: () => Promise<boolean>;
  onReject: () => Promise<boolean>;
}) {
  const { locale, t } = useText();
  const [sending, setSending] = createSignal<"allow" | "deny" | null>(null);
  const [failed, setFailed] = createSignal(false);
  let live = true;
  onCleanup(() => {
    live = false;
  });
  const answer = (choice: "allow" | "deny") => {
    if (sending() !== null) return;
    setSending(choice);
    setFailed(false);
    const retry = () => {
      if (!live) return;
      setSending(null);
      setFailed(true);
    };
    // An accepted answer leaves the buttons busy until the room puts the answered card in this one's place.
    (choice === "allow" ? props.onApprove() : props.onReject()).then((accepted) => {
      if (!accepted) retry();
    }, retry);
  };
  return (
    <UiBlockCard
      class="approval-card"
      status="pending"
      title={t("prompt.approval.title")}
      busy={sending() !== null}
      error={failed() ? NOT_SENT[locale] : null}
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            loading={sending() === "deny"}
            disabled={sending() !== null}
            onClick={() => answer("deny")}
          >
            {t("prompt.approval.deny")}
          </Button>
          <Button
            size="sm"
            loading={sending() === "allow"}
            disabled={sending() !== null}
            onClick={() => answer("allow")}
          >
            {t("prompt.approval.allow")}
          </Button>
        </>
      }
    >
      <Show when={props.approval.reason}>
        <p class="approval-reason" dir="auto">
          {props.approval.reason}
        </p>
      </Show>
      {/* The whole command, because the owner approves what it says: it scrolls and is never cut. */}
      <pre class="approval-command">
        <code>{props.approval.command}</code>
      </pre>
      <Show when={props.approval.cwd}>
        <p class="approval-cwd">{props.approval.cwd}</p>
      </Show>
    </UiBlockCard>
  );
}

/** An approval after its answer: what was asked stays, and the answer stands where the buttons were. */
export function AnsweredApprovalCard(props: { command: string; decision: "allow" | "deny"; outcome: string }) {
  const { t } = useText();
  return (
    <UiBlockCard
      class="approval-card approval-answered"
      status="answered"
      decision={props.decision}
      title={t("prompt.approval.title")}
      outcome={props.outcome}
    >
      <pre class="approval-command">
        <code>{props.command}</code>
      </pre>
    </UiBlockCard>
  );
}
