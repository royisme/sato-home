// Built UI files for the gateway's web page at `/webui/` (k-webuiserve-1): the built `apps/webui/dist` page and its
// hashed assets. Caller: channels/page/gateway.ts; tests pass fixture directories.
import { readFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** What a browser needs `content-type` for; anything else is bytes. */
const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** The built page and the directory its hashed assets live in. */
export type UiBundle = { indexHtml: string; assetsDir: string };

/** The built UI, or null when `apps/webui/dist` has not been built (`/webui/` then answers 404). */
export function readUiBundle(dir: string | URL): UiBundle | null {
  const root = typeof dir === "string" ? dir : fileURLToPath(dir);
  try {
    return { indexHtml: readFileSync(join(root, "index.html"), "utf8"), assetsDir: join(root, "assets") };
  } catch {
    return null;
  }
}

/** One `/assets/...` request: the file must resolve inside `assetsDir`, so `..` cannot leave it. */
export function readUiAsset(assetsDir: string, pathname: string): Response | null {
  let relative: string;
  try {
    relative = decodeURIComponent(pathname.slice("/assets/".length));
  } catch {
    return null; // a malformed escape is not a file
  }
  if (relative === "" || relative.includes("\0")) return null;
  const file = resolve(assetsDir, relative);
  if (!file.startsWith(assetsDir + sep)) return null;
  let body: Buffer;
  try {
    body = readFileSync(file);
  } catch {
    return null;
  }
  // The exact bytes: `ArrayBuffer` is a `BodyInit` in both the Bun and DOM typings.
  const bytes = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
  return new Response(bytes, {
    headers: { "content-type": CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream" },
  });
}
