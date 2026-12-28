// The browser avatar maker (k-avatar-1): splits two pictures of one character, with and without its front hair,
// into the layers of an `AvatarPack`. It is all Canvas 2D arithmetic on the owner's machine: no picture is sent
// anywhere and no model is called. The steps work on plain `Raster` pixels, so a test needs no canvas.
//
// Callers: `AvatarMakerDialog.tsx` imports this module only once the maker is opened.
import { clamp, RIG_LIMITS } from "./engine-shaders";
import type { AvatarPack, AvatarPackLayers, MakerPrompts, MakerSplitInput, MakerTuneValues } from "./types";

/** The side of every picture and layer, in pixels. */
const SIZE = 512;
/** The gateway stores at most 2 MB for one avatar (`bot-avatar-schema.ts`); the rest of the JSON needs a little of it. */
const MAX_LAYER_CHARS = 2 * 1024 * 1024 - 16 * 1024;
/** Sides tried in turn until the layers fit the limit: a browser without WebP export makes far larger PNGs. */
const EXPORT_SIZES = [512, 384, 256] as const;
/** How far a skin pixel may be from the skin colour, as a distance in RGB. */
const SKIN_TOLERANCE = 60;
/** Background pixels are closer to the key colour than the first distance; character pixels are past the second. */
const KEY_EDGE = [48, 120] as const;
/** A front-hair pixel differs by at least this much between the two pictures. */
const HAIR_DIFFERENCE = 48;

export const MAKER_PROMPTS: MakerPrompts = {
  front: [
    "Square 1:1 portrait of one original character, head and shoulders, facing the viewer exactly straight on.",
    "Head upright and centred, symmetrical pose, the whole hairstyle inside the frame with a small margin.",
    "Both eyes open and fully visible, calm closed mouth, even soft lighting with no cast shadow.",
    "Clean flat-colour illustration with crisp outlines and simple two-tone shading.",
    "The background is one solid, uniform pure green (#00FF00) with no gradient, texture, glow or shadow.",
    "Use no green anywhere on the character. No text, no watermark, no border.",
  ].join(" "),
  noFrontHair: [
    "Edit the attached portrait and change one thing only: remove the front hair.",
    "Take away the bangs and the locks that hang in front of the face and shoulders, and show the plain forehead,",
    "temples and cheeks behind them in the same skin colour.",
    "Keep the hair behind the head, the ears, the face, the eyes, the clothes, the pose, the size and the position",
    "pixel for pixel the same, so the two pictures line up when they are stacked.",
    "Keep the same solid pure green (#00FF00) background. No text, no watermark, no border.",
  ].join(" "),
  recolor: [
    "Edit the attached portrait and change one thing only: paint all of the front hair, meaning the bangs and the",
    "locks that hang in front of the face and shoulders, as one flat solid magenta (#FF00FF) shape with no shading.",
    "Leave the hair behind the head in its own colour.",
    "Keep everything else, the size and the position pixel for pixel the same, on the same solid background.",
  ].join(" "),
};

export const DEFAULT_TUNE: MakerTuneValues = {
  depth: 1,
  hairDepth: 0.08,
  turnRange: 15,
  eyeScale: 1,
  eyeRange: 0.06,
  lockSwing: 0.5,
};

/** Writes the tuning values into a pack's rig, each inside the range the engine draws cleanly; a value left out stays. */
export function applyTuneToPack(pack: AvatarPack, tune: Partial<MakerTuneValues>): AvatarPack {
  const rig = { ...pack.rig };
  for (const key of ["depth", "hairDepth", "eyeScale", "eyeRange", "lockSwing"] as const) {
    const value = tune[key];
    if (value !== undefined && Number.isFinite(value)) rig[key] = clamp(value, RIG_LIMITS[key]);
  }
  const { turnRange } = tune;
  if (turnRange !== undefined && Number.isFinite(turnRange)) {
    rig.maxYaw = clamp(turnRange, RIG_LIMITS.maxYaw);
    // A head nods through a smaller angle than it turns.
    rig.maxPitch = clamp(turnRange * 0.8, RIG_LIMITS.maxPitch);
  }
  return { ...pack, rig };
}

/** Pixels as `ImageData` holds them: RGBA, row by row. */
export type Raster = { data: Uint8ClampedArray; width: number; height: number };
type Rgb = [number, number, number];
/** One value for each pixel; 0 is outside. */
type Mask = Uint8Array;

const rgbAt = ({ data }: Raster, pixel: number): Rgb => [data[pixel * 4], data[pixel * 4 + 1], data[pixel * 4 + 2]];
const distance = (a: Rgb, b: Rgb): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const blank = ({ width, height }: Raster): Raster => ({
  data: new Uint8ClampedArray(width * height * 4),
  width,
  height,
});

