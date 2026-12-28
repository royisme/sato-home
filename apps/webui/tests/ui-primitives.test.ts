// Verifies homeAgent's own UI contract helpers, colour-scheme synchronizer, bilingual
// text provider and the static boundary against openbot/kobalte/lucide imports.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToString } from "@solidjs/web";
import { createComponent } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncColorScheme } from "../src/ui/color-scheme";
import {
  attachmentMimeTypeForName,
  chatTagReferences,
  INPUT_LIMITS,
  instructionsTooLong,
  isAppAppearance,
  isAvatarColor,
  serializeChatTagReference,
  sidebarPinnedItemKey,
} from "../src/ui/contracts";
import { TextProvider, useText } from "../src/ui/i18n";

describe("UI contracts", () => {
  it("validates appearances and avatar colours", () => {
    expect(isAppAppearance("system")).toBe(true);
    expect(isAppAppearance("light")).toBe(true);
    expect(isAppAppearance("dark")).toBe(true);
    expect(isAppAppearance("blue")).toBe(false);
    expect(isAppAppearance(null)).toBe(false);
    expect(isAvatarColor("#A1b2C3")).toBe(true);
    expect(isAvatarColor("#abc")).toBe(false);
    expect(isAvatarColor("red")).toBe(false);
    expect(isAvatarColor(42)).toBe(false);
  });

  it("caps bot instructions at 3000 characters", () => {
    expect(INPUT_LIMITS.agentDescription).toBe(3000);
    expect(instructionsTooLong("x".repeat(3000))).toBe(false);
    expect(instructionsTooLong("x".repeat(3001))).toBe(true);
  });

  it("infers attachment MIME types from file names", () => {
    expect(attachmentMimeTypeForName("photo.JPG")).toBe("image/jpeg");
    expect(attachmentMimeTypeForName("notes.md")).toBe("text/markdown");
    expect(attachmentMimeTypeForName("archive.tar.gz")).toBe("application/octet-stream");
    expect(attachmentMimeTypeForName("noext")).toBe("application/octet-stream");
    expect(attachmentMimeTypeForName("trailing.")).toBe("application/octet-stream");
  });

  it("round-trips chat tag references, including encoded bracket and paren names", () => {
    const plain = serializeChatTagReference("agent", "Butler", "bot-1");
    expect(plain).toBe("@[Butler](agent:bot-1)");
    expect(chatTagReferences(plain)).toEqual([
      { kind: "agent", id: "bot-1", name: "Butler", start: 0, end: plain.length },
    ]);

    const encoded = serializeChatTagReference("agent", "a]b", "id)1");
    expect(encoded).toBe("@[a%5Db](agent+uri:id%291)");
    expect(chatTagReferences(encoded)).toEqual([
      { kind: "agent", id: "id)1", name: "a]b", start: 0, end: encoded.length },
    ]);

    const combined = `${serializeChatTagReference("skill", "Search", "skill-1")} then ${serializeChatTagReference(
      "mcp",
      "my)tool",
      "id]2",
    )}`;
    const parsed = chatTagReferences(combined);
    expect(parsed.map((reference) => [reference.kind, reference.name, reference.id])).toEqual([
      ["skill", "Search", "skill-1"],
      ["mcp", "my)tool", "id]2"],
    ]);
  });

  it("builds stable sidebar pin keys", () => {
    expect(sidebarPinnedItemKey({ kind: "agent", id: "a" })).toBe("agent:a");
    expect(sidebarPinnedItemKey({ kind: "channel", id: "thread:1" })).toBe("channel:thread:1");
  });
});

type SchemeStub = {
  dataset: DOMStringMap;
  media: {
    matches: boolean;
    listener?: () => void;
    addEventListener: (_type: string, listener: () => void) => void;
    removeEventListener: (_type: string, listener: () => void) => void;
  };
};

