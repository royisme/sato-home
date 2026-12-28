// Proves an image ref exposes metadata only, expires after 15 minutes and evicts the oldest ref past the cap.
import { expect, test } from "bun:test";
import { createImageRefs, IMAGE_REF_CAP, IMAGE_REF_TTL_MS, imageRefLine } from "./image-refs";

const image = { data: new Uint8Array(41 * 1024), mime: "image/jpeg" };
const rig = () => {
  let now = 0;
  let seq = 0;
  const refs = createImageRefs({ now: () => now, id: () => `r${++seq}` });
  return { refs, advance: (ms: number) => { now += ms; } };
};

test("a ref exposes metadata only; lookup returns the in-memory bytes", () => {
  const { refs } = rig();
  const ref = refs.put(image);
  expect(ref).toEqual({ ref: "r1", sizeBytes: image.data.byteLength, mime: image.mime });
  expect(imageRefLine(ref)).toBe("[image ref r1, 41 KB, image/jpeg]");
  expect(refs.get(ref.ref)).toBe(image);
  expect(refs.get("unknown")).toBeUndefined();
});

test("refs expire at 15 minutes; reading does not extend TTL", () => {
  const { refs, advance } = rig();
  const { ref } = refs.put(image);
  advance(IMAGE_REF_TTL_MS - 1);
  expect(refs.get(ref)).toBe(image);
  advance(1);
  expect(refs.get(ref)).toBeUndefined();
});

test("the ninth ref evicts the oldest, even if the oldest was read", () => {
  const { refs } = rig();
  const first = refs.put(image);
  const rest = Array.from({ length: IMAGE_REF_CAP - 1 }, () => refs.put(image));
  expect(refs.get(first.ref)).toBe(image);
  const newest = refs.put(image);
  expect(refs.get(first.ref)).toBeUndefined();
  for (const ref of [...rest, newest]) expect(refs.get(ref.ref)).toBe(image);
});

// the default ref id works without an injected id: two puts give two different non-empty refs
test("the default ref id works without an injected id", () => {
  const refs = createImageRefs({ now: () => 0 });
  const first = refs.put(image);
  const second = refs.put(image);
  expect(typeof first.ref).toBe("string");
  expect(typeof second.ref).toBe("string");
  expect(first.ref.length).toBeGreaterThan(0);
  expect(second.ref.length).toBeGreaterThan(0);
  expect(first.ref).not.toBe(second.ref);
});

test("an expired ref is removed before adding a new one", () => {
  const { refs, advance } = rig();
  const first = refs.put(image);
  advance(IMAGE_REF_TTL_MS);
  const fresh = refs.put(image);
  expect(refs.get(first.ref)).toBeUndefined();
  expect(refs.get(fresh.ref)).toBe(image);
});
