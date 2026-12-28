// Shared validation schema and constants for bot avatar configs (k-avatar-1, k-webui-avatar-1): the bloub
// figure's allowed values (the gateway's own lists, it does not depend on bloub), `bot-avatar-pack` limits, and
// pure boundary validation so gateway routes reject oversized files, remote URLs or unknown values.
//
// Callers: `channels/page/bot-avatars.ts`, `channels/page/bots.ts`, tests.

/** The bloub body shapes. */
const AVATAR_SHAPES = [
  "circle", "triangle", "diamond", "squircle", "capsule", "hexagon", "pebble",
  "cloud", "droplet", "ghost", "spark", "pentagon", "octopus", "flower",
] as const;

/** The bloub colour names; a `#rrggbb` value is allowed beside them. */
const AVATAR_COLORS = [
  "ink", "brown", "red", "orange", "amber", "green", "turquoise", "blue", "purple", "pink", "gray",
] as const;

/** The bloub finishes. */
const AVATAR_MATERIALS = ["flat", "plush", "sticker", "matrix"] as const;

/** The bloub faces at rest. */
const AVATAR_EXPRESSIONS = [
  "natural", "focus", "curious", "unsure", "smile", "surprise", "concern", "firm", "drowsy",
] as const;

/** A custom body colour; a colour name must not match it, and nothing longer or shorter does. */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** Hard upper bound (2 MB) for one stored avatar JSON file under `<personaDir>/avatars/`. */
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

/** Allowed inline image data URLs for custom avatar pack layers; remote URLs are refused to prevent SSRF/tracking. */
const LAYER_DATA_URL = /^data:image\/(?:webp|png);base64,[A-Za-z0-9+/=]+$/;

const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

export type AvatarPackLayers = {
  face: string;
  back?: string;
  hair?: string;
  eyes?: string;
  flat?: string;
};

export type AvatarPack = {
  format: "bot-avatar-pack";
  version: number;
  name?: string;
  created?: string;
  rig: Record<string, unknown>;
  layers: AvatarPackLayers;
  meta?: Record<string, unknown>;
};

/** A bloub figure: the four choices the bot form offers. */
export type BloubAvatar = {
  kind: "bloub";
  shape: (typeof AVATAR_SHAPES)[number];
  color: (typeof AVATAR_COLORS)[number] | `#${string}`;
  material: (typeof AVATAR_MATERIALS)[number];
  expression: (typeof AVATAR_EXPRESSIONS)[number];
};

export type BotAvatarConfig = BloubAvatar | { kind: "pack"; pack: AvatarPack };

/** Compact summary included in `GET /api/bots`: a figure is named whole, so it needs no further read. */
export type BotAvatarSummary = BloubAvatar | { kind: "pack"; version: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isValidLayerUrl = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && LAYER_DATA_URL.test(value);

const isHexColor = (value: unknown): value is `#${string}` => typeof value === "string" && HEX_COLOR.test(value);

/** Validates an incoming avatar JSON payload once at the gateway boundary. */
export function parseAvatarConfig(
  raw: unknown,
): { config: BotAvatarConfig } | { refused: string } {
  if (!isRecord(raw)) return { refused: "avatar payload must be a JSON object" };
  if (raw.kind === "bloub") {
    const { shape, color, material, expression } = raw;
    if (!isOneOf(AVATAR_SHAPES, shape)) return { refused: "avatar shape must be one of the built-in shape ids" };
    if (!(isOneOf(AVATAR_COLORS, color) || isHexColor(color))) {
      return { refused: "avatar color must be a built-in colour name or #rrggbb" };
    }
    if (!isOneOf(AVATAR_MATERIALS, material)) return { refused: "avatar material must be one of the built-in finishes" };
    if (!isOneOf(AVATAR_EXPRESSIONS, expression)) {
      return { refused: "avatar expression must be one of the built-in faces" };
    }
    return { config: { kind: "bloub", shape, color, material, expression } };
  }
  if (raw.kind === "pack") {
    const pack = raw.pack;
    if (!isRecord(pack)) return { refused: "avatar pack must be an object" };
    if (pack.format !== "bot-avatar-pack") {
      return { refused: 'avatar pack.format must be "bot-avatar-pack"' };
    }
    if (typeof pack.version !== "number" || !Number.isInteger(pack.version) || pack.version < 1) {
      return { refused: "avatar pack.version must be a positive integer" };
    }
    if (!isRecord(pack.rig)) return { refused: "avatar pack.rig must be an object" };
    if (!isRecord(pack.layers)) return { refused: "avatar pack.layers must be an object" };
    if (!isValidLayerUrl(pack.layers.face)) {
      return { refused: "avatar pack.layers.face must be a base64 PNG or WebP data URL" };
    }
    const optionalKeys = ["back", "hair", "eyes", "flat"] as const;
    const layers: AvatarPackLayers = { face: pack.layers.face };
    for (const key of optionalKeys) {
      const val = pack.layers[key];
      if (val === undefined) continue;
      if (!isValidLayerUrl(val)) {
        return { refused: `avatar pack.layers.${key} must be a base64 PNG or WebP data URL` };
      }
      layers[key] = val;
    }
    const validated: AvatarPack = {
      format: "bot-avatar-pack",
      version: pack.version,
      ...(typeof pack.name === "string" ? { name: pack.name.slice(0, 80) } : {}),
      ...(typeof pack.created === "string" ? { created: pack.created.slice(0, 64) } : {}),
      rig: pack.rig,
      layers,
      ...(isRecord(pack.meta) ? { meta: pack.meta } : {}),
    };
    return { config: { kind: "pack", pack: validated } };
  }
  return { refused: 'avatar kind must be "bloub" or "pack"' };
}
