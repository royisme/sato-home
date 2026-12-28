// Verifies the figure a name gives (k-webui-avatar-1): one look per name, the excluded colours, the figure's
// motion for each mood, and the letter that stands in for a figure.
import { COLORS, SHAPES } from "@meowsora/bloub-core";
import { describe, expect, it } from "vitest";
import { letterOf, lookForSeed, MOOD_FIGURES, resolveMoodPresentation } from "../src/avatar/look";

const MOODS = ["idle", "working", "connecting", "waiting", "responded", "failed", "asleep"] as const;
const SEEDS = Array.from({ length: 500 }, (_, i) => `bot:${i}`);

describe("the look from a name", () => {
  it("is the same for one name", () => {
    expect(lookForSeed("bot:a")).toEqual(lookForSeed("bot:a"));
    expect(lookForSeed("bot:a")).toMatchObject({ material: "flat", expression: "natural" });
  });

  it("differs across many names and stays inside bloub's lists", () => {
    const looks = SEEDS.map(lookForSeed);
    expect(new Set(looks.map((look) => `${look.shape}/${look.color}`)).size).toBeGreaterThan(50);
    for (const look of looks) {
      expect(SHAPES.map((shape) => shape.id)).toContain(look.shape);
      expect(COLORS.map((color) => String(color.id))).toContain(look.color);
    }
  });

  it("never chooses purple, ink or gray", () => {
    for (const seed of SEEDS) expect(["purple", "ink", "gray"]).not.toContain(lookForSeed(seed).color);
  });
});

describe("moods", () => {
  it("maps all seven, on a figure and on an own picture", () => {
    expect(Object.keys(MOOD_FIGURES).sort()).toEqual([...MOODS].sort());
    for (const mood of MOODS) expect(resolveMoodPresentation(mood).expression).toBeTruthy();
  });
});

describe("the letter", () => {
  it("is the name's first character, in upper case", () => {
    expect(letterOf("小狐")).toBe("小");
    expect(letterOf("home")).toBe("H");
    expect(letterOf("")).toBe("");
  });
});
