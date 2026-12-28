// The shaders and the motion of homeAgent's 2.5D avatar engine (k-avatar-1): the GLSL, the one grid mesh, the eye
// finder, and the springs, expressions and clips that give each frame its pose. The relief moves nothing
// while the head is straight, so a resting avatar is the same picture as its static `flat` image.
//
// Callers: `engine.ts` owns the shared context, the renderer and the frame loop; `maker.ts` reads `RIG_LIMITS`.
// Nothing here touches a browser API, so a test needs no GPU.
import type { AvatarClipName, AvatarExpression, AvatarPack } from "./types";

/** The safe range of each numeric rig value; past them the relief folds over itself or a layer leaves the head. */
export const RIG_LIMITS = {
  maxYaw: [1, 18],
  maxPitch: [1, 18],
  depth: [0, 1.5],
  hairDepth: [0, 0.16],
  backDepth: [0, 0.3],
  lockSwing: [0, 1],
  eyeRange: [0, 0.15],
  eyeScale: [0.7, 1.4],
} as const;

/** `value` inside `[low, high]`. */
export const clamp = (value: number, [low, high]: readonly [number, number]): number =>
  Math.min(high, Math.max(low, value));

/** A pack's rig with every value present and in range. */
export type Rig = { [key in keyof typeof RIG_LIMITS]: number } & {
  idle: [number, number];
  eyeTint: [number, number, number] | null;
};

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Reads a pack's rig: an imported file can hold any value there, so a wrong one becomes its default. */
export function resolveRig(rig: AvatarPack["rig"]): Rig {
  const read = (key: keyof typeof RIG_LIMITS, fallback: number): number => {
    const value = rig[key];
    return isNumber(value) ? clamp(value, RIG_LIMITS[key]) : fallback;
  };
  const [maxYaw, maxPitch] = [read("maxYaw", 15), read("maxPitch", 12)];
  const { idle, eyeTint } = rig;
  return {
    maxYaw,
    maxPitch,
    depth: read("depth", 1),
    hairDepth: read("hairDepth", 0.08),
    backDepth: read("backDepth", 0.08),
    lockSwing: read("lockSwing", 0.5),
    eyeRange: read("eyeRange", 0.06),
    eyeScale: read("eyeScale", 1),
    idle: Array.isArray(idle) && isNumber(idle[0]) && isNumber(idle[1]) ? [idle[0], idle[1]] : [0, 0],
    eyeTint: Array.isArray(eyeTint) && eyeTint.length === 3 && eyeTint.every(isNumber) ? eyeTint : null,
  };
}

/** How an expression shapes the eye image: `lid` closes it, `bend` arches it, `cut` slants its upper edge. */
export type EyeShape = { lid: number; bend: number; cut: number };

export const EYE_SHAPES: Record<AvatarExpression, EyeShape> = {
  neutral: { lid: 0, bend: 0, cut: 0 },
  happy: { lid: 0.76, bend: 0.6, cut: 0 },
  angry: { lid: 0.12, bend: 0, cut: 0.4 },
  thinking: { lid: 0.3, bend: 0.08, cut: 0 },
  sleepy: { lid: 0.72, bend: -0.28, cut: 0 },
};

/** A value over a clip's time, as `[seconds, value]` points eased into each other. */
type Track = readonly (readonly [number, number])[];
type BodyTrack = "yaw" | "pitch" | "roll" | "lift" | "squash";
type Clip = { seconds: number; lid?: Track; face?: { expression: AvatarExpression; weight: Track } } & {
  [key in BodyTrack]?: Track;
};

