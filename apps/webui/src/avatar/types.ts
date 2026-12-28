// Frozen frontend contracts for homeAgent's own Bot Avatar subsystem (k-avatar-1, k-webui-avatar-1): shared
// across the name's look (`look.ts`), the WebGL renderer for own pictures (`engine.ts`), lazy maker (`maker.ts`),
// SolidJS wrapper (`BotAvatar.tsx`) and picker UI (`AvatarPicker.tsx`).
import type { ColorId, ExpressionId, ShapeId } from "@meowsora/bloub-core";
import type { MaterialId } from "@meowsora/bloub-core/player";

export type AvatarRig = {
  /** Maximum yaw/pitch turn in degrees (kept within ~14..18 deg to avoid distortion). */
  maxYaw: number;
  maxPitch: number;
  /** Default idle gaze `[yaw, pitch]` in degrees. */
  idle: [number, number];
  /** Front-hair parallax lift and back-hair sink depth. */
  hairDepth: number;
  backDepth: number;
  /** Side-lock hanging physics factor (`0` disables side-lock swing for mascots/bots). */
  lockSwing: number;
  /** Eye tracking movement range in UV units. */
  eyeRange: number;
  /** Optional eye tint RGB `[r, g, b]` (0..255) or `null` to keep texture color. */
  eyeTint?: [number, number, number] | null;
  /** Optional eye scale multiplier (`0.7..1.4`). */
  eyeScale?: number;
  [key: string]: unknown;
};

export type AvatarPackLayers = {
  face: string;
  back?: string;
  hair?: string;
  eyes?: string;
  flat?: string;
};

/** Self-contained single-JSON 2.5D avatar pack (compatible with `bot-avatar-pack` format). */
export type AvatarPack = {
  format: "bot-avatar-pack";
  version: number;
  name?: string;
  created?: string;
  rig: Partial<AvatarRig>;
  layers: AvatarPackLayers;
  meta?: { source?: string; generator?: string; notes?: string };
};

/** The four choices of a bloub figure. */
export type BloubLook = {
  shape: ShapeId;
  color: ColorId | `#${string}`;
  material: MaterialId;
  expression: ExpressionId;
};

export type BloubAvatar = { kind: "bloub" } & BloubLook;

export type BotAvatarConfig = BloubAvatar | { kind: "pack"; pack: AvatarPack };

export type BotAvatarSummary = BloubAvatar | { kind: "pack"; version: string };

/** Live bot operational mood from homeAgent rooms/sidebar. */
export type BotMood = "idle" | "working" | "connecting" | "waiting" | "responded" | "failed" | "asleep";

/** Held shader eye expression. */
export type AvatarExpression = "neutral" | "happy" | "angry" | "thinking" | "sleepy";

/** Transient keyframed motion clip. */
export type AvatarClipName = "blink" | "nod" | "shake" | "happy" | "angry";

export type AvatarTrackMode = "hover" | "page" | "none";

export type AvatarEngineOptions = {
  canvas: HTMLCanvasElement;
  pack: AvatarPack;
  track?: AvatarTrackMode;
  expression?: AvatarExpression;
  blink?: boolean;
  reducedMotion?: boolean;
  /** Closest zone element for `track: "hover"`; defaults to `canvas.closest("[data-bot-zone]") ?? canvas`. */
  zone?: HTMLElement | null;
  /** Invoked when WebGL is unavailable so the wrapper can render the static `flat` fallback. */
  onFallback?: () => void;
};

export type AvatarEngineHandle = {
  setPack(pack: AvatarPack): void;
  setExpression(expression: AvatarExpression): void;
  setTrack(track: AvatarTrackMode): void;
  setIdle(pose: [number, number]): void;
  setBlink(enabled: boolean): void;
  setReducedMotion(reduced: boolean): void;
  play(clip: AvatarClipName): Promise<void>;
  resize(width: number, height: number): void;
  dispose(): void;
};

export type MakerTuneValues = {
  depth: number;
  hairDepth: number;
  turnRange: number;
  eyeScale: number;
  eyeRange: number;
  lockSwing: number;
};

export type MakerSplitInput = {
  frontImage: ImageBitmap | HTMLImageElement | HTMLCanvasElement;
  noHairImage: ImageBitmap | HTMLImageElement | HTMLCanvasElement;
  name?: string;
  skinOverride?: [number, number, number];
  skinTolerance?: number;
  tune?: Partial<MakerTuneValues>;
};

export type MakerPrompts = {
  front: string;
  noFrontHair: string;
  recolor: string;
};

export type AvatarMakerModule = {
  readonly MAKER_PROMPTS: MakerPrompts;
  readonly DEFAULT_TUNE: MakerTuneValues;
  buildPackFromImages(input: MakerSplitInput): Promise<AvatarPack>;
  applyTuneToPack(pack: AvatarPack, tune: Partial<MakerTuneValues>): AvatarPack;
};
