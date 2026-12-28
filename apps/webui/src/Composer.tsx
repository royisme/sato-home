// A room's composer (k-webui-1, 12g; k-webui-4; k-webui-6 after OpenBot Cloud's, UI-MAP section 1):
// openbot's `ComposerEditor` in `.composer-wrap > .composer` with the placeholder "Ask anything", its
// `ComposerSendControl`, its attachment row, and a ghost `+` that opens the file chooser at once. The
// editor sends on Enter, breaks on Shift+Enter and ignores Enter while an IME composes. Files come
// from the `+`, a drop on the composer or a paste; each uploads at once and shows openbot's
// spinner, a failure with the route's reason and a retry, and remove. A ninth picture is refused
// before it uploads. The text sent is the typed words, then each uploaded file's line; it is at most
// 4,000 characters, as the send route counts them, and a longer one shows the limit. On the 202 the
// draft and the files clear; on a failure its reason shows and both stay. While a turn runs, the
// control is openbot's stop state. (k-mention-1) In a space with members, `@` opens openbot's picker
// with the butler, then the members; the send names the picked identities as `to` and writes each
// pick as `@<name>`. `@everyone` adds the butler and every member (k-everyone-1). With no members
// the picker has no one and nothing changes. (evo-a1) Above the composer one muted line names who the
// draft goes to, read from the draft's chips alone; a `?to=` in the hash puts that bot's chip in the
// draft once; a send refused as `not_member` keeps the draft, reads the list again and stays off
// until the refused chip is removed, so it never goes to the butler instead. (k-webui-uxfix-1) A send, stop
// or upload refused with `403 token required` (the gateway restarted or the login expired) keeps the draft
// text in `sessionStorage` (`drafts.ts`) and shows one notice with a Reload button; the draft comes back
// when the room's composer mounts after the reload. Between the `+` and the send control, `ModelChip`
// shows the conversation's model when the routes and the bots list allow it.
//
// Callers: `Room.tsx`, one per open room (keyed by its conv).
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { Chat } from "./App";
import { isTokenExpired, NotMember } from "./api";
import { reasonOf } from "./chatStore";
import { ComposerEditor } from "./conversation/ComposerEditor";
import {
  ComposerAttachmentRow,
  ComposerNotice,
  ComposerSendControl,
  type ComposerUploadFile,
} from "./conversation/ComposerParts";
import { clearDraft, saveDraft, takeDraft } from "./drafts";
import { admitFiles, canSend, type DraftFile, isPicture, MAX_PICTURES, sentText } from "./files";
import { ModelChip, type ModelNotice } from "./ModelChip";
import { convOfHash, dropPreselected, preselectedBotOfHash, readHash, subscribeHash } from "./route";
import { addressed, BUTLER, invalidPicks, pickerAgents, withPicked } from "./rows";
import { ourText } from "./text";
import { type DraftAttachment, IconButton, Paperclip, useText } from "./ui";

/** The longest message the send route takes, in characters after trimming. */
export const MAX_CHARS = 4000;

/** An uploaded file as openbot's draft attachment: no preview, so its chip shows the file's badge. */
const draftAttachment = (draft: DraftFile): DraftAttachment => ({
  id: draft.key,
  name: draft.name,
  size: draft.size,
  kind: draft.picture ? "image" : "file",
  mimeType: draft.type,
  previewKind: "none",
  previewUrl: null,
});

/** A file still uploading or failed, as openbot's upload chip (fetch reports no progress: a spinner). */
const uploadChip = (draft: DraftFile): ComposerUploadFile => ({
  key: draft.key,
  uploadId: draft.key,
  name: draft.name,
  size: draft.size,
  sent: null,
  error: draft.phase === "failed" ? (draft.error ?? "") : null,
});

/** What the composer reads of the chat, so a test gives it no more. */
type ComposerChat = Pick<Chat, "locale" | "state" | "refresh"> &
  Partial<Pick<Chat, "refreshBots">> & {
    api: Pick<Chat["api"], "upload"> & Partial<Pick<Chat["api"], "setSpaceModel" | "setMainModel">>;
    loader: Pick<Chat["loader"], "send" | "stop">;
  };

