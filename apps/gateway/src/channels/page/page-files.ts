// Page attachment storage, path cards and downloads (k-pagefile-1), called by conversations.ts.
// Tests replace the run directory, home, ref store and stage sink; no turn or journal lives here.
import { closeSync, mkdirSync, openSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, sep } from "node:path";
import { IMAGE_MAX_BYTES, IMAGE_MIME, imageRefLine, type ImageRefs } from "../../agent/image-refs";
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

/** Only regular files strictly inside the real home qualify; missing paths fail closed. */
function checked(path: string, runDir: string) {
  try {
    if (!isAbsolute(path)) return undefined;
    const real = realpathSync(path);
    if (!real.startsWith(realpathSync(runDir) + sep)) return undefined;
    const stat = statSync(real);
    return stat.isFile() ? { real, bytes: stat.size } : undefined;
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
    if (file === undefined || seen.has(file.real)) continue;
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
  function download(path: string): Response {
    const file = checked(path, deps.runDir);
    if (file === undefined) return new Response("no such file in the agent's home", { status: 404 });
    const body = Bun.file(file.real);
    return new Response(body, { headers: {
      "content-type": body.type || "application/octet-stream",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(basename(file.real))}`,
      "cache-control": "no-store",
    } });
  }
  return { upload, download, filesIn: (text: string) => filesIn(text, deps) };
}

/** Routes arrive here only after the conversation door and the gateway's auth checks. */
export async function handlePageFileRequest(request: Request, url: URL, files: PageFiles | undefined, conv?: PageConv): Promise<Response> {
  if (files === undefined) return new Response("no page files", { status: 404 });
  if (request.method === "GET" && url.pathname === "/api/conversations/file") return files.download(url.searchParams.get("path") ?? "");
  if (request.method === "POST" && url.pathname === "/api/conversations/upload" && conv !== undefined) {
    return files.upload(request, conv, url.searchParams.get("name") ?? "");
  }
  return new Response("not found", { status: 404 });
}