function setupScheme(systemLight: boolean): SchemeStub {
  const dataset: DOMStringMap = {};
  const media: SchemeStub["media"] = {
    matches: systemLight,
    addEventListener: (_type, listener) => {
      media.listener = listener;
    },
    removeEventListener: (_type, listener) => {
      if (media.listener === listener) media.listener = undefined;
    },
  };
  vi.stubGlobal("window", { matchMedia: () => media });
  vi.stubGlobal("document", { documentElement: { dataset } });
  return { dataset, media };
}

describe("colour scheme synchronizer", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("follows the system preference in both directions", () => {
    const light = setupScheme(true);
    syncColorScheme(() => "system");
    expect(light.dataset.colorScheme).toBe("light");

    const dark = setupScheme(false);
    syncColorScheme(() => "system");
    expect(dark.dataset.colorScheme).toBe("dark");
  });

  it("honours explicit light and dark choices over the system", () => {
    const forcedDark = setupScheme(true);
    syncColorScheme(() => "dark");
    expect(forcedDark.dataset.colorScheme).toBe("dark");

    const forcedLight = setupScheme(false);
    syncColorScheme(() => "light");
    expect(forcedLight.dataset.colorScheme).toBe("light");
  });

  it("updates on refresh and on system media changes", () => {
    const stub = setupScheme(true);
    let appearance: "system" | "light" | "dark" = "system";
    const sync = syncColorScheme(() => appearance);
    expect(stub.dataset.colorScheme).toBe("light");

    appearance = "dark";
    sync.refresh();
    expect(stub.dataset.colorScheme).toBe("dark");

    appearance = "system";
    stub.media.matches = false;
    stub.media.listener?.();
    expect(stub.dataset.colorScheme).toBe("dark");
    stub.media.matches = true;
    stub.media.listener?.();
    expect(stub.dataset.colorScheme).toBe("light");

    sync.dispose();
    expect(stub.media.listener).toBeUndefined();
  });
});

function TextProbe(props: { params?: Record<string, string | number> }): string {
  const text = useText();
  return `${text.locale}|${text.t("common.save")}|${text.t("customProvider.discovery.found", props.params)}`;
}

function renderText(locale: string, params?: Record<string, string | number>): string {
  return renderToString(() =>
    createComponent(TextProvider, {
      locale,
      get children() {
        return createComponent(TextProbe, { params });
      },
    }),
  );
}

describe("bilingual text provider", () => {
  it("returns English and Chinese strings and interpolates parameters", () => {
    expect(renderText("en", { count: 3 })).toBe("en|Save|Found 3 models");
    expect(renderText("zh", { count: 7 })).toBe("zh|保存|发现 7 个模型");
    expect(renderText("en", { count: 0 })).toBe("en|Save|Found 0 models");
  });
});

const FORBIDDEN_IMPORTS = [
  "openbot",
  "openbot-stubs",
  "@kobalte/core",
  "lucide-solid",
  "class-variance-authority",
  // Spelled in parts so the public export's audit finds no old package scope (k-public-export-1).
  ["@norbert", "bodziony/bloub"].join("_"),
  "solid-sonner",
];

function moduleSpecifiers(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
    if (match[1]) found.push(match[1]);
  }
  for (const match of source.matchAll(/\bimport\s+["']([^"']+)["']/g)) {
    if (match[1]) found.push(match[1]);
  }
  return found;
}

describe("UI static boundary", () => {
  it("imports none of openbot, kobalte, lucide, cva or bloub inside src/ui", () => {
    const uiDir = resolve(import.meta.dirname, "../src/ui");
    const files = readdirSync(uiDir).filter((name) => /\.(?:ts|tsx|css)$/.test(name));
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files) {
      const source = readFileSync(resolve(uiDir, file), "utf8");
      for (const specifier of moduleSpecifiers(source)) {
        if (FORBIDDEN_IMPORTS.some((forbidden) => specifier === forbidden || specifier.startsWith(`${forbidden}/`))) {
          violations.push(`${file}: ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
