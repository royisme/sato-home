// What an avatar looks like when the bot file does not say (k-webui-avatar-1): the figure from a name, the
// figure's motion for each mood, the own picture's motion for each mood, and the letter that stands in when
// no picture can be drawn.
//
// Callers: `BotAvatar.tsx` and `AvatarPicker.tsx`. A test calls each function with fixed input.
import { type ActionId, COLORS, type ExpressionId, SHAPES, type StateId } from "@meowsora/bloub-core";
import type { AvatarClipName, AvatarExpression, BloubLook, BotMood } from "./types";

/** Colours a name never chooses; the owner can still pick them. */
const NOT_FROM_A_NAME: ReadonlySet<string> = new Set(["purple", "ink", "gray"]);

const NAME_COLORS = COLORS.filter((color) => !NOT_FROM_A_NAME.has(color.id)).map((color) => color.id);

/** The figure of a bot or a space with no stored avatar: always the same for one seed. */
export function lookForSeed(seed: string): BloubLook {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const u = h >>> 0;
  return {
    shape: SHAPES[u % SHAPES.length].id,
    color: NAME_COLORS[Math.floor(u / SHAPES.length) % NAME_COLORS.length],
    material: "flat",
    expression: "natural",
  };
}

/** How a figure shows a mood: a continuous state, and perhaps a gesture played once or a face for as long. */
export type MoodFigure = { state: StateId; action?: ActionId; expression?: ExpressionId };

export const MOOD_FIGURES: Record<BotMood, MoodFigure> = {
  idle: { state: "idle" },
  working: { state: "work" },
  connecting: { state: "think" },
  waiting: { state: "listen" },
  responded: { state: "idle", action: "nod" },
  failed: { state: "idle", action: "shake", expression: "concern" },
  asleep: { state: "sleep" },
};

/** The same seven moods on an own picture, which `engine.ts` draws. */
export function resolveMoodPresentation(mood: BotMood): {
  expression: AvatarExpression;
  clip?: AvatarClipName;
  idle: [number, number];
  blink: boolean;
} {
  switch (mood) {
    case "working":
    case "connecting":
      return { expression: "thinking", idle: [4, -10], blink: true };
    case "waiting":
      return { expression: "neutral", clip: "nod", idle: [0, 0], blink: true };
    case "responded":
      return { expression: "happy", clip: "happy", idle: [6, -4], blink: true };
    case "failed":
      return { expression: "angry", clip: "shake", idle: [0, 4], blink: true };
    case "asleep":
      return { expression: "sleepy", idle: [0, 10], blink: false };
    default:
      return { expression: "neutral", idle: [10, -6], blink: true };
  }
}

/** The name's first character as the reader sees it, in upper case; "" for an empty name. */
export function letterOf(name: string): string {
  const [first] = new Intl.Segmenter().segment(name.trim());
  return first?.segment.toLocaleUpperCase() ?? "";
}
