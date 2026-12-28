// Verifies the avatar engine's motion, eye finder and shared WebGL context, and the maker's tuning, prompts and layer split, with a fake browser and no GPU.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gazeToward, isWebGLAvailable, mountAvatarEngine, sharedContextCount } from "../src/avatar/engine";
import {
  buildGrid,
  CLIPS,
  createMotion,
  EYE_SHAPES,
  findEyes,
  type Pose,
  resolveRig,
  sampleTrack,
} from "../src/avatar/engine-shaders";
import { applyTuneToPack, DEFAULT_TUNE, MAKER_PROMPTS, type Raster, splitLayers } from "../src/avatar/maker";
import type { AvatarPack } from "../src/avatar/types";

const PACK: AvatarPack = {
  format: "bot-avatar-pack",
  version: 1,
  rig: { maxYaw: 15, maxPitch: 12, idle: [0, 0] },
  layers: { back: "data:back", face: "data:face", eyes: "data:eyes", hair: "data:hair" },
};

const FRAME = 1 / 60;

/** Steps a motion until it rests, and returns each pose. */
function run(motion: ReturnType<typeof createMotion>): Pose[] {
  const poses: Pose[] = [];
  while (motion.active() && poses.length < 2000) poses.push(motion.step(FRAME));
  return poses;
}

describe("clips and expressions", () => {
  it("starts and ends every track at rest, inside its clip", () => {
    for (const clip of Object.values(CLIPS)) {
      for (const track of [clip.yaw, clip.pitch, clip.roll, clip.lift, clip.squash, clip.lid, clip.face?.weight]) {
        if (track === undefined) continue;
        expect(sampleTrack(track, 0)).toBe(0);
        expect(sampleTrack(track, clip.seconds)).toBe(0);
      }
    }
    expect(sampleTrack(CLIPS.blink.lid, 0.1)).toBe(1);
    expect(sampleTrack(undefined, 0.1)).toBe(0);
  });

  it("changes the eyes' shape only behind a closed lid", () => {
    const motion = createMotion("neutral", false);
    run(motion);
    motion.setExpression("angry");
    const poses = run(motion);
    const swapped = poses.findIndex((pose) => pose.cut === EYE_SHAPES.angry.cut);
    expect(poses[swapped].lid).toBeGreaterThan(0.9);
    expect(poses[swapped - 1].cut).toBe(0);
    expect(poses.at(-1)).toMatchObject(EYE_SHAPES.angry);
  });

  it("resolves a clip when it ends, when another replaces it and when the motion stops", async () => {
    const motion = createMotion("neutral", false);
    const replaced = motion.play("nod");
    const ended = motion.play("shake");
    await replaced;
    expect(Math.max(...run(motion).map((pose) => Math.abs(pose.yaw)))).toBeGreaterThan(10);
    await ended;
    const stopped = motion.play("happy");
    motion.stop();
    await stopped;
    expect(motion.active()).toBe(false);
  });

  it("moves the eyes before the head, swings the locks, then rests exactly on the target", () => {
    const motion = createMotion("neutral", false);
    motion.setLockSwing(1);
    motion.aim({ yaw: 15, pitch: 0, look: [0.06, 0] });
    const poses = run(motion);
    const arrival = (done: (pose: Pose) => boolean) => poses.findIndex(done);
    expect(arrival((pose) => pose.look[0] > 0.054)).toBeLessThan(arrival((pose) => pose.yaw > 13.5));
    expect(Math.min(...poses.map((pose) => pose.swing))).toBeLessThan(-0.01);
    expect(poses.length).toBeLessThan(400);
    expect(motion.step(FRAME)).toMatchObject({ yaw: 15, swing: 0, look: [0.06, 0] });
  });

  it("keeps expressions but no head or body motion under reduced motion", async () => {
    const motion = createMotion("neutral", true);
    motion.aim({ yaw: 15, pitch: 12, look: [0.06, 0.06] });
    const done = motion.play("happy");
    const poses = run(motion);
    await done;
    expect(poses.every((pose) => pose.yaw === 0 && pose.lift === 0 && pose.roll === 0 && pose.look[0] === 0)).toBe(
      true,
    );
    expect(Math.max(...poses.map((pose) => pose.bend))).toBe(EYE_SHAPES.happy.bend);
  });
});

