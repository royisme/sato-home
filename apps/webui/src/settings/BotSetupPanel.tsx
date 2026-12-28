// Own bot setup panel (k-webui-own): the create/edit form for a bot, rendered in place — name and
// instructions fields, caller-supplied extra fields (avatar, model, thinking, spaces, alerts), and
// a footer whose submit is guarded by `canSubmitBotSetup`.
//
// Callers: `BotForm.tsx` fills the extra fields through `children` and owns the save itself.
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { Button, Field, INPUT_LIMITS, Input, instructionsTooLong, Textarea } from "../ui";

export type BotSetupPanelProps = {
  mode: "create" | "edit";
  title: string;
  name: string;
  purpose: string;
  nameLabel?: string;
  purposeLabel?: string;
  purposeHint?: string;
  submitLabel: string;
  submittingLabel: string;
  cancelLabel?: string;
  submitting?: boolean;
  error?: string | null;
  onNameChange: (name: string) => void;
  onPurposeChange: (purpose: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  /** The avatar's setup, beside the name. */
  avatar?: JSX.Element;
  children?: JSX.Element;
};

/**
 * Submit guard: never while submitting or over the instructions cap; a create needs a name, an
 * edit keeps the stored name when the field is cleared.
 */
export function canSubmitBotSetup(
  mode: "create" | "edit",
  name: string,
  purpose: string,
  submitting: boolean,
): boolean {
  if (submitting) return false;
  if (instructionsTooLong(purpose)) return false;
  if (mode === "create" && name.trim() === "") return false;
  return true;
}

export function BotSetupPanel(props: BotSetupPanelProps) {
  const submitting = () => props.submitting === true;
  const canSubmit = () => canSubmitBotSetup(props.mode, props.name, props.purpose, submitting());
  const overLimit = () => instructionsTooLong(props.purpose);
  return (
    <form
      class="ha-bot-setup"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit()) props.onSubmit();
      }}
    >
      <header class="ha-bot-setup-header">
        <h2 class="ha-bot-setup-title">{props.title}</h2>
      </header>
      <Show when={props.error}>
        {(message) => (
          <p class="ha-bot-setup-error" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <div class="ha-bot-setup-fields">
        <div class="ha-bot-identity">
          {/* A bot's name is immutable once created, so the field only shows on create. */}
          <Show when={props.mode === "create"}>
            <Field label={props.nameLabel ?? "Name"}>
              <Input
                value={props.name}
                onValueChange={props.onNameChange}
                autocomplete="off"
                spellcheck={false}
                disabled={submitting()}
                aria-label={props.nameLabel ?? "Name"}
              />
            </Field>
          </Show>
          {props.avatar}
        </div>
        <Field label={props.purposeLabel ?? "Instructions"} description={props.purposeHint}>
          <Textarea
            value={props.purpose}
            onValueChange={props.onPurposeChange}
            rows={6}
            disabled={submitting()}
            aria-label={props.purposeLabel ?? "Instructions"}
          />
        </Field>
        <p class="ha-bot-setup-count" data-over={overLimit() ? "true" : undefined} aria-hidden="true">
          {props.purpose.length.toLocaleString("en-US")} / {INPUT_LIMITS.agentDescription.toLocaleString("en-US")}
        </p>
        {props.children}
      </div>
      <footer class="ha-bot-setup-footer">
        <Show when={props.cancelLabel !== undefined}>
          <Button type="button" variant="ghost" disabled={submitting()} onClick={() => props.onCancel()}>
            {props.cancelLabel}
          </Button>
        </Show>
        <Button
          type="submit"
          variant="default"
          disabled={!canSubmit()}
          loading={submitting()}
          loadingLabel={props.submittingLabel}
        >
          {submitting() ? props.submittingLabel : props.submitLabel}
        </Button>
      </footer>
    </form>
  );
}