/** The background colour: the median of the four corners. Undefined when the corners are already transparent. */
export function sampleKey(image: Raster): Rgb | undefined {
  const { data, width, height } = image;
  const patch = Math.max(2, Math.round(width / 64));
  const near = Array.from({ length: patch * patch }, (_, i) => [i % patch, Math.floor(i / patch)]);
  const corners = near.flatMap(([x, y]) => [
    y * width + x,
    y * width + width - 1 - x,
    (height - 1 - y) * width + x,
    (height - 1 - y) * width + width - 1 - x,
  ]);
  const solid = corners.filter((pixel) => data[pixel * 4 + 3] > 128);
  if (solid.length < corners.length / 2) return undefined;
  const median = (channel: number): number =>
    solid.map((pixel) => data[pixel * 4 + channel]).sort((a, b) => a - b)[Math.floor(solid.length / 2)];
  return [median(0), median(1), median(2)];
}

/** The picture without its background; an edge pixel keeps its own colour once the key's share is taken out. */
export function removeKey(image: Raster, key: Rgb | undefined): Raster {
  if (key === undefined) return image;
  const out = blank(image);
  for (let pixel = 0; pixel < image.width * image.height; pixel += 1) {
    const color = rgbAt(image, pixel);
    const alpha = clamp((distance(color, key) - KEY_EDGE[0]) / (KEY_EDGE[1] - KEY_EDGE[0]), [0, 1]);
    if (alpha === 0) continue;
    const own = color.map((value, i) => (value - (1 - alpha) * key[i]) / alpha);
    out.data.set([...own, alpha * image.data[pixel * 4 + 3]], pixel * 4);
  }
  return out;
}

/** The connected groups of a mask's pixels, each a list of pixel numbers. */
export function components(mask: Mask, width: number): number[][] {
  const left = Uint8Array.from(mask);
  const found: number[][] = [];
  for (let start = 0; start < left.length; start += 1) {
    if (left[start] === 0) continue;
    const group = [start];
    left[start] = 0;
    // The list grows while it is read: each pixel adds its unvisited neighbours.
    for (const pixel of group) {
      const x = pixel % width;
      const beside = [x > 0 ? pixel - 1 : -1, x < width - 1 ? pixel + 1 : -1, pixel - width, pixel + width];
      for (const next of beside) {
        if (next < 0 || next >= left.length || left[next] === 0) continue;
        left[next] = 0;
        group.push(next);
      }
    }
    found.push(group);
  }
  return found;
}

/** A mask grown by `reach` pixels on each side. */
function grow(mask: Mask, width: number, reach: number): Mask {
  const out = new Uint8Array(mask.length);
  mask.forEach((value, pixel) => {
    if (value === 0) return;
    const x = pixel % width;
    for (let dy = -reach; dy <= reach; dy += 1) {
      const row = pixel - x + dy * width;
      if (row < 0 || row >= mask.length) continue;
      out.fill(1, row + Math.max(0, x - reach), row + Math.min(width - 1, x + reach) + 1);
    }
  });
  return out;
}

/** The front hair: where the two pictures differ, without the specks a redrawn picture leaves elsewhere. */
export function hairMask(front: Raster, noHair: Raster): Mask {
  const { width, height } = front;
  const differs = Uint8Array.from({ length: width * height }, (_, pixel) => {
    const [a, b] = [front.data[pixel * 4 + 3], noHair.data[pixel * 4 + 3]];
    if (a < 24) return 0;
    return b < 24 || distance(rgbAt(front, pixel), rgbAt(noHair, pixel)) > HAIR_DIFFERENCE ? 1 : 0;
  });
  const out = new Uint8Array(differs.length);
  for (const group of components(differs, width)) {
    if (group.length < differs.length * 0.0015) continue;
    for (const pixel of group) out[pixel] = 1;
  }
  return grow(out, width, 1);
}

/** The skin colour: the most common colour in the middle of the face. */
export function detectSkin(image: Raster): Rgb {
  const { width, height, data } = image;
  const votes = new Map<number, { count: number; sum: Rgb }>();
  for (let y = Math.round(height * 0.3); y < height * 0.65; y += 1) {
    for (let x = Math.round(width * 0.36); x < width * 0.64; x += 1) {
      const pixel = y * width + x;
      if (data[pixel * 4 + 3] < 200) continue;
      const color = rgbAt(image, pixel);
      const bin = (color[0] >> 4) * 256 + (color[1] >> 4) * 16 + (color[2] >> 4);
      const vote = votes.get(bin) ?? { count: 0, sum: [0, 0, 0] };
      vote.count += 1;
      color.forEach((value, i) => {
        vote.sum[i] += value;
      });
      votes.set(bin, vote);
    }
  }
  const [best] = [...votes.values()].sort((a, b) => b.count - a.count);
  if (best === undefined) throw new Error("The middle of the picture is empty: use a centred portrait.");
  return [best.sum[0] / best.count, best.sum[1] / best.count, best.sum[2] / best.count];
}

