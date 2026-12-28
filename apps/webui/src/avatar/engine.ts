// homeAgent's 2.5D avatar engine (k-avatar-1). Every mounted avatar draws through one offscreen WebGL context and
// copies its frame to its own 2D canvas, because a browser drops old contexts after about sixteen. An avatar asks
// for frames only while something moves; a resting one costs nothing.
//
// Callers: `BotAvatar.tsx` mounts one engine per canvas. Every way WebGL or a layer image can fail ends in one
// `onFallback` call, after which the handle does nothing and the wrapper shows the static image. A test replaces
// `document`, `window`, `Image` and the frame functions.
import {
  buildGrid,
  clamp,
  createMotion,
  type Eyes,
  FRAGMENT,
  findEyes,
  type Pose,
  type Rig,
  resolveRig,
  VERTEX,
} from "./engine-shaders";
import type { AvatarEngineHandle, AvatarEngineOptions, AvatarPack, AvatarTrackMode } from "./types";

/** The side of every layer's texture: a power of two, which WebGL 1 needs for mipmaps. */
const LAYER_PX = 512;
/** The largest side an avatar is drawn at, in device pixels. */
const MAX_DRAW_PX = 1024;
/** An idle avatar blinks after this many milliseconds, plus a random part of the second number. */
const BLINK_WAIT_MS = [2600, 3600] as const;
const LAYERS: readonly LayerName[] = ["back", "face", "eyes", "hair"];

type LayerName = "back" | "face" | "eyes" | "hair";
type Textures = { [key in LayerName]?: WebGLTexture };

/** Builds the one program and grid on `gl`. Throws when the driver refuses them; `join` then falls back. */
function createRenderer(gl: WebGLRenderingContext) {
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, FRAGMENT],
  ] as const) {
    const shader = gl.createShader(type);
    if (shader === null) throw new Error("the avatar shader could not be created");
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("the avatar shader did not link");
  gl.useProgram(program);
  const grid = buildGrid(28);
  const buffers = [gl.createBuffer(), gl.createBuffer()];
  gl.bindBuffer(gl.ARRAY_BUFFER, buffers[0]);
  gl.bufferData(gl.ARRAY_BUFFER, grid.uv, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers[1]);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, grid.index, gl.STATIC_DRAW);
  const uv = gl.getAttribLocation(program, "aUv");
  gl.enableVertexAttribArray(uv);
  gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.clearColor(0, 0, 0, 0);
  const names = [
    "uTurn",
    "uBody",
    "uRelief",
    "uIsEyes",
    "uLeft",
    "uRight",
    "uSplit",
    "uShape",
    "uLook",
    "uTint",
    "uDim",
  ];
  const places = new Map(names.map((name) => [name, gl.getUniformLocation(program, name)]));
  const at = (name: string): WebGLUniformLocation | null => places.get(name) ?? null;

  return {
    /** A layer's texture. Mipmaps keep a 512 px layer clean on a 36 px avatar. */
    upload(source: HTMLCanvasElement): WebGLTexture {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.generateMipmap(gl.TEXTURE_2D);
      return texture;
    },
    /** Draws the layers back to front into the lower left `width` x `height` pixels. */
    draw(textures: Textures, eyes: Eyes | undefined, pose: Pose, rig: Rig, width: number, height: number): void {
      const radians = Math.PI / 180;
      gl.viewport(0, 0, width, height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform3f(at("uTurn"), pose.yaw * radians, pose.pitch * radians, pose.roll * radians);
      gl.uniform2f(at("uBody"), pose.lift, pose.squash);
      gl.uniform4f(at("uShape"), Math.min(pose.lid, 1), pose.bend, pose.cut, rig.eyeScale);
      gl.uniform2f(at("uLook"), pose.look[0], pose.look[1]);
      const [r, g, b] = rig.eyeTint ?? [0, 0, 0];
      gl.uniform4f(at("uTint"), r / 255, g / 255, b / 255, rig.eyeTint === null ? 0 : 1);
      if (eyes !== undefined) {
        gl.uniform4f(at("uLeft"), ...eyes.left);
        gl.uniform4f(at("uRight"), ...eyes.right);
        gl.uniform2f(at("uSplit"), eyes.split, eyes.paired ? 1 : 0);
      }
      const layer = (name: LayerName, height: number, rise: number, swing = 0, size = 1, dim = 1): void => {
        const texture = textures[name];
        if (texture === undefined) return;
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform1f(at("uIsEyes"), name === "eyes" ? 1 : 0);
        gl.uniform4f(at("uRelief"), height, rise, swing, size);
        gl.uniform1f(at("uDim"), dim);
        gl.drawElements(gl.TRIANGLES, grid.index.length, gl.UNSIGNED_SHORT, 0);
      };
      const dome = 0.45 * rig.depth;
      // The back is drawn twice: a darker shell far behind it fills the rim that a turn uncovers.
      layer("back", -dome * 0.9, -rig.backDepth * 2, pose.swing * 0.5, 0.98, 0.8);
      layer("back", -dome * 0.2, -rig.backDepth, pose.swing * 0.7);
      layer("face", dome, 0);
      if (eyes !== undefined) layer("eyes", dome, 0.01);
      layer("hair", dome, rig.hairDepth * 2, pose.swing);
    },
    dispose(): void {
      for (const buffer of buffers) gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    },
  };
}

