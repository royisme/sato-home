// k-artifacts-1: the page reads named work across conversations from the journal, task results and run directory.
// The gateway authorizes these routes. Tests pass a temporary run directory, database and key values.
import { realpathSync } from "node:fs";
import { basename, isAbsolute, join, sep } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { splitFileLines } from "../../agent/deliverables";
import { personaDirOf } from "../../agent/layout";
import { scrubSecrets } from "../../agent/memory";
import { skillLibraryRoot } from "../../agent/skill-loop";
import { saidText, type ChatWidget, type JournalEvent } from "../../coordinator/journal";
import type { Threads } from "../../coordinator/threads";
import { checked, filesIn } from "./page-files";

export type ArtifactsDoor = {
  runDir: string;
  database: SqliteDatabase;
  nameOf: Threads["nameOf"];
  envValues(): readonly string[];
};

const PREFIX = "/api/artifacts";
/** The list caps unique items after resolving all their namings. */
const ITEM_LIMIT = 500;
/** The maximum number of input bytes in a text preview. */
const TEXT_LIMIT = 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" };

export const isArtifactsPath = (path: string): boolean => path === PREFIX || path.startsWith(`${PREFIX}/`);
const plain = (body: string, status: number) => new Response(body, { status, headers: NO_STORE });
const json = (body: unknown) => Response.json(body, { headers: NO_STORE });

type Naming = { at: number; conv: string | null };
type WidgetRow = Naming & { seq: number; kind: "widget" | "agent_said"; payload: string };
type TaskResult = Naming & { id: string; objective: string; worktree_path: string | null; payload: string };
type FileItem = Naming & { id: string; kind: "file"; title: string; path: string; bytes: number; modifiedAt: number;
  task?: { id: string; objective: string } };
type WidgetItem = Naming & { id: string; kind: ChatWidget["kind"]; title: string };
type Item = FileItem | WidgetItem;
type MergedFile = FileItem & { taskAt: number };

function widgetOf(payload: JournalEvent["payload"]): ChatWidget | undefined {
  // The journal stores the ChatWidget written by agent/genui-tools.ts.
  const widget = payload.widget as ChatWidget | undefined;
  if (widget === undefined || typeof widget.title !== "string") return undefined;
  if (widget.kind === "html") return typeof widget.html === "string" ? widget : undefined;
  if (widget.kind === "chart") return Array.isArray(widget.data) ? widget : undefined;
  return undefined;
}

function ownRoots(runDir: string): string[] {
  const roots: string[] = [];
  for (const root of [personaDirOf(runDir), skillLibraryRoot(runDir)]) {
    try {
      roots.push(realpathSync(root));
    } catch {
      // A directory that does not exist excludes nothing.
    }
  }
  return roots;
}

const inside = (real: string, root: string): boolean =>
  real === root || real.startsWith(root.endsWith(sep) ? root : root + sep);

async function scanArtifacts(door: ArtifactsDoor, conv: string | null, env: readonly string[]): Promise<Item[]> {
  const [results, journal] = await Promise.all([
    door.database.all<TaskResult>(`SELECT t.id, t.objective, t.worktree_path, t.conv, e.created_at AS at, e.payload
      FROM ha_task_events e JOIN ha_tasks t ON t.id = e.task WHERE e.kind = 'result'
      ORDER BY e.created_at, e.rowid`),
    door.database.all<WidgetRow>(`SELECT seq, at, conv, kind, payload FROM ha_events
      WHERE kind = 'widget' OR (kind = 'agent_said' AND instr(payload, '/') > 0) ORDER BY at, seq`),
  ]);
  const widgets: WidgetItem[] = [];
  const files = new Map<string, MergedFile>();
  const roots = ownRoots(door.runDir);
  const nameFile = (path: string, naming: Naming, task?: FileItem["task"]) => {
    const file = checked(path, door.runDir);
    if (file === undefined || "refused" in file || file.upload) return;
    if (roots.some((root) => inside(file.real, root))) return;
    const previous = files.get(file.real);
    const next: MergedFile = previous === undefined
      ? { id: `f:${file.rel.split(sep).join("/")}`, kind: "file", title: basename(file.real), path: file.real,
        bytes: file.bytes, modifiedAt: file.modifiedAt, at: naming.at, conv: naming.conv, taskAt: -Infinity }
      : { ...previous };
    if (previous === undefined || naming.at >= previous.at) {
      next.at = naming.at;
      next.conv = naming.conv;
    }
    if (task !== undefined && (previous?.task === undefined || naming.at >= previous.taskAt)) {
      next.task = task;
      next.taskAt = naming.at;
    }
    files.set(file.real, next);
  };
  for (const result of results) {
    if (conv !== null && result.conv !== conv) continue;
    let paths: string[];
    try {
      // The task store serializes a result event with its text intact.
      const parsed = JSON.parse(result.payload) as { text?: unknown };
      if (typeof parsed.text !== "string") continue;
      paths = splitFileLines(parsed.text).paths;
    } catch {
      continue;
    }
    const task = { id: result.id, objective: scrubSecrets(result.objective, env) };
    for (const path of paths) {
      if (isAbsolute(path)) nameFile(path, result, task);
      else if (result.worktree_path !== null) nameFile(join(result.worktree_path, path), result, task);
    }
  }
  for (const row of journal) {
    if (conv !== null && row.conv !== conv) continue;
    let payload: JournalEvent["payload"];
    try {
      payload = JSON.parse(row.payload) as JournalEvent["payload"];
    } catch {
      continue;
    }
    if (row.kind === "agent_said") {
      for (const file of filesIn(saidText({ kind: row.kind, payload }), door)) nameFile(file.path, row);
    } else {
      const widget = widgetOf(payload);
      if (widget !== undefined) widgets.push({ id: `w:${row.seq}`, kind: widget.kind, title: widget.title, at: row.at, conv: row.conv });
    }
  }
  const items: Item[] = [...widgets, ...[...files.values()].map(({ taskAt: _taskAt, ...file }) => file)];
  return items.sort((a, b) => b.at - a.at).map((item) => ({
    ...item,
    ...(item.kind === "file" && item.task !== undefined
      ? { task: { id: item.task.id, objective: scrubSecrets(item.task.objective, env) } }
      : {}),
    title: scrubSecrets(item.title, env),
    space: item.conv === null ? null : door.nameOf(item.conv) ?? null,
  }));
}

