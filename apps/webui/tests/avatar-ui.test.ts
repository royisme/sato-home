// Verifies the avatar UI helpers (k-avatar-1, k-webui-avatar-1): the static/WebGL size threshold, the
// `.avatar.json` import validation, the choice between a figure and an own picture, and that the maker stays
// behind a lazy import boundary.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { figureChoice, parseImportedAvatarPack, rememberedPicture } from "../src/avatar/AvatarPicker";
import { STATIC_SIZE_THRESHOLD_PX, shouldUseStaticAvatar } from "../src/avatar/BotAvatar";
import { lookForSeed } from "../src/avatar/look";

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgo=";
const WEBP_DATA_URL = "data:image/webp;base64,UklGRg==";

const validPackText = JSON.stringify({
  format: "bot-avatar-pack",
  version: 1,
  name: "test-bot",
  rig: { maxYaw: 15 },
  layers: { face: PNG_DATA_URL, flat: WEBP_DATA_URL },
});

describe("static avatar threshold", () => {
  it("freezes the threshold at 24px", () => {
    expect(STATIC_SIZE_THRESHOLD_PX).toBe(24);
  });

  it("uses the static image at or below the threshold", () => {
    expect(shouldUseStaticAvatar(24, true, false)).toBe(true);
    expect(shouldUseStaticAvatar(12, true, false)).toBe(true);
    expect(shouldUseStaticAvatar(0, true, false)).toBe(true);
  });

  it("uses WebGL above the threshold when available and not fallen back", () => {
    expect(shouldUseStaticAvatar(25, true, false)).toBe(false);
    expect(shouldUseStaticAvatar(88, true, false)).toBe(false);
  });

  it("stays static without WebGL or after a WebGL fallback, whatever the size", () => {
    expect(shouldUseStaticAvatar(88, false, false)).toBe(true);
    expect(shouldUseStaticAvatar(88, true, true)).toBe(true);
  });
});

describe("avatar pack import validation", () => {
  it("accepts a valid embedded bot-avatar-pack", () => {
    const pack = parseImportedAvatarPack(validPackText);
    expect(pack.format).toBe("bot-avatar-pack");
    expect(pack.version).toBe(1);
    expect(pack.name).toBe("test-bot");
    expect(pack.layers.face).toBe(PNG_DATA_URL);
    expect(pack.layers.flat).toBe(WEBP_DATA_URL);
  });

  it("rejects malformed JSON with the parse reason", () => {
    expect(() => parseImportedAvatarPack("{not json")).toThrow(/Invalid JSON/);
  });

  it("rejects the wrong format", () => {
    const text = JSON.stringify({ format: "something-else", layers: { face: "data:x" } });
    expect(() => parseImportedAvatarPack(text)).toThrow(/bot-avatar-pack/);
  });

  it("rejects a pack without a face layer", () => {
    const text = JSON.stringify({ format: "bot-avatar-pack", layers: { flat: "data:x" } });
    expect(() => parseImportedAvatarPack(text)).toThrow(/face/);
  });

  it("rejects remote HTTP URLs in any layer", () => {
    const face = JSON.stringify({
      format: "bot-avatar-pack",
      layers: { face: "https://example.com/face.png" },
    });
    expect(() => parseImportedAvatarPack(face)).toThrow(/PNG or WebP data URL/);
    const flat = JSON.stringify({
      format: "bot-avatar-pack",
      layers: { face: PNG_DATA_URL, flat: "http://example.com/flat.png" },
    });
    expect(() => parseImportedAvatarPack(flat)).toThrow(/PNG or WebP data URL/);
  });

  it("rejects javascript: and non-image data URLs in layers", () => {
    const script = JSON.stringify({
      format: "bot-avatar-pack",
      layers: { face: "javascript:alert(1)" },
    });
    expect(() => parseImportedAvatarPack(script)).toThrow(/PNG or WebP data URL/);
    const html = JSON.stringify({
      format: "bot-avatar-pack",
      layers: { face: PNG_DATA_URL, eyes: "data:text/html;base64,PHNjcmlwdD4=" },
    });
    expect(() => parseImportedAvatarPack(html)).toThrow(/PNG or WebP data URL/);
    const svg = JSON.stringify({
      format: "bot-avatar-pack",
      layers: { face: "data:image/svg+xml;base64,ZmFjZQ==" },
    });
    expect(() => parseImportedAvatarPack(svg)).toThrow(/PNG or WebP data URL/);
  });

  it("rejects payloads over the 2 MB backend limit", () => {
    const oversized = JSON.stringify({
      format: "bot-avatar-pack",
      rig: {},
      layers: { face: `${PNG_DATA_URL}${"A".repeat(2 * 1024 * 1024)}` },
    });
    expect(() => parseImportedAvatarPack(oversized)).toThrow(/too large/);
  });
});

describe("figure or own picture", () => {
  const pack = parseImportedAvatarPack(validPackText);

  it("leaves the own picture when a tile is chosen", () => {
    expect(figureChoice(lookForSeed("bot:a"), { shape: "cloud" })).toMatchObject({ kind: "bloub", shape: "cloud" });
  });

  it("keeps the picture's tile to bring it back", () => {
    const own = rememberedPicture({ kind: "pack", pack }, null);
    const figure = figureChoice(lookForSeed("bot:a"), {});
    expect(rememberedPicture(figure, own)).toBe(pack);
    expect(rememberedPicture(null, own)).toBe(pack);
  });
});

describe("lazy maker boundary", () => {
  it("loads ./maker dynamically and never imports it statically", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../src/avatar/AvatarMakerDialog.tsx"), "utf8");
    expect(source).toContain('import("./maker")');
    expect(source).not.toMatch(/from\s+["']\.\/maker["']/);
    expect(source).not.toMatch(/import\s+["']\.\/maker["']/);
    expect(source).not.toMatch(/require\(\s*["']\.\/maker["']\s*\)/);
  });
});