/** Every track starts and ends at 0, so a clip joins the resting pose with no jump. */
export const CLIPS: Record<AvatarClipName, Clip> = {
  blink: {
    seconds: 0.2,
    lid: [
      [0, 0],
      [0.08, 1],
      [0.11, 1],
      [0.2, 0],
    ],
  },
  nod: {
    seconds: 0.8,
    pitch: [
      [0, 0],
      [0.18, 11],
      [0.38, -3],
      [0.56, 7],
      [0.8, 0],
    ],
  },
  shake: {
    seconds: 0.9,
    yaw: [
      [0, 0],
      [0.14, -13],
      [0.34, 12],
      [0.54, -9],
      [0.72, 5],
      [0.9, 0],
    ],
  },
  happy: {
    seconds: 1.3,
    lift: [
      [0, 0],
      [0.12, -0.02],
      [0.3, 0.07],
      [0.48, 0],
      [0.64, 0.04],
      [0.8, 0],
      [1.3, 0],
    ],
    squash: [
      [0, 0],
      [0.12, 0.05],
      [0.3, -0.03],
      [0.48, 0.04],
      [0.64, -0.01],
      [0.82, 0],
      [1.3, 0],
    ],
    roll: [
      [0, 0],
      [0.3, 4],
      [0.64, -4],
      [1, 0],
      [1.3, 0],
    ],
    face: {
      expression: "happy",
      weight: [
        [0, 0],
        [0.14, 1],
        [1.1, 1],
        [1.3, 0],
      ],
    },
  },
  angry: {
    seconds: 1.1,
    pitch: [
      [0, 0],
      [0.16, 6],
      [0.9, 6],
      [1.1, 0],
    ],
    roll: [
      [0, 0],
      [0.2, -2.5],
      [0.3, 2.5],
      [0.4, -2.5],
      [0.5, 2.5],
      [0.62, 0],
      [1.1, 0],
    ],
    face: {
      expression: "angry",
      weight: [
        [0, 0],
        [0.12, 1],
        [0.92, 1],
        [1.1, 0],
      ],
    },
  },
};

/** A track's value at `time`; a clip without the track leaves the pose alone. */
export function sampleTrack(track: Track | undefined, time: number): number {
  if (track === undefined) return 0;
  const next = track.findIndex(([at]) => at > time);
  if (next <= 0) return next === 0 ? track[0][1] : track[track.length - 1][1];
  const [[from, a], [to, b]] = [track[next - 1], track[next]];
  const u = (time - from) / (to - from);
  return a + (b - a) * u * u * (3 - 2 * u);
}

export type Spring = { x: number; v: number };

/** Moves a spring toward `target` in steps a slow frame cannot make unstable. */
export function stepSpring(spring: Spring, target: number, stiffness: number, damping: number, seconds: number): void {
  const steps = Math.max(1, Math.ceil(seconds * 240));
  const dt = seconds / steps;
  for (let i = 0; i < steps; i += 1) {
    spring.v += ((target - spring.x) * stiffness - spring.v * damping) * dt;
    spring.x += spring.v * dt;
  }
}

/** Ends a spring that is within `near` of its target and almost still; true once it rests. */
const rests = (spring: Spring, target: number, near: number): boolean => {
  if (Math.abs(spring.x - target) > near || Math.abs(spring.v) > near * 8) return false;
  spring.x = target;
  spring.v = 0;
  return true;
};

/** One frame's pose: angles in degrees, `look` in image widths, the rest in half-widths of the picture. */
export type Pose = EyeShape & { yaw: number; pitch: number; roll: number; lift: number; squash: number } & {
  swing: number;
  look: [number, number];
};

/** Where the avatar looks: the head's angles in degrees and the eyes' offset in image widths. */
export type Aim = { yaw: number; pitch: number; look: [number, number] };

/** How long an expression takes to change behind its blink, in seconds. */
const CHANGE_SECONDS = 0.24;