describe("rig, grid and eyes", () => {
  it("clamps a rig and replaces values of another type", () => {
    const rig = resolveRig({ maxYaw: 90, hairDepth: Number.NaN, idle: [3, 4], depth: -1 });
    expect(rig).toMatchObject({ maxYaw: 18, hairDepth: 0.08, idle: [3, 4], depth: 0, eyeTint: null });
  });

  it("covers the square with a grid whose triangles name real corners", () => {
    const { uv, index } = buildGrid(4);
    expect(uv).toHaveLength(50);
    expect([...uv.slice(-2)]).toEqual([1, 1]);
    expect(index).toHaveLength(96);
    expect(Math.max(...index)).toBe(24);
  });

  it("finds two eyes, one visor or nothing", () => {
    const paint = (boxes: [number, number, number, number][]) => {
      const data = new Uint8ClampedArray(64 * 64 * 4);
      for (const [x0, y0, x1, y1] of boxes) {
        for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) data[(y * 64 + x) * 4 + 3] = 255;
      }
      return findEyes(data, 64, 64);
    };
    const pair = paint([
      [16, 30, 23, 39],
      [40, 28, 47, 37],
    ]);
    expect(pair?.paired).toBe(true);
    expect(pair?.left.slice(0, 2)).toEqual([20 / 64, 35 / 64]);
    expect(pair?.right.slice(0, 2)).toEqual([44 / 64, 33 / 64]);
    expect(pair?.split).toBe(0.5);
    expect(paint([[10, 30, 50, 34]])?.paired).toBe(false);
    expect(paint([])).toBeUndefined();
  });

  it("turns a pointer offset into a gaze that stops at the edge of its reach", () => {
    expect(gazeToward(50, -25, [100, 50])).toEqual([0.5, -0.5]);
    expect(gazeToward(900, -900, [100, 50])).toEqual([1, -1]);
  });
});

