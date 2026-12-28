// Purpose: a source fence (k-webui-genui-1): every frame under `src/` is sandboxed to `allow-scripts` alone, and
// no source grants same-origin, top navigation or popups to a widget frame.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "../src");

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(tsx?|css)$/.test(entry.name) ? [path] : [];
  });

describe("widget frame fence", () => {
  it("WidgetCard's frame is sandboxed to allow-scripts alone with no referrer", () => {
    const text = readFileSync(join(SRC, "genui/WidgetCard.tsx"), "utf8");
    expect(text).toContain('sandbox="allow-scripts"');
    expect(text).toContain('referrerpolicy="no-referrer"');
    expect(text.match(/sandbox=/g)).toHaveLength(1);
  });

  it("no source names a sandbox token that would widen a frame", () => {
    for (const path of sources(SRC)) {
      const text = readFileSync(path, "utf8");
      expect(text, path).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups/);
    }
  });

  it("every iframe under src carries the same sandbox", () => {
    for (const path of sources(SRC)) {
      const text = readFileSync(path, "utf8");
      for (const frame of text.match(/<iframe[\s\S]*?\/>/g) ?? [])
        expect(frame, path).toContain('sandbox="allow-scripts"');
    }
  });
});
