// Avatar setup in the bot form (k-avatar-1, k-webui-avatar-1): the avatar beside the name with Change avatar,
// Random and Reset, and in place under them a panel with the figure's shape, colour, finish and face at rest,
// then Custom / Import for the owner's own picture. Exactly one of figure or picture is chosen; a pick only
// tells the form, which saves it.
//
// Callers: the bot form (`BotForm.tsx`) via `value`/`onChange`.
import { COLORS, EXPRESSIONS, SHAPES } from "@meowsora/bloub-core";
import { MATERIALS } from "@meowsora/bloub-core/player";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, createUniqueId, For, Show, untrack } from "solid-js";
import { type Locale, ourText, type TextKey } from "../text";
import { Button, ChevronDown } from "../ui";
import { BotAvatar } from "./BotAvatar";
import { lookForSeed } from "./look";
import type { AvatarPack, BloubAvatar, BloubLook, BotAvatarConfig, BotAvatarSummary } from "./types";

/** What the form holds: a whole choice, or a saved picture it has only the version of so far. */
export type AvatarChoice = BotAvatarConfig | BotAvatarSummary | null;

/** The figure a tile, Random or the colour field gives: `base` with `change`. An own picture is left. */
export const figureChoice = (base: BloubLook, change: Partial<BloubLook>): BloubAvatar => ({
  kind: "bloub",
  shape: change.shape ?? base.shape,
  color: change.color ?? base.color,
  material: change.material ?? base.material,
  expression: change.expression ?? base.expression,
});

/** The picture the form can go back to: the chosen one, else the one chosen before. */
export const rememberedPicture = (value: AvatarChoice, previous: AvatarPack | null): AvatarPack | null =>
  value?.kind === "pack" && "pack" in value ? value.pack : previous;

/** A random entry of a list that is not empty. */
const anyOf = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)];

// Mirrors the gateway boundary in bot-avatar-schema.ts so an invalid pack fails here, inline,
// instead of on save with HTTP 400.
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const LAYER_DATA_URL = /^data:image\/(?:webp|png);base64,[A-Za-z0-9+/=]+$/;

const isValidLayerUrl = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && LAYER_DATA_URL.test(value);

/** The loose shape of an imported pack file before it is validated field by field. */
type ImportedPackShape = {
  format?: unknown;
  version?: unknown;
  name?: unknown;
  rig?: unknown;
  layers?: { face?: unknown; back?: unknown; hair?: unknown; eyes?: unknown; flat?: unknown };
};

const isImportedPackShape = (value: unknown): value is ImportedPackShape =>
  typeof value === "object" && value !== null && "format" in value;

const isUsableRig = (value: unknown): value is AvatarPack["rig"] => typeof value === "object" && value !== null;

/**
 * Parses and validates an imported `.avatar.json` text. Throws with the real reason on oversize
 * payloads (> 2 MB), malformed JSON, a wrong `format`, a missing `layers.face`, or any layer
 * that is not an embedded base64 PNG/WebP data URL (remote URLs, `javascript:`, other formats).
 */