async function listArtifacts(door: ArtifactsDoor, conv: string | null, env: readonly string[]): Promise<Response> {
  const items = await scanArtifacts(door, conv, env);
  return json({ items: items.slice(0, ITEM_LIMIT), truncated: items.length > ITEM_LIMIT });
}

async function readWidget(database: SqliteDatabase, seq: number, env: readonly string[]): Promise<Response> {
  const row = await database.get<{ payload: string }>("SELECT payload FROM ha_events WHERE seq = ? AND kind = 'widget'", seq);
  if (row === undefined) return plain("no such widget", 404);
  let widget: ChatWidget | undefined;
  try {
    widget = widgetOf(JSON.parse(row.payload) as JournalEvent["payload"]);
  } catch {
    widget = undefined;
  }
  if (widget === undefined) return plain("no such widget", 404);
  const labels = {
    title: scrubSecrets(widget.title, env),
    ...(widget.description === undefined ? {} : { description: scrubSecrets(widget.description, env) }),
  };
  return json(widget.kind === "html"
    ? { ...widget, ...labels, html: scrubSecrets(widget.html, env) }
    : { ...widget, ...labels, data: widget.data.map((point) => ({ ...point, label: scrubSecrets(point.label, env) })) });
}

async function readText(door: ArtifactsDoor, path: string, env: readonly string[]): Promise<Response> {
  if (!isAbsolute(path)) return plain("no such artifact file", 404);
  const file = checked(path, door.runDir);
  if (file === undefined || "refused" in file) return plain("no such artifact file", 404);
  const items = await scanArtifacts(door, null, env);
  if (!items.some((item) => item.kind === "file" && item.path === file.real)) return plain("no such artifact file", 404);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await Bun.file(file.real).slice(0, TEXT_LIMIT).arrayBuffer());
  } catch {
    return plain("could not read artifact file", 404);
  }
  if (bytes.includes(0)) return plain("binary file", 415);
  const truncated = file.bytes > TEXT_LIMIT;
  let content: string;
  try {
    // Streaming decode omits a partial UTF-8 character at the preview boundary.
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
  } catch {
    return plain("binary file", 415);
  }
  return json({ name: scrubSecrets(basename(file.real), env), bytes: file.bytes, truncated, content: scrubSecrets(content, env) });
}

export async function handleArtifactsRequest(request: Request, url: URL, door: ArtifactsDoor | undefined): Promise<Response> {
  if (request.method !== "GET") return plain("method not allowed", 405);
  if (door === undefined) return plain("no artifacts door", 404);
  if (url.pathname === PREFIX) {
    const raw = url.searchParams.get("conv");
    const conv = raw === null || raw === "" ? null : raw;
    return listArtifacts(door, conv, door.envValues());
  }
  if (url.pathname === `${PREFIX}/widget`) {
    const seq = Number(url.searchParams.get("seq"));
    if (!Number.isSafeInteger(seq) || seq < 1) return plain("a widget sequence is required", 400);
    return readWidget(door.database, seq, door.envValues());
  }
  if (url.pathname === `${PREFIX}/text`) {
    return readText(door, url.searchParams.get("path") ?? "", door.envValues());
  }
  return plain("not found", 404);
}