type Shared = {
  canvas: HTMLCanvasElement;
  gl: WebGLRenderingContext;
  renderer: ReturnType<typeof createRenderer>;
  /** Each mounted avatar's way to its fallback, called when the context is lost. */
  members: Set<() => void>;
  onLost: () => void;
};

let shared: Shared | undefined;
let available: boolean | undefined;

function openContext(): { canvas: HTMLCanvasElement; gl: WebGLRenderingContext } | undefined {
  if (typeof document === "undefined") return undefined;
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl", { alpha: true, antialias: false, premultipliedAlpha: true });
  return gl === null ? undefined : { canvas, gl };
}

/** Gives the context back at once; a dropped canvas would hold it until the next garbage collection. */
const closeContext = (gl: WebGLRenderingContext): void => gl.getExtension("WEBGL_lose_context")?.loseContext();

/** Whether the current browser environment can create a shared offscreen WebGL context. */
export function isWebGLAvailable(): boolean {
  if (shared !== undefined) return true;
  if (typeof document === "undefined") return false;
  if (available === undefined) {
    const probe = openContext();
    available = probe !== undefined;
    if (probe !== undefined) closeContext(probe.gl);
  }
  return available;
}

/** Number of live offscreen WebGL contexts held by the shared pool (must stay <= 1). */
export function sharedContextCount(): number {
  return Number(shared !== undefined);
}

/** Joins the shared context, opening it for the first avatar. Undefined when this browser gives none. */
function join(member: () => void): Shared | undefined {
  if (shared === undefined) {
    const opened = openContext();
    if (opened === undefined) return undefined;
    const { canvas, gl } = opened;
    try {
      const onLost = () => {
        const members = [...(shared?.members ?? [])];
        for (const fail of members) fail();
      };
      shared = { canvas, gl, renderer: createRenderer(gl), members: new Set(), onLost };
      canvas.addEventListener("webglcontextlost", onLost);
    } catch {
      // The driver refused the shaders: the same fallback as a browser without WebGL.
      closeContext(gl);
      return undefined;
    }
  }
  shared.members.add(member);
  return shared;
}

/** Leaves the shared context; the last avatar to leave closes it. */
function leave(pool: Shared, member: () => void): void {
  pool.members.delete(member);
  if (pool.members.size > 0) return;
  pool.canvas.removeEventListener("webglcontextlost", pool.onLost);
  pool.renderer.dispose();
  closeContext(pool.gl);
  if (shared === pool) shared = undefined;
}

