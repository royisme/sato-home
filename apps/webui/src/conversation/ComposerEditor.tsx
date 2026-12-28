// The composer's text field (k-webui-own-3): a textarea that grows with its text, sends on Enter, hands
// pasted files to the caller and offers the room's agents after an `@`. A picked agent goes into the
// draft as its chat tag (`@[name](agent:id)`), which is the text the caller keeps and sends.
//
// Callers: `Composer.tsx`.
import { createEffect, createMemo, createSignal, createUniqueId, For, flush, Show } from "solid-js";
import { type AgentProfile, serializeChatTagReference, useText } from "../ui";

/** The tallest the field grows, in CSS pixels; after that it scrolls. */
const MAX_HEIGHT = 220;

export type MentionQuery = { start: number; query: string };

export type MentionOption =
  | { kind: "everyone" }
  | { kind: "agent"; agent: Pick<AgentProfile, "id" | "name" | "title"> };

/**
 * The `@` word that ends at the cursor, or null. The `@` starts the text or follows white space, so an email address
 * opens nothing, and a finished tag (`@[name](...)`) is not a query.
 */
export function activeMentionQuery(value: string, cursor: number): MentionQuery | null {
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(value.slice(0, cursor));
  const query = match?.[1];
  if (query === undefined || query.startsWith("[")) return null;
  return { start: cursor - query.length - 1, query };
}

/** Puts the picked option in place of the query, with one space after it, and says where the cursor goes. */
export function applyMentionSelection(
  value: string,
  cursor: number,
  query: MentionQuery,
  option: MentionOption,
): { value: string; cursor: number } {
  const picked =
    option.kind === "everyone" ? "@everyone" : serializeChatTagReference("agent", option.agent.name, option.agent.id);
  const before = `${value.slice(0, query.start)}${picked} `;
  return { value: before + value.slice(cursor).replace(/^ /, ""), cursor: before.length };
}

/** The options whose name holds the query, the names that start with it first. */
export function mentionOptions(
  agents: readonly AgentProfile[],
  query: string,
  everyone: string | null,
): MentionOption[] {
  const wanted = query.toLowerCase();
  const rank = (name: string) => name.toLowerCase().indexOf(wanted);
  const found = agents
    .filter((agent) => rank(agent.name) >= 0)
    .sort((a, b) => Number(rank(a.name) > 0) - Number(rank(b.name) > 0))
    .map((agent): MentionOption => ({ kind: "agent", agent }));
  const all = everyone !== null && ["everyone", everyone.toLowerCase()].some((name) => name.startsWith(wanted));
  return all ? [{ kind: "everyone" }, ...found] : found;
}

export type ComposerEditorProps = {
  /** The room's address: another room starts with its picker closed. */
  agentId: string;
  agents: readonly AgentProfile[];
  everyoneMention?: boolean;
  value: string;
  placeholder: string;
  ariaLabel: string;
  disabled?: boolean;
  onValueChange: (value: string) => void;
  onSubmit: () => void;
  onPasteFiles?: (files: File[]) => void;
};

