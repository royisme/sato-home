// Verifies that `?scheme=` wins over the system's colour scheme when color-scheme.ts applies it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { schemeChoice } from "../src/scheme";
import { syncColorScheme } from "../src/ui/color-scheme";

/** A page whose system prefers `light` or not, with the dataset color-scheme.ts writes. */
function page(systemLight: boolean): DOMStringMap {
  const dataset: DOMStringMap = {};
  vi.stubGlobal("window", {
    matchMedia: () => ({
      matches: systemLight,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
  vi.stubGlobal("document", { documentElement: { dataset } });
  return dataset;
}

describe("colour scheme", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads light or dark from the query, else system", () => {
    expect(schemeChoice("?scheme=light")).toBe("light");
    expect(schemeChoice("?x=1&scheme=dark")).toBe("dark");
    expect(schemeChoice("?scheme=blue")).toBe("system");
    expect(schemeChoice("")).toBe("system");
  });

  it("applies the query over a system that prefers the other scheme", () => {
    const dark = page(true);
    syncColorScheme(() => schemeChoice("?scheme=dark"));
    expect(dark.colorScheme).toBe("dark");
    const light = page(false);
    syncColorScheme(() => schemeChoice("?scheme=light"));
    expect(light.colorScheme).toBe("light");
  });

  it("follows the system with no query", () => {
    const light = page(true);
    syncColorScheme(() => schemeChoice(""));
    expect(light.colorScheme).toBe("light");
  });
});