/** The motion state of one avatar. `step` advances it and returns the pose; `active` says whether another frame would differ. */
export function createMotion(expression: AvatarExpression, reducedMotion: boolean) {
  const spring = (): Spring => ({ x: 0, v: 0 });
  const [yaw, pitch, lookX, lookY, swing] = [spring(), spring(), spring(), spring(), spring()];
  let aim: Aim = { yaw: 0, pitch: 0, look: [0, 0] };
  let lockSwing = 0;
  let reduced = reducedMotion;
  let held = expression;
  let shown = EYE_SHAPES[expression];
  let change: number | undefined;
  let blink: number | undefined;
  let clip: { spec: Clip; time: number; done: () => void } | undefined;
  let moving = true;

  const endClip = (): void => {
    const ended = clip;
    clip = undefined;
    ended?.done();
  };

  const moveHead = (seconds: number): void => {
    if (reduced) {
      for (const each of [yaw, pitch, lookX, lookY, swing]) Object.assign(each, spring());
      moving = false;
      return;
    }
    // The eyes' spring is the faster one, so they arrive first and the head follows.
    stepSpring(lookX, aim.look[0], 260, 28, seconds);
    stepSpring(lookY, aim.look[1], 260, 28, seconds);
    stepSpring(yaw, aim.yaw, 60, 13, seconds);
    stepSpring(pitch, aim.pitch, 60, 13, seconds);
    // Hanging locks trail the head's turn and settle after it, because their spring is under-damped.
    const drag = clamp(-yaw.v * 0.0012, [-0.1, 0.1]) * lockSwing;
    stepSpring(swing, drag, 70, 5, seconds);
    const resting = [
      rests(lookX, aim.look[0], 0.0005),
      rests(lookY, aim.look[1], 0.0005),
      rests(yaw, aim.yaw, 0.03),
      rests(pitch, aim.pitch, 0.03),
    ].every(Boolean);
    moving = !(resting && rests(swing, 0, 0.0008));
  };

  return {
    aim(next: Aim): void {
      aim = next;
      moving = true;
    },
    setLockSwing(value: number): void {
      lockSwing = value;
    },
    setReduced(value: boolean): void {
      reduced = value;
      moving = true;
    },
    /** A new held expression; the eyes change shape while a blink hides them. */
    setExpression(next: AvatarExpression): void {
      if (next === held) return;
      held = next;
      change = 0;
    },
    blink(): void {
      blink ??= 0;
    },
    /** Plays a clip over the held pose; the promise resolves when it ends or another takes its place. */
    play(name: AvatarClipName): Promise<void> {
      endClip();
      return new Promise((done) => {
        clip = { spec: CLIPS[name], time: 0, done };
      });
    },
    /** Settles the playing clip's promise when no more frames will come. */
    stop: endClip,
    active: (): boolean => moving || change !== undefined || blink !== undefined || clip !== undefined,
    step(seconds: number): Pose {
      moveHead(seconds);
      let lid = 0;
      if (change !== undefined) {
        change += seconds;
        if (change >= CHANGE_SECONDS / 2) shown = EYE_SHAPES[held];
        lid = Math.max(0, Math.sin((Math.PI * change) / CHANGE_SECONDS));
        if (change >= CHANGE_SECONDS) change = undefined;
      }
      if (blink !== undefined) {
        blink += seconds;
        lid = Math.max(lid, sampleTrack(CLIPS.blink.lid, blink));
        if (blink >= CLIPS.blink.seconds) blink = undefined;
      }
      if (clip !== undefined) clip.time += seconds;
      const time = clip?.time ?? 0;
      const spec = clip?.spec;
      const body = (key: BodyTrack): number => (reduced ? 0 : sampleTrack(spec?.[key], time));
      const weight = sampleTrack(spec?.face?.weight, time);
      const over = spec?.face === undefined ? shown : EYE_SHAPES[spec.face.expression];
      const blend = (key: keyof EyeShape): number => shown[key] + (over[key] - shown[key]) * weight;
      const pose: Pose = {
        yaw: yaw.x + body("yaw"),
        pitch: pitch.x + body("pitch"),
        roll: body("roll"),
        lift: body("lift"),
        squash: body("squash"),
        swing: swing.x,
        look: [lookX.x, lookY.x],
        lid: Math.max(blend("lid"), lid, sampleTrack(spec?.lid, time)),
        bend: blend("bend"),
        cut: blend("cut"),
      };
      if (spec !== undefined && time >= spec.seconds) endClip();
      return pose;
    },
  };
}