/** A layer's image on a canvas of the texture size; an SVG has no pixels of its own until it is drawn. */
async function rasterize(url: string): Promise<HTMLCanvasElement> {
  const image = new Image();
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("an avatar layer did not load"));
    image.src = url;
  });
  const canvas = document.createElement("canvas");
  canvas.width = LAYER_PX;
  canvas.height = LAYER_PX;
  canvas.getContext("2d", { willReadFrequently: true })?.drawImage(image, 0, 0, LAYER_PX, LAYER_PX);
  return canvas;
}

const eyesOf = (canvas: HTMLCanvasElement | undefined): Eyes | undefined => {
  const pixels = canvas?.getContext("2d")?.getImageData(0, 0, LAYER_PX, LAYER_PX);
  return pixels && findEyes(pixels.data, LAYER_PX, LAYER_PX);
};

/** Where the pointer is from an avatar's centre, from -1 to 1 on each axis; `reach` is the distance that counts as 1. */
export const gazeToward = (dx: number, dy: number, reach: [number, number]): [number, number] => [
  clamp(dx / Math.max(1, reach[0]), [-1, 1]),
  clamp(dy / Math.max(1, reach[1]), [-1, 1]),
];

const INERT: AvatarEngineHandle = {
  setPack() {},
  setExpression() {},
  setTrack() {},
  setIdle() {},
  setBlink() {},
  setReducedMotion() {},
  async play() {},
  resize() {},
  dispose() {},
};

