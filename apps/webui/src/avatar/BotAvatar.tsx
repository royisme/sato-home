// SolidJS wrapper for the bot avatar (k-avatar-1, k-webui-avatar-1): a bloub figure from the bot's stored look
// or from the seed, or the owner's own picture through the 2.5D engine. A letter stands in when a figure cannot
// be drawn or a picture is not loaded; another figure is never shown in its place.
//
// Callers: sidebar rows and tiles, room header and details, message rows and the avatar picker/maker previews.
import { type MountedAvatar, mountAvatar, type RenderStatus } from "@meowsora/bloub-core/player";
import { type Accessor, createEffect, createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import { useResolvedBotAvatarPack } from "./api";
import { isWebGLAvailable, mountAvatarEngine } from "./engine";
import { letterOf, lookForSeed, MOOD_FIGURES, resolveMoodPresentation } from "./look";
import type {
  AvatarEngineHandle,
  AvatarPack,
  AvatarTrackMode,
  BloubLook,
  BotAvatarConfig,
  BotAvatarSummary,
  BotMood,
} from "./types";

/** At or below this size an own picture is a static image, never a WebGL canvas. */
export const STATIC_SIZE_THRESHOLD_PX = 24;

/** The figure's body fills about two thirds of bloub's canvas, so the canvas is this much wider than the slot. */
const CANVAS_SCALE = 1.4;

/** Whether to render the static flat image instead of mounting the WebGL engine. */
export function shouldUseStaticAvatar(size: number, webglAvailable: boolean, fallbackTriggered: boolean): boolean {
  return size <= STATIC_SIZE_THRESHOLD_PX || !webglAvailable || fallbackTriggered;
}

export type BotAvatarProps = {
  /** `bot:<name>`, `butler` or the space's conv; chooses the look when there is no stored avatar. */
  seed: string;
  /** The name the owner sees: gives the letter and the default label. */
  name: string;
  /** The bot's plain name; only with it is a saved picture read. */
  bot?: string;
  config?: BotAvatarConfig | BotAvatarSummary | null;
  mood?: BotMood;
  /** Width and height in px (defaults to 36). */
  size?: number;
  track?: AvatarTrackMode;
  /** Whether a figure moves; an own picture keeps `track` and its engine. */
  moving?: boolean;
  /** Defaults to true (`aria-hidden`); when false the avatar is an image with `label ?? name`. */
  decorative?: boolean;
  label?: string;
  class?: string;
};

/** The OS reduced-motion preference; stops figures and pictures alike. */
function useReducedMotion(): Accessor<boolean> {
  const media =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
  const [reduced, setReduced] = createSignal(media?.matches ?? false);
  const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
  media?.addEventListener("change", onChange);
  onCleanup(() => media?.removeEventListener("change", onChange));
  return reduced;
}

/** The page's own scheme (`data-color-scheme`), which may differ from the system's. */
function usePageScheme(): Accessor<"light" | "dark"> {
  const root = typeof document === "undefined" ? null : document.documentElement;
  const read = () => (root?.dataset.colorScheme === "dark" ? ("dark" as const) : ("light" as const));
  const [scheme, setScheme] = createSignal(read());
  if (root !== null) {
    const observer = new MutationObserver(() => setScheme(read()));
    observer.observe(root, { attributes: true, attributeFilter: ["data-color-scheme"] });
    onCleanup(() => observer.disconnect());
  }
  return scheme;
}

export function BotAvatar(props: BotAvatarProps) {
  const size = () => props.size ?? 36;
  const config = () => props.config ?? null;
  const loaded = useResolvedBotAvatarPack(
    () => props.bot,
    () => {
      const current = config();
      return current?.kind === "pack" && !("pack" in current) ? current : undefined;
    },
  );
  /** The own picture to draw; null for a figure, and while a picture is not loaded. */
  const pack = createMemo((): AvatarPack | null => {
    const current = config();
    if (current?.kind !== "pack") return null;
    return "pack" in current ? current.pack : loaded();
  });
  const look = createMemo((): BloubLook | null => {
    const current = config();
    if (current?.kind === "pack") return null;
    return current ?? lookForSeed(props.seed);
  });
  const reducedMotion = useReducedMotion();
  const [status, setStatus] = createSignal<RenderStatus | null>(null);
  const lettered = () => (look() === null ? pack() === null : status() === "unavailable" || status() === "error");

  const a11y = () =>
    (props.decorative ?? true)
      ? { "aria-hidden": "true" as const }
      : { role: "img" as const, "aria-label": props.label ?? props.name };

  return (
    <span class={["ha-avatar", props.class]} style={`width:${size()}px;height:${size()}px`} {...a11y()}>
      <Show when={look()}>
        {(figure) => (
          <Figure
            look={figure()}
            size={size()}
            mood={props.mood ?? "idle"}
            paused={props.moving !== true || reducedMotion()}
            hidden={lettered()}
            onStatus={setStatus}
          />
        )}
      </Show>
      <Show when={pack()}>
        {(own) => (
          <OwnPicture
            pack={own()}
            size={size()}
            mood={props.mood ?? "idle"}
            track={props.track ?? "hover"}
            reducedMotion={reducedMotion()}
          />
        )}
      </Show>
      <Show when={lettered()}>
        <span class="ha-avatar-letter" style={`font-size:${Math.round(size() * 0.45)}px`}>
          {letterOf(props.name)}
        </span>
      </Show>
    </span>
  );
}

function Figure(props: {
  look: BloubLook;
  size: number;
  mood: BotMood;
  paused: boolean;
  /** True while the letter stands in: the canvas draws nothing then. */
  hidden: boolean;
  onStatus: (status: RenderStatus) => void;
}) {
  const scheme = usePageScheme();
  const canvas = document.createElement("canvas");
  canvas.className = "ha-avatar-figure";
  let player: MountedAvatar | undefined;
  let gesture: string | undefined;
  createEffect(
    () => {
      const mood = MOOD_FIGURES[props.mood];
      return {
        action: props.paused ? undefined : mood.action,
        options: {
          shape: props.look.shape,
          color: props.look.color,
          material: props.look.material,
          expression: mood.expression ?? props.look.expression,
          state: mood.state,
          theme: scheme(),
          size: Math.round(props.size * CANVAS_SCALE),
          paused: props.paused,
          onRenderStatus: (status: RenderStatus) => props.onStatus(status),
        },
        offset: (props.size - Math.round(props.size * CANVAS_SCALE)) / 2,
      };
    },
    ({ action, options, offset }) => {
      canvas.style.left = `${offset}px`;
      canvas.style.top = `${offset}px`;
      if (player === undefined) player = mountAvatar(canvas, options);
      else player.update(options);
      // A mood's gesture plays once, when it starts, after the player has taken the mood's state.
      if (action !== undefined && action !== gesture) player.play(action);
      gesture = action;
    },
  );
  createEffect(
    () => props.hidden,
    (hidden) => {
      canvas.style.visibility = hidden ? "hidden" : "visible";
    },
  );
  onCleanup(() => player?.destroy());
  return canvas;
}

/** The owner's own picture: a flat image when small or without WebGL, else the shared engine's canvas. */
function OwnPicture(props: {
  pack: AvatarPack;
  size: number;
  mood: BotMood;
  track: AvatarTrackMode;
  reducedMotion: boolean;
}) {
  const [fallbackTriggered, setFallbackTriggered] = createSignal(false);
  const [engine, setEngine] = createSignal<AvatarEngineHandle | null>(null);
  const [canvasEl, setCanvasEl] = createSignal<HTMLCanvasElement | null>(null);
  const useStatic = createMemo(() => shouldUseStaticAvatar(props.size, isWebGLAvailable(), fallbackTriggered()));

  // Mount the engine only for the live canvas path; dispose it when the canvas goes away or changes.
  // Later pack/mood/track/size changes flow through the effects below instead of remounting.
  createEffect(
    () => [canvasEl(), useStatic()] as const,
    ([canvas, isStatic]) => {
      if (isStatic || !canvas) return undefined;
      const presentation = untrack(() => resolveMoodPresentation(props.mood));
      const handle = mountAvatarEngine({
        canvas,
        pack: untrack(() => props.pack),
        track: untrack(() => props.track),
        expression: presentation.expression,
        blink: presentation.blink,
        reducedMotion: untrack(() => props.reducedMotion),
        onFallback: () => setFallbackTriggered(true),
      });
      setEngine(handle);
      handle.resize(
        untrack(() => props.size),
        untrack(() => props.size),
      );
      return () => {
        handle.dispose();
        setEngine(null);
      };
    },
  );

  createEffect(
    () => [props.pack, engine()] as const,
    ([pack, handle]) => handle?.setPack(pack),
  );
  createEffect(
    () => [props.track, engine()] as const,
    ([track, handle]) => handle?.setTrack(track),
  );
  createEffect(
    () => [props.size, engine()] as const,
    ([size, handle]) => handle?.resize(size, size),
  );
  createEffect(
    () => [props.reducedMotion, engine()] as const,
    ([reduced, handle]) => handle?.setReducedMotion(reduced),
  );

  // Mood drives expression/idle/blink, and a changed clip plays once.
  let lastClip: string | undefined;
  createEffect(
    () => [engine(), props.mood] as const,
    ([handle, mood]) => {
      if (!handle) return;
      const presentation = resolveMoodPresentation(mood);
      handle.setExpression(presentation.expression);
      handle.setIdle(presentation.idle);
      handle.setBlink(presentation.blink);
      if (presentation.clip && presentation.clip !== lastClip) {
        void handle.play(presentation.clip).catch(() => undefined);
      }
      lastClip = presentation.clip;
    },
  );

  const boxStyle = () => `width:${props.size}px;height:${props.size}px`;

  return (
    <Show
      when={useStatic()}
      fallback={
        <canvas ref={setCanvasEl} class="ha-avatar-canvas" style={boxStyle()} width={props.size} height={props.size} />
      }
    >
      <img
        class="ha-avatar-img"
        style={boxStyle()}
        src={props.pack.layers.flat ?? props.pack.layers.face}
        alt=""
        draggable={false}
        decoding="async"
      />
    </Show>
  );
}
