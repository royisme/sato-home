// Gateway client and version-keyed pack cache for bot avatars (k-avatar-1): validates avatar
// summaries returned in `GET /api/bots`, reads/writes/deletes `/api/bots/<name>/avatar`, and caches
// custom `bot-avatar-pack` payloads by `(name, version)` so bloub figures make zero extra requests.
//
// Callers: `api.ts` validates `Bot.avatar`; `BotForm.tsx` loads/saves avatars; `BotAvatar.tsx` resolves
// custom packs when a bot summary has `kind === "pack"`.
import { COLORS, EXPRESSIONS, SHAPES } from "@meowsora/bloub-core";
import { MATERIALS } from "@meowsora/bloub-core/player";
import { createEffect, createSignal } from "solid-js";
import { isObject, isString } from "../api-validate";
import type { AvatarPack, BloubAvatar, BotAvatarConfig, BotAvatarSummary } from "./types";

const SHAPE_SET: ReadonlySet<string> = new Set(SHAPES.map((shape) => shape.id));
const COLOR_SET: ReadonlySet<string> = new Set(COLORS.map((color) => color.id));
const MATERIAL_SET: ReadonlySet<string> = new Set(MATERIALS);
const EXPRESSION_SET: ReadonlySet<string> = new Set(EXPRESSIONS.map((expression) => expression.id));
/** A custom body colour, as the gateway accepts it. */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

export type AvatarApiDeps = {
  fetch: typeof fetch;
  token: () => string;
};

const defaultDeps = (): AvatarApiDeps => ({
  fetch: (url, init) => window.fetch(url, init),
  token: () => window.__HA_TOKEN__ ?? "",
});

const avatarUrl = (name: string, token: string): string =>
  `/api/bots/${encodeURIComponent(name)}/avatar?token=${encodeURIComponent(token)}`;

const isBloubAvatar = (value: Record<string, unknown>): value is BloubAvatar =>
  value.kind === "bloub" &&
  isString(value.shape) &&
  SHAPE_SET.has(value.shape) &&
  isString(value.color) &&
  (COLOR_SET.has(value.color) || HEX_COLOR.test(value.color)) &&
  isString(value.material) &&
  MATERIAL_SET.has(value.material) &&
  isString(value.expression) &&
  EXPRESSION_SET.has(value.expression);

/** Checks one `Bot.avatar` summary returned by `GET /api/bots`. */
export function isBotAvatarSummary(value: unknown): value is BotAvatarSummary {
  if (!isObject(value)) return false;
  if (value.kind === "bloub") return isBloubAvatar(value);
  if (value.kind === "pack") return isString(value.version) && value.version.length > 0;
  return false;
}

const isAvatarPack = (value: unknown): value is AvatarPack =>
  isObject(value) &&
  value.format === "bot-avatar-pack" &&
  typeof value.version === "number" &&
  isObject(value.rig) &&
  isObject(value.layers) &&
  isString(value.layers.face);

const isBotAvatarConfig = (value: unknown): value is BotAvatarConfig => {
  if (!isObject(value)) return false;
  if (value.kind === "bloub") return isBloubAvatar(value);
  if (value.kind === "pack") return isAvatarPack(value.pack);
  return false;
};

const packCache = new Map<string, AvatarPack>();
const inFlight = new Map<string, Promise<AvatarPack | null>>();

const cacheKey = (name: string, version: string): string => `${name}\0${version}`;

/** Reads one bot's full avatar config from `GET /api/bots/<name>/avatar`; returns null on 404. */
export async function getBotAvatar(name: string, deps: AvatarApiDeps = defaultDeps()): Promise<BotAvatarConfig | null> {
  const response = await deps.fetch(avatarUrl(name, deps.token()));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error((await response.text()).trim() || `HTTP ${response.status}`);
  const parsed = await response.json();
  if (!isBotAvatarConfig(parsed)) throw new Error("Invalid avatar payload from gateway");
  return parsed;
}

/** Writes one bot's avatar config via `PUT /api/bots/<name>/avatar` and primes the local pack cache. */
export async function saveBotAvatar(
  name: string,
  config: BotAvatarConfig,
  deps: AvatarApiDeps = defaultDeps(),
): Promise<{ summary: BotAvatarSummary; version: string }> {
  const response = await deps.fetch(avatarUrl(name, deps.token()), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(config),
  });
  if (!response.ok) throw new Error((await response.text()).trim() || `HTTP ${response.status}`);
  const parsed = await response.json();
  if (!isObject(parsed) || !isBotAvatarSummary(parsed.summary) || !isString(parsed.version)) {
    throw new Error("Invalid avatar save response from gateway");
  }
  if (config.kind === "pack") {
    packCache.set(cacheKey(name, parsed.version), config.pack);
  }
  return { summary: parsed.summary, version: parsed.version };
}

/** Removes one bot's custom avatar via `DELETE /api/bots/<name>/avatar`. */
export async function deleteBotAvatar(
  name: string,
  deps: AvatarApiDeps = defaultDeps(),
): Promise<{ deleted: boolean }> {
  const response = await deps.fetch(avatarUrl(name, deps.token()), { method: "DELETE" });
  if (!response.ok) throw new Error((await response.text()).trim() || `HTTP ${response.status}`);
  const parsed = await response.json();
  return { deleted: isObject(parsed) && parsed.deleted === true };
}

/** Fetches and caches a custom `AvatarPack` once per `(name, version)` pair. */
function loadCachedPack(
  name: string,
  version: string,
  deps: AvatarApiDeps = defaultDeps(),
): Promise<AvatarPack | null> {
  const key = cacheKey(name, version);
  const existing = packCache.get(key);
  if (existing !== undefined) return Promise.resolve(existing);
  const pending = inFlight.get(key);
  if (pending !== undefined) return pending;
  const request = getBotAvatar(name, deps)
    .then((config) => {
      if (config?.kind === "pack") {
        packCache.set(key, config.pack);
        return config.pack;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, request);
  return request;
}

/**
 * Reactive resolver for a bot's custom `AvatarPack` when its summary has `kind === "pack"`.
 * Returns `null` immediately for figures or absent avatars without issuing any request.
 */
export function useResolvedBotAvatarPack(
  name: () => string | null | undefined,
  summary: () => BotAvatarSummary | undefined,
): () => AvatarPack | null {
  const [pack, setPack] = createSignal<AvatarPack | null>(null);
  createEffect(
    () => {
      const bot = name();
      const info = summary();
      return bot && info?.kind === "pack" ? ([bot, info.version] as const) : null;
    },
    (target) => {
      if (target === null) {
        setPack(null);
        return undefined;
      }
      const [bot, version] = target;
      const cached = packCache.get(cacheKey(bot, version));
      if (cached !== undefined) {
        setPack(cached);
        return undefined;
      }
      // Nothing of the last bot or version stays up while this one is read.
      setPack(null);
      let active = true;
      void loadCachedPack(bot, version).then((loaded) => {
        if (active) setPack(loaded);
      });
      return () => {
        active = false;
      };
    },
  );
  return pack;
}
