// Lazy 2.5D avatar maker dialog (k-avatar-1): the heavy maker module is imported dynamically
// only after the dialog opens, so it stays out of the main bundle until it is needed. Steps:
// copy the image prompts, upload the two source images and build a pack, then tune and apply it.
//
// Callers: the avatar picker (`AvatarPicker.tsx`) or the bot form, via `onApply`.
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { Button, IconButton, X } from "../ui";
import { BotAvatar } from "./BotAvatar";
import type { AvatarMakerModule, AvatarPack, MakerTuneValues } from "./types";

export type AvatarMakerDialogProps = {
  open: boolean;
  seed?: string;
  locale?: "en" | "zh";
  onClose(): void;
  /** Called with the tuned pack when the owner chooses "Apply to Bot". */
  onApply?(pack: AvatarPack): void;
};

type TuneKey = keyof MakerTuneValues;

/** Slider bounds and bilingual labels for the six tune values, in display order. */
const TUNE_FIELDS: { key: TuneKey; labelEn: string; labelZh: string; min: number; max: number; step: number }[] = [
  { key: "depth", labelEn: "Depth", labelZh: "立体深度", min: 0, max: 1.5, step: 0.05 },
  { key: "hairDepth", labelEn: "Hair depth", labelZh: "前发层次", min: 0, max: 0.16, step: 0.01 },
  { key: "turnRange", labelEn: "Turn range", labelZh: "转头幅度", min: 1, max: 18, step: 0.5 },
  { key: "eyeScale", labelEn: "Eye scale", labelZh: "瞳孔大小", min: 0.7, max: 1.4, step: 0.05 },
  { key: "eyeRange", labelEn: "Eye tracking", labelZh: "眼神追踪", min: 0, max: 0.15, step: 0.01 },
  { key: "lockSwing", labelEn: "Hair swing", labelZh: "发丝摆动", min: 0, max: 1, step: 0.05 },
];

/** Starts from the maker defaults once loaded; these are only the pre-load placeholders. */
const PLACEHOLDER_TUNE: MakerTuneValues = {
  depth: 1,
  hairDepth: 0.08,
  turnRange: 15,
  eyeScale: 1,
  eyeRange: 0.06,
  lockSwing: 0.5,
};