/** The face: the largest patch of skin, filled from side to side on each row so the eyes and mouth are inside. */
export function faceMask(image: Raster, skin: Rgb, tolerance: number): Mask {
  const { width, height, data } = image;
  const isSkin = Uint8Array.from({ length: width * height }, (_, pixel) =>
    data[pixel * 4 + 3] > 128 && distance(rgbAt(image, pixel), skin) < tolerance ? 1 : 0,
  );
  const [largest] = components(isSkin, width).sort((a, b) => b.length - a.length);
  if (largest === undefined || largest.length < width * height * 0.01) {
    throw new Error("No face was found: pick the skin colour by hand or raise its tolerance.");
  }
  const spans = new Map<number, [number, number]>();
  for (const pixel of largest) {
    const [x, y] = [pixel % width, Math.floor(pixel / width)];
    const [from, to] = spans.get(y) ?? [x, x];
    spans.set(y, [Math.min(from, x), Math.max(to, x)]);
  }
  const out = new Uint8Array(width * height);
  for (const [y, [from, to]] of spans) out.fill(1, y * width + from, y * width + to + 1);
  return out;
}

/** Both eyes inside the face, or undefined when there is not one on each side: then they stay part of the face. */
export function eyeMask(image: Raster, face: Mask, skin: Rgb, tolerance: number): Mask | undefined {
  const { width } = image;
  const inside = [...face.keys()].filter((pixel) => face[pixel] === 1);
  const rows = inside.map((pixel) => Math.floor(pixel / width));
  const [top, bottom] = [rows[0], rows[rows.length - 1]];
  const middle = inside.reduce((sum, pixel) => sum + (pixel % width), 0) / inside.length;
  const features = Uint8Array.from(face, (value, pixel) =>
    value === 1 && distance(rgbAt(image, pixel), skin) > tolerance ? 1 : 0,
  );
  const blobs = components(features, width).flatMap((group) => {
    const xs = group.map((pixel) => pixel % width);
    const ys = group.map((pixel) => Math.floor(pixel / width));
    const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
    const at = (mean(ys) - top) / Math.max(1, bottom - top);
    // The band between the brows and the mouth, for a face whose skin may run down into the neck.
    if (group.length < inside.length * 0.002 || at < 0.18 || at > 0.68) return [];
    const [x0, x1] = xs.reduce(([low, high], x) => [Math.min(low, x), Math.max(high, x)], [width, 0]);
    const [y0, y1] = ys.reduce(([low, high], y) => [Math.min(low, y), Math.max(high, y)], [image.height, 0]);
    return [{ size: group.length, x: mean(xs), box: { x0, x1, y0, y1 } }];
  });
  const largest = (side: (x: number) => boolean) =>
    blobs.filter((blob) => side(blob.x)).sort((a, b) => b.size - a.size)[0];
  const pair = [largest((x) => x < middle), largest((x) => x >= middle)];
  if (pair.some((blob) => blob === undefined)) return undefined;
  const out = new Uint8Array(face.length);
  // The whole box around an eye, so its white and its glint, which can look like skin, go with it.
  for (const { box } of pair) {
    const [rx, ry] = [(box.x1 - box.x0) / 2 + 2, (box.y1 - box.y0) / 2 + 2];
    const [cx, cy] = [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2];
    for (let y = Math.max(0, box.y0 - 2); y <= Math.min(image.height - 1, box.y1 + 2); y += 1) {
      for (let x = Math.max(0, box.x0 - 2); x <= Math.min(width - 1, box.x1 + 2); x += 1) {
        const corner = ((x - cx) / rx) ** 4 + ((y - cy) / ry) ** 4;
        const pixel = y * width + x;
        if (face[pixel] === 1 && (corner <= 1 || features[pixel] === 1)) out[pixel] = 1;
      }
    }
  }
  return out;
}

/** The picture's pixels inside a mask, and nothing else. */
export function cut(image: Raster, mask: Mask): Raster {
  const out = blank(image);
  mask.forEach((value, pixel) => {
    if (value === 1) out.data.set(image.data.subarray(pixel * 4, pixel * 4 + 4), pixel * 4);
  });
  return out;
}

