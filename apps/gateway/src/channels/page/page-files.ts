// Page attachment storage, path cards and downloads (k-pagefile-1), called by conversations.ts.
// Tests replace the run directory, home, ref store and stage sink; no turn or journal lives here.
import { closeSync, mkdirSync, openSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { IMAGE_MAX_BYTES, IMAGE_MIME, imageRefLine, type ImageRefs } from "../../agent/image-refs";
import { isSecretPath } from "../../agent/deliverables";
import { workDirOf } from "../../agent/layout";
import type { ThreadConv } from "../../coordinator/journal";
import type { Stage } from "../../ops/log";

/** Largest raw attachment accepted by the page. */
export const UPLOAD_BYTES = 50 * 1024 * 1024;

/** Conversations the page can address in its text and upload routes. */
export type PageConv = ThreadConv | "chat";
export type PageFile = { path: string; name: string; bytes: number };
/** `nameOf` gives a space's name (`threads.nameOf`, k-spaceid-1), which `workDirOf` takes to find its folder. */
type FileDeps = { runDir: string; imageRefs: ImageRefs; nameOf(conv: PageConv): string | undefined; home?: string; onStage?: Stage };
export type PageFiles = ReturnType<typeof createPageFiles>;

export const fileLine = (path: string, bytes: number, mime: string): string =>
  `[file ${path}, ${Math.ceil(bytes / 1024)} KB, ${mime || "unknown type"}]`;

/** Only regular files strictly inside the real home qualify; secret names and paths are refused unless uploaded. */
export function checked(path: string, runDir: string):
  | { real: string; rel: string; bytes: number; modifiedAt: number; upload: boolean }
  | { refused: string }
  | undefined {
  try {
    if (!isAbsolute(path)) return undefined;
    const real = realpathSync(path);
    const root = realpathSync(runDir);
    if (!real.startsWith(root.endsWith(sep) ? root : root + sep)) return undefined;
    const stat = statSync(real);
    if (!stat.isFile()) return undefined;
    const rel = relative(root, real);
    const parts = rel.split(sep);
    const upload = parts[0] === "workspace"
      && ((parts.length === 3 && parts[1] === "uploads") || (parts.length === 4 && parts[2] === "uploads"));
    if (!upload && (isSecretPath(path) || isSecretPath(rel))) return { refused: "secret-looking name" };
    return { real, rel, bytes: stat.size, modifiedAt: stat.mtimeMs, upload };
  } catch {
    return undefined; // A vanished or unreadable file has no card and cannot be downloaded.
  }
}

export function filesIn(text: string, deps: Pick<FileDeps, "runDir" | "home">): PageFile[] {
  const found: PageFile[] = [];
  const seen = new Set<string>();
  // Runs exclude whitespace and markup delimiters; punctuation at their end is not a path.
  for (const match of text.matchAll(/~?\/[^\s`'"<>()\[\]{}|]*/gu)) {
    const run = match[0].replace(/[.,;:!?。，；：！？」』）]+$/u, "");
    const path = run.startsWith("~/") ? join(deps.home ?? homedir(), run.slice(2)) : run;
    const file = checked(path, deps.runDir);
    if (file === undefined || "refused" in file || seen.has(file.real)) continue;
    seen.add(file.real);
    found.push({ path, name: basename(path), bytes: file.bytes });
    if (found.length === 8) break;
  }
  return found;
}

function cleanName(raw: string): string {
  // A name never retains path separators, controls or leading dots.
  const name = (raw.split(/[\\/]/u).at(-1) ?? "").replace(/[\p{Cc}]/gu, "").trim().replace(/^\.+/u, "").trim();
  if ([...name].length <= 120) return name || "file";
  const ext = extname(name);
  const tail = [...ext].slice(-119).join("");
  return [...name.slice(0, name.length - ext.length)].slice(0, 120 - [...tail].length).join("") + tail;
}

/** One inclusive byte range: `a-b`, `a-` or `-n`. Other forms are ignored by the caller. */
function byteRange(header: string, bytes: number): { status: 206; start: number; end: number } | { status: 416 } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (match === null) return undefined;
  const [, first, last] = match;
  if (first === "" && last === "") return undefined;
  if (first === "") {
    const suffix = Number(last);
    if (suffix === 0) return { status: 416 };
    return bytes === 0 ? { status: 416 } : { status: 206, start: Math.max(0, bytes - suffix), end: bytes - 1 };
  }
  const start = Number(first);
  if (start >= bytes) return { status: 416 };
  if (last === "") return { status: 206, start, end: bytes - 1 };
  const end = Number(last);
  if (end < start) return undefined;
  return { status: 206, start, end: Math.min(bytes - 1, end) };
}

export function createPageFiles(deps: FileDeps) {
  async function upload(request: Request, conv: PageConv, rawName: string): Promise<Response> {
    if (Number(request.headers.get("content-length")) > UPLOAD_BYTES) return new Response("file exceeds 50 MB", { status: 413 });
    const data = new Uint8Array(await request.arrayBuffer());
    const bytes = data.byteLength;
    if (bytes > UPLOAD_BYTES) return new Response("file exceeds 50 MB", { status: 413 });
    if (bytes === 0) return new Response("empty file", { status: 400 });
    const name = cleanName(rawName);
    const mime = request.headers.get("content-type") ?? "";
    if (IMAGE_MIME.includes(mime) && bytes <= IMAGE_MAX_BYTES) {
      const ref = deps.imageRefs.put({ data, mime });
      deps.onStage?.("page_upload", { conv, kind: "picture", bytes });
      return Response.json({ kind: "picture", line: imageRefLine(ref), name, bytes }, { status: 201 });
    }
    const dir = join(workDirOf(deps.runDir, deps.nameOf(conv)), "uploads");
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const ext = extname(name);
      const stem = name.slice(0, name.length - ext.length);
      for (let n = 1; ; n++) {
        const savedName = n === 1 ? name : `${stem}-${n}${ext}`;
        const path = join(dir, savedName);
        let fd: number;
        try {
          fd = openSync(path, "wx", 0o600);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
          throw error;
        }
        try {
          try {
            writeFileSync(fd, data);
          } finally {
            closeSync(fd);
          }
        } catch (error) {
          // Only remove a file this upload opened, never a pre-existing collision.
          unlinkSync(path);
          throw error;
        }
        deps.onStage?.("page_upload", { conv, kind: "file", bytes });
        return Response.json({ kind: "file", line: fileLine(path, bytes, mime), path, name: savedName, bytes }, { status: 201 });
      }
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
      deps.onStage?.("page_upload_failed", { conv, message });
      return new Response(`the file was not saved: ${message}`, { status: 500 });
    }
  }
  function download(path: string, range: string | null = null): Response {
    const file = checked(path, deps.runDir);
    if (file === undefined) return new Response("no such file in the agent's home", { status: 404 });
    if ("refused" in file) return new Response(file.refused, { status: 403, headers: { "cache-control": "no-store" } });
    const body = Bun.file(file.real);
    const headers = {
      "content-type": body.type || "application/octet-stream",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(basename(file.real))}`,
      "cache-control": "no-store",
    };
    const span = range === null ? undefined : byteRange(range, file.bytes);
    if (span?.status === 416) {
      return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${file.bytes}` } });
    }
    if (span === undefined) return new Response(body, { headers: { ...headers, "accept-ranges": "bytes" } });
    return new Response(body.slice(span.start, span.end + 1), { status: 206, headers: {
      ...headers, "accept-ranges": "bytes", "content-range": `bytes ${span.start}-${span.end}/${file.bytes}`,
      "content-length": String(span.end - span.start + 1),
    } });
  }
  return { upload, download, filesIn: (text: string) => filesIn(text, deps) };
}

/** Routes arrive here only after the conversation door and the gateway's auth checks. */
export async function handlePageFileRequest(request: Request, url: URL, files: PageFiles | undefined, conv?: PageConv): Promise<Response> {
  if (files === undefined) return new Response("no page files", { status: 404 });
  if (request.method === "GET" && url.pathname === "/api/conversations/file") {
    return files.download(url.searchParams.get("path") ?? "", request.headers.get("range"));
  }
  if (request.method === "POST" && url.pathname === "/api/conversations/upload" && conv !== undefined) {
    return files.upload(request, conv, url.searchParams.get("name") ?? "");
  }
  return new Response("not found", { status: 404 });
}