export function parseImportedAvatarPack(text: string): AvatarPack {
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength > MAX_AVATAR_BYTES) {
    throw new Error(`Avatar pack is too large (${byteLength} bytes; maximum is ${MAX_AVATAR_BYTES} bytes).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new Error(`Invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (!isImportedPackShape(parsed)) {
    throw new Error("Avatar pack must be a JSON object.");
  }
  const pack = parsed;
  if (pack.format !== "bot-avatar-pack") {
    throw new Error('Not a bot-avatar-pack file (format must be "bot-avatar-pack").');
  }
  if (typeof pack.layers !== "object" || pack.layers === null) {
    throw new Error("Avatar pack is missing its image layers.");
  }
  const layers = pack.layers;
  if (typeof layers.face !== "string" || layers.face === "") {
    throw new Error("Avatar pack is missing its face layer (layers.face).");
  }
  if (!isValidLayerUrl(layers.face)) {
    throw new Error('Avatar pack layer "face" must be a base64 PNG or WebP data URL.');
  }
  for (const key of ["back", "hair", "eyes", "flat"] as const) {
    const value = layers[key];
    if (value === undefined) continue;
    if (!isValidLayerUrl(value)) {
      throw new Error(`Avatar pack layer "${key}" must be a base64 PNG or WebP data URL.`);
    }
  }
  const embedded = {
    face: layers.face,
    ...(typeof layers.back === "string" ? { back: layers.back } : {}),
    ...(typeof layers.hair === "string" ? { hair: layers.hair } : {}),
    ...(typeof layers.eyes === "string" ? { eyes: layers.eyes } : {}),
    ...(typeof layers.flat === "string" ? { flat: layers.flat } : {}),
  };
  const rig = isUsableRig(pack.rig) ? pack.rig : {};
  return {
    format: "bot-avatar-pack",
    version: typeof pack.version === "number" ? pack.version : 1,
    ...(typeof pack.name === "string" ? { name: pack.name } : {}),
    rig,
    layers: embedded,
  };
}

/** Downloads `text` as `filename` in the browser. */
function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export type AvatarPickerProps = {
  /** Chooses the figure when `value` is null. */
  seed: string;
  /** The name in the form: the preview's letter and the export's file name. */
  name: string;
  locale: Locale;
  /** Null means the figure from `seed`. */
  value: AvatarChoice;
  disabled?: boolean;
  onChange(next: BotAvatarConfig | null): void;
  onOpenMaker?(): void;
};

export function AvatarPicker(props: AvatarPickerProps) {
  const text = (key: TextKey) => ourText(props.locale, key);
  const group = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const mine = () => props.value?.kind === "pack";
  // The figure and the picture left last are kept, so each can be gone back to while the form is open.
  const [figure, setFigure] = createSignal<BloubLook>(
    untrack(() => (props.value?.kind === "bloub" ? props.value : lookForSeed(props.seed))),
  );
  const [picture, setPicture] = createSignal<AvatarPack | null>(untrack(() => rememberedPicture(props.value, null)));
  createEffect(
    () => [props.value, props.seed] as const,
    ([value, seed]) => {
      if (value?.kind === "bloub") setFigure(value);
      else if (value === null) setFigure(lookForSeed(seed));
      setPicture((previous) => rememberedPicture(value, previous));
    },
  );
  const look = (): BloubLook => {
    if (props.value?.kind === "bloub") return props.value;
    return props.value === null ? lookForSeed(props.seed) : figure();
  };

  const choose = (change: Partial<BloubLook>) => {
    setError(null);
    props.onChange(figureChoice(look(), change));
  };
  const randomize = () => choose({ shape: anyOf(SHAPES).id, color: anyOf(COLORS).id });
  const reset = () => {
    setError(null);
    props.onChange(null);
  };

  let fileInput: HTMLInputElement | undefined;
  const onImportFile = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    setError(null);
    try {
      props.onChange({ kind: "pack", pack: parseImportedAvatarPack(await file.text()) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const exportCurrent = () => {
    const value = props.value;
    if (value?.kind !== "pack" || !("pack" in value)) return;
    const safe = props.name.replace(/[^\p{L}\p{N}_-]+/gu, "-") || "bot";
    downloadText(`${safe}.avatar.json`, JSON.stringify(value.pack, null, 2));
  };

  /** A still figure on a tile. */
  const sample = (change: Partial<BloubLook>, size: number) => (
    <BotAvatar seed={props.seed} name={props.name} config={figureChoice(look(), change)} size={size} />
  );
  /** One group of tiles: native radios, so Tab enters it and the arrow keys move and choose. */
  const radios = <K extends keyof BloubLook, V extends BloubLook[K]>(
    key: K,
    title: TextKey,
    ids: readonly V[],
    nameOf: (id: V) => string,
    face: (id: V) => JSX.Element,
    extra?: JSX.Element,
  ) => (
    <fieldset class={`ha-picker-group ha-picker-${key}`} disabled={props.disabled}>
      <legend>{text(title)}</legend>
      <div class="ha-picker-tiles">
        <For each={ids}>
          {(id) => (
            <label class="ha-picker-tile">
              <input
                type="radio"
                name={`${group}-${key}`}
                class="ha-picker-input"
                aria-label={nameOf(id)}
                checked={!mine() && look()[key] === id}
                onChange={() => choose({ [key]: id })}
              />
              {face(id)}
            </label>
          )}
        </For>
        {extra}
      </div>
    </fieldset>
  );
  const custom = () => !mine() && look().color.startsWith("#");

  return (
    <section class="ha-picker" aria-label={text("bot.avatar")}>
      <div class="ha-picker-preview">
        <BotAvatar
          seed={props.seed}
          name={props.name}
          config={props.value ?? figureChoice(look(), {})}
          size={72}
          track="page"
          moving
          decorative={false}
          label={text("bot.avatar")}
        />
      </div>
      <div class="ha-picker-actions">
        <Button
          variant="ghost"
          size="sm"
          class="ha-picker-change"
          disabled={props.disabled}
          aria-expanded={open()}
          onClick={() => setOpen((was) => !was)}
        >
          {text("avatar.change")}
          <ChevronDown class="ha-disclosure" aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="sm" disabled={props.disabled} onClick={randomize}>
          {text("avatar.random")}
        </Button>
        <Button variant="ghost" size="sm" disabled={props.disabled} onClick={reset}>
          {text("avatar.reset")}
        </Button>
      </div>
      <Show when={open()}>
        <div class="ha-picker-panel">
          {radios(
            "shape",
            "avatar.shape",
            SHAPES.map((shape) => shape.id),
            (id) => text(`avatar.shape.${id}`),
            (id) => sample({ shape: id }, 34),
          )}
          {radios(
            "color",
            "avatar.color",
            COLORS.map((color) => color.id),
            (id) => text(`avatar.colorName.${id}`),
            (id) => (
              <span class="ha-picker-swatch" style={swatchColors(id)} aria-hidden="true" />
            ),
            <label class="ha-picker-custom" data-on={custom() ? "true" : undefined}>
              <input
                type="color"
                value={custom() ? look().color : "#888888"}
                disabled={props.disabled}
                onInput={(event) => choose({ color: `#${event.currentTarget.value.slice(1)}` })}
              />
              <span>{text("avatar.color.custom")}</span>
            </label>,
          )}
          {radios(
            "material",
            "avatar.finish",
            MATERIALS,
            (id) => text(`avatar.finish.${id}`),
            (id) => (
              <>
                {sample({ material: id }, 44)}
                <span aria-hidden="true">{text(`avatar.finish.${id}`)}</span>
              </>
            ),
          )}
          {radios(
            "expression",
            "avatar.face",
            EXPRESSIONS.map((expression) => expression.id),
            (id) => text(`avatar.face.${id}`),
            (id) => sample({ expression: id }, 32),
          )}
          <div class="ha-picker-group ha-picker-own">
            <p class="ha-picker-own-title">{text("avatar.custom")}</p>
            <div class="ha-picker-own-row">
              <Show when={picture()}>
                {(own) => (
                  <button
                    type="button"
                    class="ha-picker-tile ha-picker-mine"
                    aria-label={text("avatar.picture")}
                    aria-pressed={mine() ? "true" : "false"}
                    disabled={props.disabled}
                    onClick={() => props.onChange({ kind: "pack", pack: own() })}
                  >
                    <img src={own().layers.flat ?? own().layers.face} alt="" draggable={false} />
                  </button>
                )}
              </Show>
              <Show when={props.onOpenMaker}>
                <Button variant="outline" size="sm" disabled={props.disabled} onClick={() => props.onOpenMaker?.()}>
                  {text("avatar.make")}
                </Button>
              </Show>
              <Button variant="outline" size="sm" disabled={props.disabled} onClick={() => fileInput?.click()}>
                {text("avatar.import")}
              </Button>
              <input
                ref={(element) => {
                  fileInput = element;
                }}
                type="file"
                accept="application/json,.json"
                hidden
                onChange={(event) => void onImportFile(event.currentTarget)}
              />
              <Show when={props.value?.kind === "pack" && "pack" in props.value}>
                <Button variant="ghost" size="sm" disabled={props.disabled} onClick={exportCurrent}>
                  {text("avatar.export")}
                </Button>
              </Show>
            </div>
            <Show when={error()}>
              <p class="ha-picker-error" role="alert">
                {error()}
              </p>
            </Show>
          </div>
        </div>
      </Show>
    </section>
  );
}

/** A swatch's colour in both schemes, taken from bloub's palette; the stylesheet picks by the page's scheme. */
function swatchColors(id: string): string {
  const color = COLORS.find((each) => each.id === id);
  return color === undefined ? "" : `--light:${color.light};--dark:${color.dark}`;
}