/** A grid over the unit square: `uv` pairs, row by row, and two triangles for each cell. */
export function buildGrid(cells: number): { uv: Float32Array; index: Uint16Array } {
  const side = cells + 1;
  const uv = Float32Array.from({ length: side * side * 2 }, (_, i) =>
    i % 2 === 0 ? ((i / 2) % side) / cells : Math.floor(i / 2 / side) / cells,
  );
  const index = Uint16Array.from({ length: cells * cells * 6 }, (_, i) => {
    const cell = Math.floor(i / 6);
    const corner = Math.floor(cell / cells) * side + (cell % cells);
    return corner + [0, 1, side, side, 1, side + 1][i % 6];
  });
  return { uv, index };
}

/** One eye's centre and half-size in image coordinates, `y` down. */
export type EyeBox = [x: number, y: number, halfWidth: number, halfHeight: number];
/** Both eyes; a single drawn shape (a visor, a one-eyed bot) is one box with no left and right side. */
export type Eyes = { left: EyeBox; right: EyeBox; split: number; paired: boolean };

/** Finds the eyes in an eye layer: its painted columns, split at their widest empty gap. Undefined when nothing is painted. */
export function findEyes(data: ArrayLike<number>, width: number, height: number): Eyes | undefined {
  const painted = (x: number, y: number): boolean => data[(y * width + x) * 4 + 3] > 24;
  const rows = Array.from({ length: height }, (_, y) => y);
  const columns = Array.from({ length: width }, (_, x) => x).filter((x) => rows.some((y) => painted(x, y)));
  if (columns.length === 0) return undefined;
  const box = (from: number, to: number): EyeBox => {
    const inside = rows.filter((y) => columns.some((x) => x >= from && x <= to && painted(x, y)));
    const [top, bottom] = [inside[0], inside[inside.length - 1]];
    const [halfWidth, halfHeight] = [(to - from + 3) / 2 / width, (bottom - top + 3) / 2 / height];
    return [(from + to + 1) / 2 / width, (top + bottom + 1) / 2 / height, halfWidth, halfHeight];
  };
  const last = columns[columns.length - 1];
  const gapAfter = (i: number): number => (i + 1 < columns.length ? columns[i + 1] - columns[i] : 0);
  const widest = columns.reduce((best, _, i) => (gapAfter(i) > gapAfter(best) ? i : best), 0);
  if (gapAfter(widest) < width * 0.02) {
    const whole = box(columns[0], last);
    return { left: whole, right: whole, split: 2, paired: false };
  }
  const [leftEnd, rightStart] = [columns[widest], columns[widest + 1]];
  const split = (leftEnd + rightStart + 1) / 2 / width;
  return { left: box(columns[0], leftEnd), right: box(rightStart, last), split, paired: true };
}