/** Mounts a 2.5D avatar onto `options.canvas` using the shared offscreen WebGL context. */
export function mountAvatarEngine(options: AvatarEngineOptions): AvatarEngineHandle {
  const { canvas } = options;
  const fail = (): void => {
    if (dead) return;
    close();
    options.onFallback?.();
  };
  let dead = false;
  const pool = join(fail);
  const screen = pool === undefined ? null : canvas.getContext("2d");
  if (pool === undefined || screen === null) {
    if (pool !== undefined) leave(pool, fail);
    options.onFallback?.();
    return INERT;
  }

  let pack: AvatarPack = options.pack;
  let rig: Rig = resolveRig(pack.rig);
  let idle: [number, number] | undefined;
  let gaze: [number, number] | undefined;
  let blinks = options.blink ?? true;
  let reduced = options.reducedMotion ?? false;
  let textures: Textures | undefined;
  let eyes: Eyes | undefined;
  // Each pack gets a number, so a slow load never overwrites a newer pack (E8).
  let wanted = 0;
  let frame = 0;
  let before: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let untrack = (): void => {};
  const motion = createMotion(options.expression ?? "neutral", reduced);

  const tick = (now: number): void => {
    frame = 0;
    if (textures === undefined) return;
    const seconds = before === undefined ? 1 / 60 : clamp((now - before) / 1000, [0, 0.05]);
    before = now;
    const pose = motion.step(seconds);
    const { width, height } = canvas;
    if (pool.canvas.width < width) pool.canvas.width = width;
    if (pool.canvas.height < height) pool.canvas.height = height;
    pool.renderer.draw(textures, eyes, pose, rig, width, height);
    screen.clearRect(0, 0, width, height);
    // The copy runs in the same task as the draw, while the drawing buffer still holds this avatar's frame.
    screen.drawImage(pool.canvas, 0, pool.canvas.height - height, width, height, 0, 0, width, height);
    if (motion.active()) frame = requestAnimationFrame(tick);
    else before = undefined;
  };

  const wake = (): void => {
    if (!dead && textures !== undefined && frame === 0) frame = requestAnimationFrame(tick);
  };

  /** Turns the avatar to the pointer, or to its idle pose without one. */
  const look = (): void => {
    const [x, y] = idle ?? rig.idle;
    const [yaw, pitch] = gaze
      ? [gaze[0] * rig.maxYaw, gaze[1] * rig.maxPitch]
      : [clamp(x, [-rig.maxYaw, rig.maxYaw]), clamp(y, [-rig.maxPitch, rig.maxPitch])];
    const range = gaze ? rig.eyeRange : rig.eyeRange / 2;
    // An eye is wider than it is tall, so it has less room to move up and down.
    motion.aim({ yaw, pitch, look: [(yaw / rig.maxYaw) * range, (pitch / rig.maxPitch) * range * 0.7] });
    motion.setLockSwing(rig.lockSwing);
    wake();
  };

  const scheduleBlink = (): void => {
    clearTimeout(timer);
    if (dead || !blinks || reduced || eyes === undefined) return;
    const wait = BLINK_WAIT_MS[0] + Math.random() * BLINK_WAIT_MS[1];
    timer = setTimeout(() => {
      motion.blink();
      wake();
      scheduleBlink();
    }, wait);
  };

  const drop = (old: Textures | undefined): void => {
    for (const name of LAYERS) if (old?.[name] !== undefined) pool.gl.deleteTexture(old[name]);
  };

  const load = async (): Promise<void> => {
    wanted += 1;
    const token = wanted;
    const { layers } = pack;
    const images = await Promise.all(
      LAYERS.map(async (name) => {
        const url = layers[name];
        return url === undefined ? undefined : rasterize(url);
      }),
    );
    if (dead || token !== wanted) return;
    const next: Textures = {};
    LAYERS.forEach((name, i) => {
      const image = images[i];
      if (image !== undefined) next[name] = pool.renderer.upload(image);
    });
    drop(textures);
    textures = next;
    eyes = eyesOf(images[LAYERS.indexOf("eyes")]);
    scheduleBlink();
    wake();
  };

  const track = (mode: AvatarTrackMode): void => {
    untrack();
    untrack = () => {};
    gaze = undefined;
    look();
    if (mode === "none") return;
    const zone = options.zone ?? canvas.closest<HTMLElement>("[data-bot-zone]") ?? canvas;
    const listened = mode === "page" ? document.documentElement : zone;
    const onMove = (event: PointerEvent): void => {
      const face = canvas.getBoundingClientRect();
      const area = zone.getBoundingClientRect();
      const reach: [number, number] =
        mode === "page" ? [window.innerWidth / 2, window.innerHeight / 2] : [area.width / 2, area.height / 2];
      gaze = gazeToward(
        event.clientX - (face.left + face.width / 2),
        event.clientY - (face.top + face.height / 2),
        reach,
      );
      look();
    };
    const onLeave = (): void => {
      gaze = undefined;
      look();
    };
    listened.addEventListener("pointermove", onMove, { passive: true });
    listened.addEventListener("pointerleave", onLeave);
    untrack = () => {
      listened.removeEventListener("pointermove", onMove);
      listened.removeEventListener("pointerleave", onLeave);
    };
  };

  const close = (): void => {
    dead = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    untrack();
    motion.stop();
    drop(textures);
    textures = undefined;
    leave(pool, fail);
  };

  const resize = (width: number, height: number): void => {
    const scale = window.devicePixelRatio || 1;
    const px = (side: number): number => Math.round(clamp(side * scale, [1, MAX_DRAW_PX]));
    if (canvas.width === px(width) && canvas.height === px(height)) return;
    canvas.width = px(width);
    canvas.height = px(height);
    wake();
  };

  resize(canvas.clientWidth || canvas.width, canvas.clientHeight || canvas.height);
  track(options.track ?? "hover");
  load().catch(fail);

  return {
    setPack(next) {
      if (dead || next === pack) return;
      const same = LAYERS.every((name) => next.layers[name] === pack.layers[name]);
      pack = next;
      rig = resolveRig(next.rig);
      look();
      // A tuning slider changes only the rig, so the images stay.
      if (!same) load().catch(fail);
    },
    setExpression(expression) {
      motion.setExpression(expression);
      wake();
    },
    setTrack(mode) {
      if (!dead) track(mode);
    },
    setIdle(pose) {
      idle = pose;
      look();
    },
    setBlink(enabled) {
      blinks = enabled;
      scheduleBlink();
    },
    setReducedMotion(value) {
      reduced = value;
      motion.setReduced(value);
      scheduleBlink();
      wake();
    },
    async play(clip) {
      if (dead) return;
      const done = motion.play(clip);
      wake();
      await done;
    },
    resize(width, height) {
      if (!dead) resize(width, height);
    },
    dispose() {
      if (!dead) close();
    },
  };
}