export function ComposerEditor(props: ComposerEditorProps) {
  const { t } = useText();
  const listId = createUniqueId();
  let field: HTMLTextAreaElement | undefined;
  const [cursor, setCursor] = createSignal(0);
  const [focused, setFocused] = createSignal(false);
  const [active, setActive] = createSignal(0);
  /** The room and the `@` that Escape closed the picker on; another `@` opens it again. */
  const [dismissed, setDismissed] = createSignal<string | null>(null);

  const query = createMemo(() => activeMentionQuery(props.value, cursor()));
  const place = (start: number) => `${props.agentId}:${start}`;
  const options = createMemo<MentionOption[]>(() => {
    const now = query();
    if (now === null || !focused() || props.disabled === true || props.agents.length === 0) return [];
    if (dismissed() === place(now.start)) return [];
    return mentionOptions(props.agents, now.query, props.everyoneMention === true ? t("composer.everyone") : null);
  });
  const open = () => options().length > 0;
  /** The list can get shorter under the marked row. */
  const marked = () => Math.min(active(), options().length - 1);
  const optionId = (index: number) => `${listId}-${index}`;

  // Syncs the field's height with its text: a textarea does not grow by itself.
  createEffect(
    () => props.value,
    () => {
      if (field === undefined) return;
      field.style.height = "auto";
      const height = field.scrollHeight;
      field.style.height = `${Math.min(height, MAX_HEIGHT)}px`;
      field.style.overflowY = height > MAX_HEIGHT ? "auto" : "hidden";
    },
  );
  // Syncs the list's scroll with the marked row, which the arrow keys can move out of view.
  createEffect(
    () => (open() ? optionId(marked()) : null),
    (id) => {
      if (id !== null) document.getElementById(id)?.scrollIntoView({ block: "nearest" });
    },
  );

  const readCursor = (element: HTMLTextAreaElement) => {
    setCursor(element.selectionStart);
  };
  const input = (element: HTMLTextAreaElement) => {
    readCursor(element);
    setActive(0);
    if (activeMentionQuery(element.value, element.selectionStart) === null) setDismissed(null);
    props.onValueChange(element.value);
  };
  const pick = (option: MentionOption) => {
    const element = field;
    const now = query();
    if (element === undefined || now === null) return;
    const next = applyMentionSelection(props.value, cursor(), now, option);
    props.onValueChange(next.value);
    // The new text has to be in the field before the cursor can go behind the tag.
    flush();
    element.focus();
    element.setSelectionRange(next.cursor, next.cursor);
    setCursor(next.cursor);
    setActive(0);
  };
  /** True when the key was the picker's. */
  const pickerKey = (event: KeyboardEvent): boolean => {
    const now = query();
    if (!open() || now === null || event.ctrlKey || event.metaKey || event.altKey) return false;
    const count = options().length;
    if (event.key === "ArrowDown") setActive((marked() + 1) % count);
    else if (event.key === "ArrowUp") setActive((marked() + count - 1) % count);
    else if (event.key === "Escape") setDismissed(place(now.start));
    else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
      const option = options()[marked()];
      if (option !== undefined) pick(option);
    } else return false;
    return true;
  };
  const keyDown = (event: KeyboardEvent) => {
    // While an input method composes, every key is its own. Safari ends the composition before the Enter that
    // confirmed it, and marks that Enter only with 229.
    if (event.isComposing || event.keyCode === 229) return;
    if (pickerKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    props.onSubmit();
  };
  const paste = (event: ClipboardEvent) => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length === 0 || props.onPasteFiles === undefined) return;
    event.preventDefault();
    props.onPasteFiles(files);
  };

  return (
    <div class="composer-editor">
      <Show when={open()}>
        <div class="mention-picker" id={listId} role="listbox" aria-label={t("composer.mention")}>
          <For each={options()} keyed={false}>
            {(option, index) => (
              <button
                type="button"
                class="mention-option"
                id={optionId(index)}
                role="option"
                tabindex={-1}
                aria-selected={marked() === index ? "true" : "false"}
                // A press must not take the focus, and with it the cursor, from the field.
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActive(index)}
                onClick={() => pick(option())}
              >
                <MentionLabel option={option()} everyone={t("composer.everyone")} />
              </button>
            )}
          </For>
        </div>
      </Show>
      <textarea
        ref={field}
        class="composer-textarea"
        rows={1}
        dir="auto"
        value={props.value}
        placeholder={props.placeholder}
        disabled={props.disabled}
        aria-label={props.ariaLabel}
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-controls={open() ? listId : undefined}
        aria-activedescendant={open() ? optionId(marked()) : undefined}
        onInput={(event) => input(event.currentTarget)}
        onKeyDown={keyDown}
        onKeyUp={(event) => readCursor(event.currentTarget)}
        onClick={(event) => readCursor(event.currentTarget)}
        onFocus={(event) => {
          readCursor(event.currentTarget);
          setFocused(true);
        }}
        onBlur={() => setFocused(false)}
        onPaste={paste}
      />
    </div>
  );
}

function MentionLabel(props: { option: MentionOption; everyone: string }) {
  const agent = () => (props.option.kind === "agent" ? props.option.agent : null);
  return (
    <>
      <span class="mention-option-name" dir="auto">
        {agent()?.name ?? props.everyone}
      </span>
      <span class="mention-option-detail" dir="auto">
        {agent()?.title ?? "@everyone"}
      </span>
    </>
  );
}
