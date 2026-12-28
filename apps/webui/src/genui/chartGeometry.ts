// The geometry of an inline chart (k-webui-genui-1): bars, donut slices and a polyline in one fixed
// view box, so `ChartCard.tsx` only draws. Pure functions, no DOM.
//
// Callers: `ChartCard.tsx`; a test checks them through the rendered card.
import type { ChartPoint } from "../api-validate";

export const VIEW_W = 640;
export const VIEW_H = 280;
const PAD = { top: 16, right: 16, bottom: 36, left: 16 };

/** The colour of the n-th series point: the page's chart token, else a fixed palette. */
const SERIES = ["var(--ha-cat-1)", "var(--ha-cat-2)", "var(--ha-cat-3)", "var(--ha-cat-4)", "var(--ha-cat-5)"] as const;
export const colorAt = (index: number): string => SERIES[index % SERIES.length] ?? SERIES[0];

/** The value range a bar or line chart spans, always including zero. */
function range(data: readonly ChartPoint[]): { low: number; high: number } {
  const values = data.map((point) => point.value);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  return high === low ? { low, high: low + 1 } : { low, high };
}

const yOf = (value: number, low: number, high: number): number =>
  PAD.top + (VIEW_H - PAD.top - PAD.bottom) * (1 - (value - low) / (high - low));

export type Bar = { x: number; y: number; width: number; height: number; labelX: number };

/** One bar per point, from the zero line up or down. */
export function barLayout(data: readonly ChartPoint[]): { bars: Bar[]; baseline: number } {
  const { low, high } = range(data);
  const baseline = yOf(0, low, high);
  const slot = (VIEW_W - PAD.left - PAD.right) / Math.max(1, data.length);
  const width = Math.max(2, slot * 0.64);
  const bars = data.map((point, index) => {
    const x = PAD.left + slot * index + (slot - width) / 2;
    const y = yOf(point.value, low, high);
    return { x, y: Math.min(y, baseline), width, height: Math.abs(baseline - y), labelX: x + width / 2 };
  });
  return { bars, baseline };
}

/** The points of a line chart and its zero line. */
export function linePoints(data: readonly ChartPoint[]): { points: { x: number; y: number }[]; baseline: number } {
  const { low, high } = range(data);
  const span = VIEW_W - PAD.left - PAD.right;
  const step = data.length > 1 ? span / (data.length - 1) : 0;
  const points = data.map((point, index) => ({
    x: data.length > 1 ? PAD.left + step * index : VIEW_W / 2,
    y: yOf(point.value, low, high),
  }));
  return { points, baseline: yOf(0, low, high) };
}

export type Slice = { index: number; path: string; share: number };

const polar = (cx: number, cy: number, r: number, angle: number): string =>
  `${(cx + r * Math.sin(angle)).toFixed(2)} ${(cy - r * Math.cos(angle)).toFixed(2)}`;

/** One donut ring segment from `a0` to `a1` (radians, clockwise from the top). */
function ringPath(cx: number, cy: number, outer: number, inner: number, a0: number, a1: number): string {
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return [
    `M ${polar(cx, cy, outer, a0)}`,
    `A ${outer} ${outer} 0 ${large} 1 ${polar(cx, cy, outer, a1)}`,
    `L ${polar(cx, cy, inner, a1)}`,
    `A ${inner} ${inner} 0 ${large} 0 ${polar(cx, cy, inner, a0)}`,
    "Z",
  ].join(" ");
}

/** Donut slices of the positive values; none when they sum to zero. A whole ring is drawn as two halves. */
export function pieSlices(data: readonly ChartPoint[]): Slice[] {
  const total = data.reduce((sum, point) => sum + Math.max(0, point.value), 0);
  if (total <= 0) return [];
  const cx = VIEW_W / 2;
  const cy = VIEW_H / 2;
  const outer = VIEW_H / 2 - 12;
  const inner = outer * 0.58;
  const slices: Slice[] = [];
  let angle = 0;
  data.forEach((point, index) => {
    if (point.value <= 0) return;
    const share = point.value / total;
    const end = angle + share * Math.PI * 2;
    const path =
      share >= 0.9999
        ? `${ringPath(cx, cy, outer, inner, 0, Math.PI)} ${ringPath(cx, cy, outer, inner, Math.PI, Math.PI * 2)}`
        : ringPath(cx, cy, outer, inner, angle, end);
    slices.push({ index, path, share });
    angle = end;
  });
  return slices;
}

/** A value as the legend shows it: integers plain, others to at most two decimals. */
export const valueText = (value: number): string =>
  Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, "");
