// The bot form (k-botform-1, k-avatar-1, k-webui-own-2): renders directly on homeAgent's own
// `BotSetupPanel` and `ui/` primitives with no DOM `querySelector` or `<Portal>` injection.
// Writes through `botSave.ts` with optimistic versions (showing `bot.stale` + Reload on `Stale`),
// syncs the chosen 2.5D avatar via `/api/bots/<name>/avatar`, and offers space entries after save.
// (k-webui-workdesk-1) An existing bot's form also offers Duplicate (the form turns into a create form with the
// bot's model, thinking and text) and New space with bot (an inline name field; the space is created, the bot
// joins it, and its room opens with the bot preselected).
//
// Callers: `App.tsx`, in the room pane while `Chat.botForm` names a form.
import { createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { Chat } from "./App";
import { type BotsList, Stale } from "./api";
import { AvatarMakerDialog } from "./avatar/AvatarMakerDialog";
import { type AvatarChoice, AvatarPicker } from "./avatar/AvatarPicker";
import { deleteBotAvatar, getBotAvatar, saveBotAvatar } from "./avatar/api";
import type { BotAvatarConfig } from "./avatar/types";
import {
  type BotChoice,
  choiceOf,
  entriesOf,
  joinSpace,
  type Known,
  knownOf,
  reloaded,
  type SaveResult,
  saveBot,
} from "./botSave";
import { reasonOf } from "./chatStore";
import { levelText, modelLines } from "./ModelsPage";
import { openRoomHash } from "./route";
import { BotSetupPanel } from "./settings/BotSetupPanel";
import { ourText, type TextKey } from "./text";
import {
  Button,
  Checkbox,
  Field,
  INPUT_LIMITS,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemTitle,
  Label,
  Textarea,
  useText,
  ValuePicker,
} from "./ui";

/** A list's choices with the bot's own value first when the list lacks it, so a save keeps it. */
const withOwn = (choices: readonly string[], own: string): string[] =>
  own === "" || choices.includes(own) ? [...choices] : [own, ...choices];

/** A space name for a bot's own space: its name, or with " 2", " 3", … when a space already has it. */
export function proposedSpaceName(bot: string, taken: readonly string[]): string {
  const used = new Set(taken);
  if (!used.has(bot)) return bot;
  let n = 2;
  while (used.has(`${bot} ${n}`)) n += 1;
  return `${bot} ${n}`;
}

export function BotForm(props: { chat: Chat; name: string | null; onClose: () => void }) {
  const { t } = useText();
  const text = (key: TextKey, values?: Record<string, string | number>) => ourText(props.chat.locale, key, values);
  const opening = untrack(() => props.chat.state().bots) ?? { bots: [], spaces: [], models: [], thinking: [] };
  const openedOn = untrack(() => props.name);
  const openingBot = openedOn === null ? undefined : opening.bots.find((each) => each.name === openedOn);
  const [known, setKnown] = createSignal<Known>(knownOf(openingBot, opening));
  const [options, setOptions] = createSignal<Pick<BotsList, "models" | "thinking">>(opening);
  const [choice, setChoice] = createSignal<BotChoice>(untrack(() => choiceOf(known())));
  // A saved picture is only its version until it is read below; the preview shows the letter meanwhile.
  const [avatarChoice, setAvatarChoice] = createSignal<AvatarChoice>(openingBot?.avatar ?? null);
  const [avatarDirty, setAvatarDirty] = createSignal(false);
  const [makerOpen, setMakerOpen] = createSignal(false);
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [stale, setStale] = createSignal<string | null>(null);
  const [saved, setSaved] = createSignal(false);
  /** The inline new-space field's name while it is open, else null. */
  const [quickSpace, setQuickSpace] = createSignal<string | null>(null);
  let alive = true;

  onCleanup(() => {
    alive = false;
  });

  if (openedOn !== null && openingBot?.avatar?.kind === "pack") {
    void getBotAvatar(openedOn)
      .then((loaded) => {
        if (alive && !avatarDirty() && loaded !== null) setAvatarChoice(loaded);
      })
      .catch(() => undefined);
  }

  const editing = () => known().bot !== null;
  const avatarSeed = () => `bot:${(known().bot?.name ?? choice().name.trim()) || "new"}`;
  const update = (change: Partial<BotChoice>) => {
    setSaved(false);
    setChoice((current) => ({ ...current, ...change }));
  };
  const changeAvatar = (next: BotAvatarConfig | null) => {
    setAvatarChoice(next);
    setAvatarDirty(true);
    setSaved(false);
  };
  const entries = () => entriesOf(known());
  const enter = (conv: string) => {
    const name = known().bot?.name;
    props.onClose();
    openRoomHash(conv, { to: name });
  };

  const failure = (result: Extract<SaveResult, { ok: false }>): string => {
    const reason = reasonOf(result.error);
    return result.step.kind === "bot"
      ? text("bot.failed.bot", { reason })
      : text("bot.failed.space", { space: result.step.name, reason });
  };

  async function save(): Promise<void> {
    if (submitting()) return;
    setSubmitting(true);
    setSaved(false);
    setError(null);
    const result = await saveBot(props.chat.api, known(), choice());
    if (!alive) return;
    setKnown(result.known);
    let avatarError: unknown = null;
    if (result.ok && avatarDirty() && result.known.bot !== null) {
      const botName = result.known.bot.name;
      try {
        const nextAvatar = avatarChoice();
        if (nextAvatar === null) await deleteBotAvatar(botName);
        else if (nextAvatar.kind === "bloub" || "pack" in nextAvatar) await saveBotAvatar(botName, nextAvatar);
        if (alive) setAvatarDirty(false);
      } catch (caught) {
        avatarError = caught;
      }
    }
    await props.chat.refreshBots();
    if (!alive) return;
    setSubmitting(false);
    if (avatarError !== null) {
      setError(text("bot.failed.avatar", { reason: reasonOf(avatarError) }));
      return;
    }
    if (result.ok) {
      setSaved(true);
      return;
    }
    if (result.error instanceof Stale) {
      setStale(choice().text);
      return;
    }
    setError(failure(result));
  }

  /** Turns the form into a create form that starts from this bot's model, thinking and text. */
  function duplicate(): void {
    const current = choice();
    setKnown({ bot: null, spaces: known().spaces });
    setChoice({ name: "", model: current.model, thinking: current.thinking, text: current.text, spaces: [] });
    if (avatarChoice() !== null) setAvatarDirty(true);
    setSaved(false);
    setError(null);
    setStale(null);
    setQuickSpace(null);
  }

  function openQuickSpace(): void {
    const bot = known().bot;
    if (bot === null) return;
    const taken = (props.chat.state().threads ?? []).map((thread) => thread.name);
    setQuickSpace(proposedSpaceName(bot.name, [...taken, ...known().spaces.map((space) => space.name)]));
  }

  /** Creates the space, puts this bot in it, and opens its room with the bot preselected. */
  async function createWithBot(): Promise<void> {
    const bot = known().bot;
    const name = (quickSpace() ?? "").trim();
    if (bot === null || name === "" || submitting()) return;
    setSubmitting(true);
    setError(null);
    try {
      const conv = await props.chat.api.createSpace(name);
      await joinSpace(props.chat.api, conv, bot.name);
      await props.chat.refreshBots();
      if (!alive) return;
      props.onClose();
      openRoomHash(conv, { to: bot.name });
    } catch (failure) {
      // A space made before its join failed is read now, so the list shows it.
      await props.chat.refreshBots();
      if (alive) setError(failure instanceof Stale ? text("bot.stale") : reasonOf(failure));
    } finally {
      if (alive) setSubmitting(false);
    }
  }

  async function reload(): Promise<void> {
    setSubmitting(true);
    setError(null);
    let fresh: BotsList;
    try {
      fresh = await props.chat.api.listBots();
    } catch (failed) {
      if (!alive) return;
      setSubmitting(false);
      setError(reasonOf(failed));
      return;
    }
    if (!alive) return;
    void props.chat.refreshBots();
    setSubmitting(false);
    const next = reloaded(known(), fresh);
    setKnown(next);
    setOptions(fresh);
    const name = next.bot?.name;
    if (name !== undefined && fresh.bots.some((each) => each.name === name)) setChoice(choiceOf(next));
    setStale(null);
  }

  const models = () => withOwn(options().models, known().bot?.model ?? "");
  const levels = () => withOwn(options().thinking, known().bot?.thinking ?? "");
  const checked = (conv: string) => choice().spaces.includes(conv);
  const toggle = (conv: string, on: boolean) =>
    update({ spaces: on ? [...choice().spaces, conv] : choice().spaces.filter((each) => each !== conv) });
  const capText = () =>
    text("bot.cap", {
      max: INPUT_LIMITS.agentDescription.toLocaleString(props.chat.locale === "zh" ? "zh-CN" : "en-US"),
    });

  return (
    <div class="webui-botform" data-mode={editing() ? "edit" : "create"}>
      <BotSetupPanel
        mode={editing() ? "edit" : "create"}
        title={known().bot?.name ?? t("bot.create.title")}
        name={choice().name}
        purpose={choice().text}
        nameLabel={t("bot.name")}
        purposeLabel={t("bot.purpose")}
        purposeHint={capText()}
        submitLabel={editing() ? text("bot.save") : t("bot.create.submit")}
        submittingLabel={editing() ? text("bot.saving") : t("bot.create.submitting")}
        cancelLabel={t("common.cancel")}
        submitting={submitting()}
        error={error()}
        onNameChange={(name) => update({ name })}
        onPurposeChange={(purpose) => update({ text: purpose })}
        onSubmit={() => void save()}
        onCancel={props.onClose}
        avatar={
          <AvatarPicker
            seed={avatarSeed()}
            name={known().bot?.name ?? choice().name}
            locale={props.chat.locale}
            value={avatarChoice()}
            disabled={submitting()}
            onChange={changeAvatar}
            onOpenMaker={() => setMakerOpen(true)}
          />
        }
      >
        <ItemGroup class="webui-bot-picks">
          <Item>
            <ItemContent>
              <ItemTitle>{text("bot.model")}</ItemTitle>
            </ItemContent>
            <ItemActions>
              <ValuePicker
                class="settings-value"
                label={text("bot.model")}
                value={choice().model}
                options={["", ...models()]}
                text={(model) => (model === "" ? text("bot.model.default") : model)}
                lines={(model) => (model === "" ? { name: text("bot.model.default") } : modelLines(model))}
                disabled={submitting()}
                onPick={(model) => update({ model })}
              />
            </ItemActions>
          </Item>
          <Item>
            <ItemContent>
              <ItemTitle>{text("bot.thinking")}</ItemTitle>
            </ItemContent>
            <ItemActions>
              <ValuePicker
                class="settings-value"
                label={text("bot.thinking")}
                value={choice().thinking}
                options={["", ...levels()]}
                text={(level) => (level === "" ? text("bot.thinking.default") : levelText(props.chat.locale, level))}
                disabled={submitting()}
                onPick={(thinking) => update({ thinking })}
              />
            </ItemActions>
          </Item>
        </ItemGroup>
        <Show when={known().spaces.length > 0}>
          <fieldset class="webui-bot-spaces" disabled={submitting()}>
            <legend class="ui-label">{text("bot.spaces")}</legend>
            <For each={known().spaces} keyed={(space) => space.conv}>
              {(space) => (
                <Label class="webui-bot-space">
                  <Checkbox
                    checked={checked(space().conv)}
                    onChange={(event) => toggle(space().conv, event.currentTarget.checked)}
                  />
                  <span>{space().name}</span>
                </Label>
              )}
            </For>
          </fieldset>
        </Show>
        <Show when={editing()}>
          <div class="webui-bot-workbench">
            <Button type="button" variant="outline" size="sm" disabled={submitting()} onClick={duplicate}>
              {text("bot.duplicate")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={submitting() || quickSpace() !== null}
              onClick={openQuickSpace}
            >
              {text("bot.newSpace")}
            </Button>
          </div>
          <Show when={quickSpace() !== null}>
            <div class="webui-bot-quickspace">
              <Field label={text("bot.newSpace.name")}>
                <Input value={quickSpace() ?? ""} onValueChange={(value) => setQuickSpace(value)} autocomplete="off" />
              </Field>
              <div class="webui-bot-quickspace-actions">
                <Button
                  type="button"
                  size="sm"
                  disabled={submitting() || (quickSpace() ?? "").trim() === ""}
                  onClick={() => void createWithBot()}
                >
                  {submitting() ? text("bot.newSpace.pending") : text("bot.newSpace.create")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={submitting()}
                  onClick={() => setQuickSpace(null)}
                >
                  {t("common.cancel")}
                </Button>
              </div>
            </div>
          </Show>
        </Show>
        <Show when={stale()}>
          {(typed) => (
            <div class="webui-bot-stale">
              <p class="ui-field-error" role="alert">
                {text("bot.stale")}
              </p>
              <Button type="button" variant="outline" size="sm" disabled={submitting()} onClick={() => void reload()}>
                {text("bot.reload")}
              </Button>
              <Field label={text("bot.typed")}>
                <Textarea value={typed()} rows={3} readonly />
              </Field>
            </div>
          )}
        </Show>
        <Show when={saved()}>
          <div class="webui-bot-saved">
            <span role="status">{text("bot.saved")}</span>
            <For each={entries()} keyed={(space) => space.conv}>
              {(space) => (
                <Button
                  type="button"
                  variant={entries().length === 1 ? "default" : "outline"}
                  size="sm"
                  disabled={submitting()}
                  onClick={() => enter(space().conv)}
                >
                  {text("bot.enter", { space: space().name })}
                </Button>
              )}
            </For>
          </div>
        </Show>
      </BotSetupPanel>
      <AvatarMakerDialog
        open={makerOpen()}
        seed={avatarSeed()}
        locale={props.chat.locale}
        onClose={() => setMakerOpen(false)}
        onApply={(pack) => {
          changeAvatar({ kind: "pack", pack });
          setMakerOpen(false);
        }}
      />
    </div>
  );
}