/** The one vertex shader: the relief, the turn and the body. */
export const VERTEX = `
attribute vec2 aUv;
uniform vec3 uTurn;
uniform vec2 uBody;
uniform vec4 uRelief;
varying vec2 vUv;
varying float vShade;
const float CAMERA = 4.0;
vec3 turned(vec3 p, vec2 angle) {
  vec2 c = cos(angle);
  vec2 s = sin(angle);
  vec3 q = vec3(p.x * c.x + p.z * s.x, p.y, p.z * c.x - p.x * s.x);
  return vec3(q.x, q.y * c.y - q.z * s.y, q.y * s.y + q.z * c.y);
}
void main() {
  vUv = aUv;
  vec2 p = vec2(aUv.x * 2.0 - 1.0, 1.0 - aUv.y * 2.0);
  vec2 radius = vec2(0.95, 1.05);
  vec2 e = p / radius;
  float inside = step(dot(e, e), 1.0);
  // Front hair floats over the forehead but hangs close to the cheeks, so a turn opens no gap beside the face.
  float rise = uRelief.y * (1.0 - 0.8 * smoothstep(0.2, 0.6, abs(p.x)) * step(0.0, uRelief.y));
  float z = uRelief.x * (1.0 - min(dot(e, e), 1.0)) + rise;
  vec3 normal = normalize(vec3(inside * 2.0 * uRelief.x * e / radius, 1.0));
  // The shoulders hold still while the head turns.
  vec2 angle = uTurn.xy * mix(0.08, 1.0, smoothstep(-1.0, -0.35, p.y));
  float lock = smoothstep(0.3, 0.8, abs(p.x)) * (1.0 - smoothstep(-0.7, 0.25, p.y));
  // Undo the perspective of the straight pose first, so only a turn moves a layer against the others.
  vec3 at = vec3(p * uRelief.w * (CAMERA - z) / CAMERA, z);
  at.x += uRelief.z * lock;
  at = turned(at, angle);
  vec2 flat2 = at.xy * CAMERA / (CAMERA - at.z);
  vec3 light = normalize(vec3(-0.35, 0.6, 0.7));
  vShade = 1.0 + 0.3 * (dot(turned(normal, angle), light) - dot(normal, light));
  vec2 foot = flat2 + vec2(0.0, 1.0);
  foot *= vec2(1.0 + uBody.y * 0.5, 1.0 - uBody.y);
  float c = cos(uTurn.z);
  float s = sin(uTurn.z);
  foot = vec2(foot.x * c + foot.y * s, foot.y * c - foot.x * s);
  gl_Position = vec4(foot - vec2(0.0, 1.0 - uBody.x), 0.0, 1.0);
}`;

/** The one fragment shader: the turn's light, and the eyes' lid, bend and cut. */
export const FRAGMENT = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D uImage;
uniform float uIsEyes;
uniform vec4 uLeft;
uniform vec4 uRight;
uniform vec2 uSplit;
uniform vec4 uShape;
uniform vec2 uLook;
uniform vec4 uTint;
uniform float uDim;
varying vec2 vUv;
varying float vShade;
// An eye is its own image seen through a lid: the image is squeezed, arched and cut, never swapped.
// Gives the place to read in the image, and in z how open the lid is there.
vec3 throughLid() {
  vec2 seen = vUv - uLook;
  float second = step(uSplit.x, seen.x);
  vec4 box = mix(uLeft, uRight, second);
  float inner = mix(1.0, -1.0, second) * uSplit.y;
  vec2 q = (seen - box.xy) / (box.zw * uShape.w);
  float up = -q.y - uShape.y * (0.5 - q.x * q.x);
  up = (up + 0.2 * uShape.x) / max(1.0 - uShape.x, 0.14);
  float edge = 1.1 - uShape.z * (1.0 + inner * q.x);
  float open = step(abs(q.x), 1.1) * step(abs(up), 1.1) * (1.0 - smoothstep(edge - 0.05, edge + 0.05, up) * step(0.001, uShape.z));
  return vec3(box.xy + vec2(q.x, -up) * box.zw, open);
}
void main() {
  // Only the eyes' layer has eye boxes. In a pack without eyes they are zero, and the lid would divide by them.
  vec3 at = uIsEyes > 0.5 ? throughLid() : vec3(vUv, 1.0);
  vec4 color = texture2D(uImage, at.xy) * at.z;
  vec3 plain = color.rgb / max(color.a, 0.001);
  float bright = dot(plain, vec3(0.299, 0.587, 0.114));
  vec3 tinted = mix(uTint.rgb * (0.6 + bright), vec3(1.0), smoothstep(0.65, 0.95, bright));
  plain = mix(plain, tinted, uTint.a * uIsEyes);
  gl_FragColor = vec4(min(plain * vShade * uDim, 1.0) * color.a, color.a);
}`;