/** A browser of one page: canvases, a counting WebGL, images that load when told, and frames that run when told. */
function fakeBrowser(webgl: boolean) {
  const state = { opened: 0, lost: 0, draws: 0, textures: 0 };
  const frames = new Map<number, (now: number) => void>();
  const images: { onload?: () => void; onerror?: () => void; src?: string }[] = [];
  const listeners = new Map<string, (event: { clientX: number; clientY: number }) => void>();
  const contextLost: (() => void)[] = [];
  let ids = 0;
  const gl = () => {
    state.opened += 1;
    const calls = new Map<string, () => unknown>([
      [
        "getExtension",
        () => ({
          loseContext: () => {
            state.lost += 1;
          },
        }),
      ],
      [
        "drawElements",
        () => {
          state.draws += 1;
        },
      ],
      [
        "createTexture",
        () => {
          state.textures += 1;
          return {};
        },
      ],
      [
        "deleteTexture",
        () => {
          state.textures -= 1;
        },
      ],
    ]);
    return new Proxy(
      {},
      {
        get: (_, name) => (String(name) === String(name).toUpperCase() ? 1 : (calls.get(String(name)) ?? (() => ({})))),
      },
    );
  };
  const pen = {
    drawImage: () => {},
    clearRect: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray(512 * 512 * 4).fill(255) }),
  };
  /** `Object.create(null)` is untyped, so a fake stands where the engine wants a real canvas. */
  const canvas = (): HTMLCanvasElement => {
    let context: unknown;
    return Object.assign(Object.create(null), {
      width: 36,
      height: 36,
      clientWidth: 36,
      clientHeight: 36,
      getContext: (kind: string) => {
        if (kind === "2d") return pen;
        context ??= webgl ? gl() : null;
        return context;
      },
      closest: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 36, height: 36 }),
      addEventListener: (name: string, listener: () => void) => {
        if (name === "webglcontextlost") contextLost.push(listener);
        else listeners.set(name, listener);
      },
      removeEventListener: (name: string) => listeners.delete(name),
    });
  };
  vi.stubGlobal("window", { devicePixelRatio: 2, innerWidth: 800, innerHeight: 600 });
  vi.stubGlobal("document", { createElement: canvas, documentElement: canvas() });
  vi.stubGlobal("Image", function FakeImage() {
    const image = {};
    images.push(image);
    return image;
  });
  vi.stubGlobal("requestAnimationFrame", (frame: (now: number) => void) => {
    ids += 1;
    frames.set(ids, frame);
    return ids;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  let now = 0;
  return {
    state,
    canvas,
    frames,
    images,
    listeners,
    loseContext: () => contextLost.at(-1)?.(),
    load: async (event: "onload" | "onerror" = "onload") => {
      for (const image of images.splice(0)) image[event]?.();
      // The engine's load is a chain of promises; a macrotask turn lets all of it settle.
      await vi.advanceTimersByTimeAsync(0);
    },
    /** Runs frames until none is asked for, and returns how many ran. */
    settle: () => {
      let count = 0;
      while (frames.size > 0 && count < 2000) {
        const due = [...frames.values()];
        frames.clear();
        now += 16;
        for (const frame of due) frame(now);
        count += 1;
      }
      return count;
    },
  };
}

describe("mountAvatarEngine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("falls back once and stays inert with no WebGL", async () => {
    const browser = fakeBrowser(false);
    const onFallback = vi.fn();
    const handle = mountAvatarEngine({ canvas: browser.canvas(), pack: PACK, onFallback });
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(sharedContextCount()).toBe(0);
    await handle.play("nod");
    handle.dispose();
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it("shares one context between many avatars and gives it back with the last", async () => {
    const browser = fakeBrowser(true);
    const handles = Array.from({ length: 24 }, () => mountAvatarEngine({ canvas: browser.canvas(), pack: PACK }));
    expect(browser.state.opened).toBe(1);
    expect(sharedContextCount()).toBe(1);
    expect(isWebGLAvailable()).toBe(true);
    await browser.load();
    expect(browser.state.textures).toBe(24 * 4);
    for (const handle of handles.slice(1)) handle.dispose();
    expect(sharedContextCount()).toBe(1);
    handles[0].dispose();
    handles[0].dispose();
    expect(sharedContextCount()).toBe(0);
    expect(browser.state).toMatchObject({ opened: 1, lost: 1, textures: 0 });
    expect(browser.frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks for no frame at rest and wakes for a pointer, an expression and the idle blink", async () => {
    const browser = fakeBrowser(true);
    const canvas = browser.canvas();
    const handle = mountAvatarEngine({ canvas, pack: PACK });
    expect([canvas.width, canvas.height]).toEqual([72, 72]);
    await browser.load();
    expect(browser.settle()).toBeLessThan(2000);
    expect(browser.frames.size).toBe(0);
    browser.listeners.get("pointermove")?.({ clientX: 36, clientY: 18 });
    expect(browser.settle()).toBeGreaterThan(10);
    handle.setExpression("happy");
    expect(browser.settle()).toBeGreaterThan(5);
    await vi.advanceTimersByTimeAsync(6300);
    expect(browser.settle()).toBeGreaterThan(5);
    handle.setReducedMotion(true);
    browser.settle();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(browser.frames.size).toBe(0);
    handle.dispose();
  });

  it("keeps the textures when only the rig changes, and drops the old ones for new images", async () => {
    const browser = fakeBrowser(true);
    const handle = mountAvatarEngine({ canvas: browser.canvas(), pack: PACK });
    await browser.load();
    handle.setPack(applyTuneToPack(PACK, { depth: 1.5 }));
    expect(browser.images).toHaveLength(0);
    handle.setPack({ ...PACK, layers: { face: "data:other" } });
    expect(browser.images).toHaveLength(1);
    await browser.load();
    expect(browser.state.textures).toBe(1);
    handle.dispose();
  });

  it("falls back and settles a playing clip when a layer fails or the context is lost", async () => {
    const browser = fakeBrowser(true);
    const broken = vi.fn();
    const played = mountAvatarEngine({ canvas: browser.canvas(), pack: PACK, onFallback: broken }).play("nod");
    await browser.load("onerror");
    await played;
    expect(broken).toHaveBeenCalledTimes(1);
    const lost = [vi.fn(), vi.fn()];
    for (const onFallback of lost) mountAvatarEngine({ canvas: browser.canvas(), pack: PACK, onFallback });
    browser.loseContext();
    for (const onFallback of lost) expect(onFallback).toHaveBeenCalledTimes(1);
    expect(sharedContextCount()).toBe(0);
  });
});

describe("maker", () => {
  it("maps the tuning into the rig inside the engine's limits, the same on a second pass", () => {
    const tuned = applyTuneToPack(PACK, { ...DEFAULT_TUNE, turnRange: 40, depth: 9, eyeScale: 0.1, hairDepth: -1 });
    expect(tuned.rig).toMatchObject({
      maxYaw: 18,
      maxPitch: 18,
      depth: 1.5,
      eyeScale: 0.7,
      hairDepth: 0,
      idle: [0, 0],
    });
    expect(applyTuneToPack(tuned, {})).toEqual(tuned);
    expect(PACK.rig).not.toHaveProperty("depth");
    expect(resolveRig(tuned.rig).depth).toBe(1.5);
  });

  it("asks for a straight portrait on one key colour and for the same picture without its front hair", () => {
    expect(MAKER_PROMPTS.front).toContain("#00FF00");
    expect(MAKER_PROMPTS.noFrontHair).toMatch(/bangs/);
    expect(MAKER_PROMPTS.noFrontHair).toContain("#00FF00");
    expect(MAKER_PROMPTS.recolor).not.toBe("");
  });

  const [GREEN, HAIR, SKIN, EYE, BANGS] = [
    [0, 255, 0],
    [90, 50, 30],
    [250, 220, 200],
    [20, 20, 60],
    [150, 90, 50],
  ];
  /** A 128 px portrait: back hair, a face with two eyes, and bangs when asked. */
  const portrait = (bangs: boolean): Raster => {
    const data = new Uint8ClampedArray(128 * 128 * 4);
    for (let y = 0; y < 128; y += 1) {
      for (let x = 0; x < 128; x += 1) {
        const far = Math.hypot(x - 64, y - 64);
        const eye = Math.hypot(Math.abs(x - 64) - 13, y - 62) < 5;
        const onFace = Math.hypot(x - 64, (y - 66) * 0.95) < 30;
        const color = far > 46 ? GREEN : bangs && onFace && y < 52 ? BANGS : eye ? EYE : onFace ? SKIN : HAIR;
        data.set([...color, 255], (y * 128 + x) * 4);
      }
    }
    return { data, width: 128, height: 128 };
  };
  const at = (layer: Raster | undefined, x: number, y: number) =>
    layer && [...layer.data.subarray((y * 128 + x) * 4, (y * 128 + x) * 4 + 4)];

  it("splits a portrait into hair, eyes, a face without eyes and a back without a face", () => {
    const layers = splitLayers(portrait(true), portrait(false));
    expect(at(layers.flat, 2, 2)?.[3]).toBe(0);
    expect(at(layers.flat, 64, 45)).toEqual([...BANGS, 255]);
    expect(at(layers.hair, 64, 45)).toEqual([...BANGS, 255]);
    expect(at(layers.hair, 64, 75)?.[3]).toBe(0);
    expect(at(layers.eyes, 51, 62)).toEqual([...EYE, 255]);
    expect(at(layers.eyes, 64, 62)?.[3]).toBe(0);
    expect(at(layers.face, 51, 62)).toEqual([...SKIN, 255]);
    expect(at(layers.face, 64, 45)).toEqual([...SKIN, 255]);
    expect(at(layers.face, 22, 64)?.[3]).toBe(0);
    expect(at(layers.back, 64, 66)).toEqual([...HAIR, 255]);
  });

  it("uses the owner's skin colour, and says so when no face matches it", () => {
    expect(() => splitLayers(portrait(true), portrait(false), [0, 0, 255])).toThrow(/No face was found/);
  });
});
