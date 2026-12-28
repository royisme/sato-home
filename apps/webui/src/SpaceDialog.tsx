// The dialog that adds a space by its name (k-webui-4, 7), built from openbot's `ConfirmDialog`,
// `Field` and `Input`. Add calls the spaces route (k-pagespace-1): a refusal (the name rule's 400, a
// taken name's 409, any other failure) shows its text inline and the dialog stays; on the 201 the
// list is read again, the dialog closes and the hash opens the new room. (evo-a1, row S19) Opened for
// a bot in no space, it also lists the spaces to join: a join, or a new space, writes the bot into
// `members`, reads the bots and the list again and enters the room with the bot preselected.
//
// Callers: `Sidebar.tsx`, through the sidebar scope's `onCreateAgent` and a bot row's join entry.
import { createSignal, For, onCleanup, Show } from "solid-js";
import type { Chat } from "./App";
import { Stale } from "./api";
import { joinSpace } from "./botSave";
import { reasonOf } from "./chatStore";
import { openRoomHash } from "./route";
import { ourText, type TextKey } from "./text";
import { Button, ConfirmDialog, Field, Input } from "./ui";

export function SpaceDialog(props: { chat: Chat; bot?: string; onClose: () => void }) {
  const [name, setName] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);
  let live = true;
  onCleanup(() => {
    live = false;
  });
  const text = (key: TextKey, values?: Record<string, string>) => ourText(props.chat.locale, key, values);
  /** The spaces the bot is not in yet. */
  const open = () => props.chat.state().bots?.spaces.filter((space) => !space.members.includes(props.bot ?? "")) ?? [];

  /** Enters the space `pick` gives, after writing the dialog's bot into it. */
  const enter = async (pick: () => Promise<string>): Promise<void> => {
    if (pending()) return;
    setPending(true);
    setError(null);
    const bot = props.bot;
    try {
      const conv = await pick();
      if (bot === undefined) await props.chat.loader.refreshThreads();
      else {
        await joinSpace(props.chat.api, conv, bot);
        await props.chat.refreshBots();
      }
      if (!live) return;
      props.onClose();
      if (bot !== undefined) props.chat.closeBotForm();
      openRoomHash(conv, bot === undefined ? {} : { to: bot });
    } catch (failure) {
      // A space made before its join failed is read now, so it can be joined from the list.
      if (bot !== undefined) await props.chat.refreshBots();
      if (live) setError(failure instanceof Stale ? text("bot.stale") : reasonOf(failure));
    } finally {
      if (live) setPending(false);
    }
  };
  const add = () => enter(() => props.chat.api.createSpace(name()));

  return (
    <ConfirmDialog
      open
      tone="default"
      title={props.bot === undefined ? text("space.add") : text("bot.join.title", { name: props.bot })}
      confirmLabel={text("space.add.confirm")}
      pendingLabel={text("space.add.pending")}
      pending={pending()}
      initialFocus="field"
      error={error() ?? undefined}
      onCancel={props.onClose}
      onConfirm={add}
    >
      <Show when={props.bot !== undefined && open().length > 0}>
        <div class="webui-join-list">
          <p class="ui-label">{text("bot.join.existing")}</p>
          <For each={open()} keyed={(space) => space.conv}>
            {(space) => (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending()}
                onClick={() => void enter(async () => space().conv)}
              >
                {space().name}
              </Button>
            )}
          </For>
        </div>
      </Show>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <Field label={text(props.bot === undefined ? "space.add.name" : "bot.join.new")}>
          <Input value={name()} onValueChange={setName} autocomplete="off" />
        </Field>
      </form>
    </ConfirmDialog>
  );
}
