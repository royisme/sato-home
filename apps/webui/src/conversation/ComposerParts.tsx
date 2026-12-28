// The parts round the composer's text field (k-webui-own-3): the draft's files, a notice, the send or
// stop button, and the line that says an agent is at work.
//
// Callers: `Composer.tsx` (files, notice, send), `InlineError.tsx` (notice) and `Room.tsx` (activity).
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import {
  ActivityRing,
  type AgentProfile,
  ArrowUp,
  type DraftAttachment,
  IconButton,
  RefreshCw,
  type RingState,
  Square,
  useText,
  X,
} from "../ui";
import { FileVisual, fileSize } from "./Cards";

export type ComposerUploadFile = {
  key: string;
  uploadId?: string;
  name: string;
  size: number;
  /** Bytes sent so far; null while the upload has not started. */
  sent: number | null;
  error: string | null;
};

export function ComposerAttachmentRow(props: {
  attachments: readonly DraftAttachment[];
  uploads: readonly ComposerUploadFile[];
  removeDisabled?: boolean;
  onRemove: (attachment: DraftAttachment) => void;
  onRemoveUpload: (key: string) => void;
  onRetryUpload: (key: string) => void;
}) {
  const { t } = useText();
  return (
    <Show when={props.attachments.length > 0 || props.uploads.length > 0}>
      <div class="composer-attachments">
        <For each={props.attachments} keyed={(attachment) => attachment.id}>
          {(attachment) => (
            <div class="composer-attachment">
              <FileVisual name={attachment().name} />
              <span class="attachment-file-copy">
                <strong title={attachment().name}>{attachment().name}</strong>
                <small>{fileSize(attachment().size)}</small>
              </span>
              <RemoveButton
                label={`${t("common.remove")}: ${attachment().name}`}
                disabled={props.removeDisabled}
                onClick={() => props.onRemove(attachment())}
              />
            </div>
          )}
        </For>
        <For each={props.uploads} keyed={(upload) => upload.key}>
          {(upload) => (
            <div class="composer-attachment" data-upload={upload().error === null ? "uploading" : "failed"}>
              <FileVisual name={upload().name} />
              <span class="attachment-file-copy">
                <strong title={upload().name}>{upload().name}</strong>
                <Show when={upload().error} fallback={<UploadProgress upload={upload()} />}>
                  {(error) => <small role="alert">{error()}</small>}
                </Show>
              </span>
              <Show when={upload().error !== null}>
                <IconButton
                  size="icon-xs"
                  label={`${t("common.retry")}: ${upload().name}`}
                  onClick={() => props.onRetryUpload(upload().key)}
                >
                  <RefreshCw aria-hidden="true" />
                </IconButton>
              </Show>
              <RemoveButton
                label={`${t("common.remove")}: ${upload().name}`}
                disabled={props.removeDisabled}
                onClick={() => props.onRemoveUpload(upload().key)}
              />
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}

function RemoveButton(props: { label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <IconButton size="icon-xs" label={props.label} disabled={props.disabled} onClick={() => props.onClick()}>
      <X aria-hidden="true" />
    </IconButton>
  );
}

/** With no bytes sent yet the bar has no value, which the browser shows as "busy". */
function UploadProgress(props: { upload: ComposerUploadFile }) {
  return (
    <progress
      class="composer-upload-progress"
      aria-label={props.upload.name}
      max={Math.max(props.upload.size, 1)}
      value={props.upload.sent ?? undefined}
    />
  );
}

/** A notice over the composer; `actionLabel` with `onAction` adds one inline button (k-webui-uxfix-1). */
export function ComposerNotice(props: {
  tone?: "danger" | "warning" | "info";
  body: string;
  action?: JSX.Element;
  actionLabel?: string;
  onAction?: () => void;
}) {
  const tone = () => props.tone ?? "warning";
  return (
    <div class="ha-composer-notice" data-tone={tone()} role={tone() === "danger" ? "alert" : "status"}>
      <p dir="auto">{props.body}</p>
      {props.action}
      <Show when={props.actionLabel !== undefined && props.onAction}>
        {(onAction) => (
          <button type="button" class="ha-composer-notice-action" onClick={() => onAction()()}>
            {props.actionLabel}
          </button>
        )}
      </Show>
    </div>
  );
}

export function ComposerSendControl(props: {
  stop: boolean;
  onStop: () => void;
  label: string;
  disabled: boolean;
  busy: boolean;
}) {
  const { t } = useText();
  return (
    <Show
      when={props.stop}
      fallback={
        <button
          type="submit"
          class="voice-button"
          aria-label={props.label}
          title={props.label}
          aria-busy={props.busy ? "true" : undefined}
          disabled={props.disabled || props.busy}
        >
          <Show when={props.busy} fallback={<ArrowUp size={20} />}>
            <span class="composer-spinner" aria-hidden="true" />
          </Show>
        </button>
      }
    >
      <button
        type="button"
        class="voice-button voice-button-active"
        aria-label={t("composer.stop")}
        title={t("composer.stop")}
        onClick={() => props.onStop()}
      >
        <Square />
      </button>
    </Show>
  );
}

/** What the room's agent is doing: the ring and its words, read out when they change. */
export function AgentActivityIndicator(props: { agent: AgentProfile; state: RingState; label: string }) {
  return (
    <div class="ha-activity-indicator" role="status" data-agent={props.agent.id}>
      <ActivityRing state={props.state} />
      <span class="ha-activity-label">{props.label}</span>
    </div>
  );
}