/** Loads an uploaded image as a bitmap (or an `<img>` where `createImageBitmap` is missing). */
async function loadImage(file: File): Promise<ImageBitmap | HTMLImageElement | HTMLCanvasElement> {
  if (typeof createImageBitmap === "function") return createImageBitmap(file);
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Releases an `ImageBitmap` after the maker has consumed it; other image types need no close. */
function closeBitmap(image: ImageBitmap | HTMLImageElement | HTMLCanvasElement | null): void {
  if (image !== null && typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) image.close();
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

export function AvatarMakerDialog(props: AvatarMakerDialogProps) {
  const zh = () => (props.locale ?? "en") === "zh";
  const [maker, setMaker] = createSignal<AvatarMakerModule | null>(null);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [frontFile, setFrontFile] = createSignal<File | null>(null);
  const [noHairFile, setNoHairFile] = createSignal<File | null>(null);
  const [building, setBuilding] = createSignal(false);
  const [buildError, setBuildError] = createSignal<string | null>(null);
  const [pack, setPack] = createSignal<AvatarPack | null>(null);
  const [tune, setTune] = createSignal<MakerTuneValues>(PLACEHOLDER_TUNE);
  const [copiedKey, setCopiedKey] = createSignal<string | null>(null);
  const [applied, setApplied] = createSignal(false);
  const [dialogEl, setDialogEl] = createSignal<HTMLDialogElement | null>(null);

  // Show the modal after the dialog is connected (the ref callback alone can run too early);
  // close it again when the effect cleans up.
  createEffect(
    () => props.open,
    (open) => {
      if (!open) return undefined;
      queueMicrotask(() => {
        const el = dialogEl();
        if (el?.isConnected && !el.open && typeof el.showModal === "function") {
          try {
            el.showModal();
          } catch {
            // Already shown or unsupported: the dialog still renders inline.
          }
        }
      });
      return () => {
        const el = dialogEl();
        if (el?.open) el.close();
      };
    },
  );

  // Lazy boundary: the maker module loads only while the dialog is open.
  createEffect(
    () => props.open,
    (open) => {
      if (!open) return undefined;
      let live = true;
      import("./maker")
        .then((loaded) => {
          if (!live) return;
          setMaker(loaded);
          setTune({ ...loaded.DEFAULT_TUNE });
        })
        .catch((cause: unknown) => {
          if (live) setLoadError(cause instanceof Error ? cause.message : String(cause));
        });
      return () => {
        live = false;
      };
    },
  );

  const prompts = createMemo(() => {
    const loaded = maker();
    if (!loaded) return [];
    return [
      { key: "front", label: zh() ? "正面图提示词" : "Front image prompt", body: loaded.MAKER_PROMPTS.front },
      {
        key: "noFrontHair",
        label: zh() ? "无前发图提示词" : "No front hair prompt",
        body: loaded.MAKER_PROMPTS.noFrontHair,
      },
      {
        key: "recolor",
        label: zh() ? "换色提示词（可选）" : "Recolor prompt (optional)",
        body: loaded.MAKER_PROMPTS.recolor,
      },
    ].filter((each) => each.body.trim() !== "");
  });

  const tunedPack = createMemo<AvatarPack | null>(() => {
    const built = pack();
    const loaded = maker();
    if (!built) return null;
    return loaded ? loaded.applyTuneToPack(built, tune()) : built;
  });

  const copyPrompt = async (key: string, body: string) => {
    try {
      await navigator.clipboard.writeText(body);
      setCopiedKey(key);
    } catch (cause) {
      setBuildError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const build = async () => {
    const loaded = maker();
    const front = frontFile();
    const noHair = noHairFile();
    if (!loaded || !front || !noHair || building()) return;
    setBuilding(true);
    setBuildError(null);
    setApplied(false);
    let frontImage: Awaited<ReturnType<typeof loadImage>> | null = null;
    let noHairImage: Awaited<ReturnType<typeof loadImage>> | null = null;
    try {
      frontImage = await loadImage(front);
      noHairImage = await loadImage(noHair);
      const built = await loaded.buildPackFromImages({
        frontImage,
        noHairImage,
        name: props.seed,
        tune: tune(),
      });
      setPack(built);
    } catch (cause) {
      setBuildError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      closeBitmap(frontImage);
      closeBitmap(noHairImage);
      setBuilding(false);
    }
  };

  const applyPack = () => {
    const ready = tunedPack();
    if (!ready) return;
    props.onApply?.(ready);
    setApplied(true);
  };

  const downloadPack = () => {
    const ready = tunedPack();
    if (!ready) return;
    const safeSeed = (props.seed ?? "bot").replace(/[^a-zA-Z0-9_-]+/g, "-") || "bot";
    downloadText(`${safeSeed}.avatar.json`, JSON.stringify(ready, null, 2));
  };

  const fileField = (label: string, setFile: (next: File | null) => void) => (
    <label class="ha-maker-file">
      <span>{label}</span>
      <input type="file" accept="image/*" onChange={(event) => setFile(event.currentTarget.files?.[0] ?? null)} />
    </label>
  );

  return (
    <Show when={props.open}>
      <dialog
        class="ui-dialog ha-maker-dialog"
        aria-label={zh() ? "自定义头像制作器" : "Custom avatar maker"}
        ref={setDialogEl}
        onCancel={(event) => {
          event.preventDefault();
          props.onClose();
        }}
        onClose={() => props.onClose()}
      >
        <div class="ha-maker-head">
          <h2 class="ui-dialog-title">{zh() ? "自定义头像" : "Custom avatar"}</h2>
          <IconButton label={zh() ? "关闭" : "Close"} onClick={() => props.onClose()}>
            <X aria-hidden="true" />
          </IconButton>
        </div>

        <Show when={loadError()}>
          <p class="ha-maker-error" role="alert">
            {loadError()}
          </p>
        </Show>

        <section class="ha-maker-step">
          <h3>1. {zh() ? "复制提示词去生成图片" : "Copy the prompts to generate images"}</h3>
          <Show
            when={maker()}
            fallback={<p class="ha-maker-hint">{zh() ? "正在加载制作器…" : "Loading the maker…"}</p>}
          >
            <For each={prompts()}>
              {(prompt) => (
                <div class="ha-maker-prompt">
                  <label for={`ha-maker-prompt-${prompt.key}`}>{prompt.label}</label>
                  <textarea
                    class="ui-textarea"
                    id={`ha-maker-prompt-${prompt.key}`}
                    readonly
                    rows={4}
                    value={prompt.body}
                  />
                  <Button variant="outline" onClick={() => void copyPrompt(prompt.key, prompt.body)}>
                    {copiedKey() === prompt.key ? (zh() ? "已复制" : "Copied") : zh() ? "复制" : "Copy"}
                  </Button>
                </div>
              )}
            </For>
          </Show>
        </section>

        <section class="ha-maker-step">
          <h3>2. {zh() ? "上传两张图片并构建" : "Upload both images and build"}</h3>
          <div class="ha-maker-files">
            {fileField(zh() ? "正面图" : "Front image", setFrontFile)}
            {fileField(zh() ? "无前发图" : "No front hair image", setNoHairFile)}
          </div>
          <Button
            variant="outline"
            disabled={!maker() || !frontFile() || !noHairFile() || building()}
            onClick={() => void build()}
          >
            {building() ? (zh() ? "构建中…" : "Building…") : zh() ? "构建 2.5D 头像" : "Build 2.5D Avatar"}
          </Button>
          <Show when={buildError()}>
            <p class="ha-maker-error" role="alert">
              {buildError()}
            </p>
          </Show>
        </section>

        <section class="ha-maker-step">
          <h3>3. {zh() ? "预览、微调并应用" : "Preview, tune and apply"}</h3>
          <Show
            when={tunedPack()}
            fallback={
              <p class="ha-maker-hint">
                {zh() ? "构建后这里会显示预览。" : "Your preview appears here after building."}
              </p>
            }
          >
            {(ready) => (
              <div class="ha-maker-preview-row">
                <BotAvatar
                  seed={props.seed ?? "bot"}
                  name={zh() ? "头像预览" : "Avatar preview"}
                  config={{ kind: "pack", pack: ready() }}
                  size={120}
                  track="page"
                  decorative={false}
                  label={zh() ? "头像预览" : "Avatar preview"}
                />
              </div>
            )}
          </Show>
          <div class="ha-maker-sliders">
            <For each={TUNE_FIELDS}>
              {(field) => (
                <label class="ha-maker-slider">
                  <span>
                    {zh() ? field.labelZh : field.labelEn} ({tune()[field.key]})
                  </span>
                  <input
                    type="range"
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    value={tune()[field.key]}
                    disabled={!pack()}
                    onInput={(event) =>
                      setTune((current) => ({ ...current, [field.key]: Number(event.currentTarget.value) }))
                    }
                  />
                </label>
              )}
            </For>
          </div>
          <div class="ha-maker-actions">
            <Button disabled={!tunedPack()} onClick={applyPack}>
              {zh() ? "应用到机器人" : "Apply to Bot"}
            </Button>
            <Button variant="outline" disabled={!tunedPack()} onClick={downloadPack}>
              {zh() ? "下载 .json" : "Download .json"}
            </Button>
            <Show when={applied()}>
              <span class="ha-maker-status" role="status">
                {zh() ? "已应用。" : "Applied."}
              </span>
            </Show>
          </div>
        </section>
      </dialog>
    </Show>
  );
}
