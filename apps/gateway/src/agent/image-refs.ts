/** Bytes stay here, outside Pi Durable and history. */
export type RoleImage = { data: Uint8Array; mime: string };
export type ImageRef = { ref: string; sizeBytes: number; mime: string };
export const IMAGE_REF_TTL_MS = 15 * 60 * 1000;
export const IMAGE_REF_CAP = 8;

/** A picture bigger than this is refused before anything is fetched. */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** The image types the model providers take inline (pi-ai's own list). */
export const IMAGE_MIME = ["image/jpeg", "image/png", "image/gif", "image/webp"];

export const imageRefLine = (image: ImageRef): string =>
  `[image ref ${image.ref}, ${Math.ceil(image.sizeBytes / 1024)} KB, ${image.mime}]`;

export type ImageRefs = {
  put(image: RoleImage): ImageRef;
  get(ref: string): RoleImage | undefined;
};

export function createImageRefs(deps: { now?: () => number; id?: () => string } = {}): ImageRefs {
  const now = deps.now ?? Date.now;
  const id = deps.id ?? (() => crypto.randomUUID());
  const images = new Map<string, { image: RoleImage; expiresAt: number }>();
  const expire = () => {
    const at = now();
    for (const [ref, entry] of images) if (entry.expiresAt <= at) images.delete(ref);
  };
  return {
    put(image) {
      expire();
      if (images.size === IMAGE_REF_CAP) images.delete(images.keys().next().value!);
      const ref = id();
      images.set(ref, { image, expiresAt: now() + IMAGE_REF_TTL_MS });
      return { ref, sizeBytes: image.data.byteLength, mime: image.mime };
    },
    get(ref) {
      expire();
      return images.get(ref)?.image;
    },
  };
}