/** The picture with a mask's pixels painted over from both ends of each row, so a layer that moves uncovers no second copy. */
export function paintOver(image: Raster, mask: Mask): Raster {
  const { width, height } = image;
  const out: Raster = { data: Uint8ClampedArray.from(image.data), width, height };
  const edge = (pixel: number, inRow: boolean): number[] | undefined =>
    inRow && image.data[pixel * 4 + 3] > 128 ? [...image.data.subarray(pixel * 4, pixel * 4 + 4)] : undefined;
  for (let start = 0; start < mask.length; start += 1) {
    const x = start % width;
    if (mask[start] === 0 || (x > 0 && mask[start - 1] === 1)) continue;
    let end = start;
    while ((end + 1) % width !== 0 && mask[end + 1] === 1) end += 1;
    const before = edge(start - 1, x > 0);
    const after = edge(end + 1, (end + 1) % width !== 0);
    const [from, to] = [before ?? after ?? [0, 0, 0, 0], after ?? before ?? [0, 0, 0, 0]];
    for (let pixel = start; pixel <= end; pixel += 1) {
      const u = (pixel - start + 1) / (end - start + 2);
      out.data.set(
        from.map((value, i) => value + (to[i] - value) * u),
        pixel * 4,
      );
    }
  }
  return out;
}

/** The layers of one character from its two pictures, background included. */
export function splitLayers(
  frontImage: Raster,
  noHairImage: Raster,
  skinOverride?: Rgb,
  tolerance = SKIN_TOLERANCE,
): { [key in keyof AvatarPackLayers]: Raster } & { face: Raster; flat: Raster } {
  const flat = removeKey(frontImage, sampleKey(frontImage));
  const bare = removeKey(noHairImage, sampleKey(noHairImage));
  const skin = skinOverride ?? detectSkin(bare);
  const face = faceMask(bare, skin, tolerance);
  const eyes = eyeMask(bare, face, skin, tolerance);
  return {
    // One pixel past the face on each side, so the fill starts from hair and not from the face's own outline.
    back: paintOver(bare, grow(face, bare.width, 1)),
    face: cut(eyes === undefined ? bare : paintOver(bare, eyes), face),
    ...(eyes === undefined ? {} : { eyes: cut(bare, eyes) }),
    hair: cut(flat, hairMask(flat, bare)),
    flat,
  };
}

function makeCanvas(side: number): { canvas: HTMLCanvasElement; pen: CanvasRenderingContext2D } {
  const canvas = document.createElement("canvas");
  canvas.width = side;
  canvas.height = side;
  const pen = canvas.getContext("2d", { willReadFrequently: true });
  if (pen === null) throw new Error("This browser cannot draw the pictures.");
  return { canvas, pen };
}

/** A picture's pixels on the square, cropped to its centre when it is not square itself. */
function readImage(image: MakerSplitInput["frontImage"]): Raster {
  const { pen } = makeCanvas(SIZE);
  const { width, height } =
    "naturalWidth" in image ? { width: image.naturalWidth, height: image.naturalHeight } : image;
  const side = Math.min(width, height);
  if (side === 0) throw new Error("A picture is empty or did not load.");
  pen.drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, SIZE, SIZE);
  return pen.getImageData(0, 0, SIZE, SIZE);
}

/** A layer as a data URL of the given side: WebP, or the PNG a browser gives when it cannot write WebP. */
function exportLayer(layer: Raster, side: number): string {
  const full = makeCanvas(SIZE);
  const pixels = full.pen.createImageData(SIZE, SIZE);
  pixels.data.set(layer.data);
  full.pen.putImageData(pixels, 0, 0);
  if (side === SIZE) return full.canvas.toDataURL("image/webp", 0.92);
  const small = makeCanvas(side);
  small.pen.drawImage(full.canvas, 0, 0, side, side);
  return small.canvas.toDataURL("image/webp", 0.92);
}

/** Splits the two pictures into a tuned pack that fits the gateway's size limit. */
export async function buildPackFromImages(input: MakerSplitInput): Promise<AvatarPack> {
  const { frontImage, noHairImage, name, skinOverride, skinTolerance, tune } = input;
  const layers = splitLayers(readImage(frontImage), readImage(noHairImage), skinOverride, skinTolerance);
  for (const side of EXPORT_SIZES) {
    const urls: AvatarPackLayers = { face: exportLayer(layers.face, side), flat: exportLayer(layers.flat, side) };
    for (const key of ["back", "eyes", "hair"] as const) {
      const layer = layers[key];
      if (layer !== undefined) urls[key] = exportLayer(layer, side);
    }
    if (Object.values(urls).reduce((sum, url) => sum + url.length, 0) > MAX_LAYER_CHARS) continue;
    const pack: AvatarPack = {
      format: "bot-avatar-pack",
      version: 1,
      ...(name === undefined ? {} : { name: name.slice(0, 80) }),
      created: new Date().toISOString(),
      rig: { idle: [8, -4], backDepth: 0.08 },
      layers: urls,
    };
    return applyTuneToPack(pack, { ...DEFAULT_TUNE, ...tune });
  }
  throw new Error("The avatar is larger than 2 MB even at its smallest size: use simpler pictures.");
}