export function Composer(props: { chat: ComposerChat; conv: string; running: boolean }) {
  const { t } = useText();
  // The draft a reload after an expired token kept for this room, taken once as the composer mounts.
  const [draft, setDraft] = createSignal(untrack(() => takeDraft(props.conv)) ?? "");
  const [files, setFiles] = createSignal<DraftFile[]>([]);
  const [sending, setSending] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);
  /** The model chip's last outcome worth saying (k-webui-uxfix-1). */
  const [modelNotice, setModelNotice] = createSignal<ModelNotice>(null);
  /** True once a route said the page token expired: only a reload recovers, so the notice offers it. */
  const [expired, setExpired] = createSignal(false);
  const tokenExpired = () => {
    saveDraft(props.conv, draft());
    setExpired(true);
  };
  /** The bytes of each added file, kept for a retry; not state, nothing renders them. */
  const bytes = new Map<string, File>();
  let picker: HTMLInputElement | undefined;
  let nextKey = 0;
  let live = true;
  onCleanup(() => {
    live = false;
  });

  const thread = () => props.chat.state().threads?.find((each) => each.conv === props.conv);
  /** The space's bots, read from the list (k-bot-1); none for a thread the list does not hold. */
  const members = (): string[] => thread()?.members ?? [];
  const agents = () => pickerAgents(members(), props.chat.locale, props.chat.state().bots?.bots);

  /** Who the draft's chips name, and no other record of it (evo-a1). */
  const recipients = createMemo(() => addressed(draft(), members()));
  /** The names the last `not_member` refusal gave, until their chips are gone. */
  const [refused, setRefused] = createSignal<readonly string[]>([]);
  const invalid = () => invalidPicks(recipients().to, members(), refused());
  const nameOf = (identity: string) => (identity === BUTLER ? ourText(props.chat.locale, "member.butler") : identity);
  const edit = (value: string) => {
    setDraft(value);
    const picked = addressed(value, members()).to;
    setRefused((current) => current.filter((name) => picked.includes(name)));
  };

  /** The bot the hash preselects for this room; another room's hash names none here. */
  const preselectedHere = (): string | null => {
    const hash = readHash();
    return convOfHash(hash) === props.conv ? preselectedBotOfHash(hash) : null;
  };
  const [preselected, setPreselected] = createSignal<string | null>(untrack(preselectedHere));
  // Syncs with the address: a later `?to=` for the open room, which mounts no new composer.
  onCleanup(subscribeHash(() => setPreselected(preselectedHere())));
  // Syncs with the address: once the space's members are read, the preselection is taken and removed.
  createEffect(
    () => {
      const name = preselected();
      const space = thread();
      return name === null || space === undefined ? null : { name, member: space.members.includes(name) };
    },
    (pick) => {
      if (pick === null) return;
      dropPreselected();
      setPreselected(null);
      if (pick.member) setDraft((current) => withPicked(current, pick.name));
      else setNotice(ourText(props.chat.locale, "composer.notHere", { name: pick.name }));
    },
  );

  const update = (key: string, change: Partial<DraftFile>) =>
    setFiles((current) => current.map((file) => (file.key === key ? { ...file, ...change } : file)));

  /** Uploads one added file; an answer after the room closed or the file was removed writes nothing. */
  const upload = (key: string) => {
    const file = bytes.get(key);
    if (file === undefined) return;
    update(key, { phase: "uploading", error: null });
    props.chat.api.upload(props.conv, file).then(
      (answer) => {
        if (live) update(key, { phase: "done", line: answer.line, picture: answer.kind === "picture" });
      },
      (error) => {
        if (!live) return;
        update(key, { phase: "failed", error: reasonOf(error) });
        if (isTokenExpired(error)) tokenExpired();
      },
    );
  };

  const add = (added: readonly File[]) => {
    if (added.length === 0) return;
    const { admitted, refused } = admitFiles(files(), added);
    setNotice(refused > 0 ? ourText(props.chat.locale, "composer.pictures", { max: MAX_PICTURES, n: refused }) : null);
    const drafts = admitted.map((file): DraftFile => {
      const key = `file-${++nextKey}`;
      bytes.set(key, file);
      return {
        key,
        name: file.name,
        size: file.size,
        type: file.type,
        picture: isPicture(file),
        phase: "uploading",
        error: null,
        line: null,
      };
    });
    setFiles((current) => [...current, ...drafts]);
    for (const each of drafts) upload(each.key);
  };

  const remove = (key: string) => {
    bytes.delete(key);
    setFiles((current) => current.filter((file) => file.key !== key));
  };

  const submit = () => {
    if (sending() || !canSend(draft(), files()) || invalid().length > 0) return;
    const picked = recipients();
    const text = sentText(picked.text, files());
    const count = [...text].length;
    if (count > MAX_CHARS) {
      setNotice(ourText(props.chat.locale, "composer.tooLong", { max: MAX_CHARS, count }));
      return;
    }
    setSending(true);
    setNotice(null);
    props.chat.loader
      .send(props.conv, text, picked.to)
      .then(
        () => {
          clearDraft(props.conv);
          setDraft("");
          setFiles([]);
          bytes.clear();
        },
        (error) => {
          if (isTokenExpired(error)) {
            tokenExpired();
            return;
          }
          if (!(error instanceof NotMember)) {
            setNotice(ourText(props.chat.locale, "composer.failed", { reason: reasonOf(error) }));
            return;
          }
          setRefused(error.names);
          props.chat.refresh();
          setNotice(ourText(props.chat.locale, "composer.notMember", { names: error.names.join(", ") }));
        },
      )
      .finally(() => setSending(false));
  };
  const stop = () => {
    props.chat.loader
      .stop(props.conv)
      .catch((error) =>
        isTokenExpired(error)
          ? tokenExpired()
          : setNotice(ourText(props.chat.locale, "composer.stopFailed", { reason: reasonOf(error) })),
      );
  };
  const placeholder = () => ourText(props.chat.locale, "composer.placeholder", { name: thread()?.name ?? "" });
  const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") === true;

  return (
    <div class="composer-wrap">
      <p class="webui-recipients">
        <Show when={recipients().to.length > 0} fallback={ourText(props.chat.locale, "recipients.butler")}>
          {ourText(props.chat.locale, "recipients.to")}{" "}
          <For each={recipients().to}>
            {(identity, index) => (
              <>
                {index() === 0 ? "" : ourText(props.chat.locale, "bot.spaceSeparator")}
                <Show when={invalid().includes(identity)} fallback={<span dir="auto">{nameOf(identity)}</span>}>
                  <span class="webui-recipient-invalid" dir="auto">
                    {ourText(props.chat.locale, "recipients.invalid", { name: identity })}
                  </span>
                </Show>
              </>
            )}
          </For>
          {" · "}
          {ourText(props.chat.locale, "recipients.visible", { space: thread()?.name ?? "" })}
        </Show>
      </p>
      <div class="composer-stack">
        <Show
          when={expired()}
          fallback={<Show when={notice()}>{(text) => <ComposerNotice tone="danger" body={text()} />}</Show>}
        >
          <ComposerNotice
            tone="warning"
            body={ourText(props.chat.locale, "composer.expired")}
            actionLabel={ourText(props.chat.locale, "composer.reload")}
            onAction={() => window.location.reload()}
          />
        </Show>
        <Show when={expired() ? null : modelNotice()}>
          {(shown) => <ComposerNotice tone={shown().tone} body={shown().text} />}
        </Show>
      </div>
      <form
        class="composer"
        data-has-attachments={files().length > 0 ? "" : undefined}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onDragOver={(event) => {
          if (carriesFiles(event)) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!carriesFiles(event)) return;
          event.preventDefault();
          add([...(event.dataTransfer?.files ?? [])]);
        }}
      >
        <ComposerAttachmentRow
          attachments={files()
            .filter((file) => file.phase === "done")
            .map(draftAttachment)}
          uploads={files()
            .filter((file) => file.phase !== "done")
            .map(uploadChip)}
          removeDisabled={sending()}
          onRemove={(attachment) => remove(attachment.id)}
          onRemoveUpload={remove}
          onRetryUpload={upload}
        />
        <div class="composer-input-label">
          <ComposerEditor
            agentId={props.conv}
            agents={agents()}
            everyoneMention={agents().length > 1}
            value={draft()}
            placeholder={placeholder()}
            ariaLabel={placeholder()}
            disabled={false}
            onValueChange={edit}
            onSubmit={submit}
            onPasteFiles={(pasted) => {
              add(pasted);
              return undefined;
            }}
          />
        </div>
        <div class="composer-toolbar">
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            tabindex={-1}
            onChange={(event) => {
              add([...(event.currentTarget.files ?? [])]);
              event.currentTarget.value = "";
            }}
          />
          <IconButton
            class="composer-button"
            variant="ghost"
            size="icon"
            label={ourText(props.chat.locale, "composer.attach")}
            disabled={sending()}
            onClick={() => picker?.click()}
          >
            <Paperclip size={20} aria-hidden="true" />
          </IconButton>
          <ModelChip chat={props.chat} conv={props.conv} onNotice={setModelNotice} onExpired={tokenExpired} />
          <div class="composer-primary-actions">
            <ComposerSendControl
              stop={props.running}
              onStop={stop}
              label={t("composer.send.message")}
              disabled={sending() || !canSend(draft(), files()) || invalid().length > 0}
              busy={sending()}
            />
          </div>
        </div>
      </form>
    </div>
  );
}
