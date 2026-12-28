// The shapes of the threads routes' lines and list rows, and their checks (`api.ts` split, evo-0a). A
// newer gateway may write a line kind this page does not know: such a row is dropped on its own and the
// rest of the answer stands, and a thread's last line keeps any kind. A malformed row of a known kind
// still fails the answer.
//
// Callers: `api.ts` (the routes, which re-exports the types) and `roomStream.ts` (`isLine` on the
// stream). Tests reach it through `createChatApi`. `taskStream.ts` checks a task's tool stream with
// `isTaskStreamView` (k-execstream-1); a malformed item fails the whole answer.

/** The kinds of a journal line (`coordinator/journal.ts`) this page shows. */
export type LineKind =
  | "owner_said"
  | "agent_said"
  | "wake"
  | "note"
  | "command"
  | "summary"
  | "member_unavailable"
  | "handoff"
  | "widget";

/** The newest line of a thread as the list shows it: its kind (a newer one included), time and (cut) text. */
export type LastLine = { kind: string; at: number; text: string };

/**
 * One thread of the list: its conv, its name, the seq of its newest line (0 when it has none) and
 * that line, or null when it has none, and its bots (k-bot-1; empty when the route gives none).
 */
export type ThreadSummary = { conv: string; name: string; lastSeq: number; last: LastLine | null; members: string[] };
/** A thread as the list route gives it: `members` may be absent (none), else a list of names. */
export type ListedThread = Omit<ThreadSummary, "members"> & { members?: string[] };

/** A file a line names that exists in the agent's home (k-pagefile-1): its absolute path, base name and size. */
export type LineFile = { path: string; name: string; bytes: number };

/** A line's place in a handoff to a bot: a `handoff` row carries its state, a reply only which one it is. */
export type LineHandoff = {
  id: string;
  origSeq: number;
  phase: "member" | "return";
  callerSeq?: number;
  target?: string;
  state?: "queued" | "running" | "delivered" | "failed" | "cancelled" | "unknown_outcome";
  reason?: string;
  replySeq?: number;
};

/**
 * One line of a thread; `missing` > 0 when the server cut that many characters of its text. `files`
 * (k-pagefile-1) is present only when the line names a file that exists. `speaker` (k-bot-1) names who
 * said an agent's line: `butler` or a bot of the space. A `member_unavailable` line carries the message
 * it belongs to (`replyTo`), the picked names that got nothing, why, and whether the butler answered.
 */
export type ChatLine = {
  seq: number;
  at: number;
  kind: LineKind;
  text: string;
  missing: number;
  files?: LineFile[];
  speaker?: string;
  replyTo?: number;
  names?: string[];
  reason?: "not_member" | "deleted";
  fallbackButler?: boolean;
  handoff?: LineHandoff;
  /** The page's own id of an `owner_said` line it sent (k-webuiledger-1), as the send gave it. */
  clientMsgId?: string;
  /** A `widget` line's inline widget (k-webui-genui-1): a sandboxed HTML fragment or a native chart. */
  widget?: ChatWidget;
};

/** One point of an inline chart (k-webui-genui-1). */
export type ChartPoint = { label: string; value: number };

/** What a `widget` line carries (`coordinator/journal.ts` `ChatWidget`). */
export type ChatWidget =
  | { kind: "html"; title: string; description?: string; html: string }
  | { kind: "chart"; chartType: "bar" | "pie" | "line"; title: string; description?: string; data: ChartPoint[] };

/** One page of a thread's lines, oldest first, and whether older or newer lines exist. */
export type LinesPage = { lines: ChatLine[]; older: boolean; newer: boolean };

const KINDS: readonly string[] = [
  "owner_said",
  "agent_said",
  "wake",
  "note",
  "command",
  "summary",
  "member_unavailable",
  "handoff",
  "widget",
];
const CHART_TYPES: readonly string[] = ["bar", "pie", "line"];
const REASONS: readonly string[] = ["not_member", "deleted"];
const PHASES: readonly string[] = ["member", "return"];
const STATES: readonly string[] = ["queued", "running", "delivered", "failed", "cancelled", "unknown_outcome"];

export interface Fields {
  readonly [key: string]: unknown;
}
export const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
export const isString = (value: unknown): value is string => typeof value === "string";
export const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

const isLast = (value: unknown): value is LastLine =>
  isObject(value) && isString(value.kind) && isNumber(value.at) && isString(value.text);
export const isThread = (value: unknown): value is ListedThread =>
  isObject(value) &&
  isString(value.conv) &&
  isString(value.name) &&
  isNumber(value.lastSeq) &&
  (value.last === null || isLast(value.last)) &&
  (value.members === undefined || (Array.isArray(value.members) && value.members.every(isString)));
const isLineFile = (value: unknown): value is LineFile =>
  isObject(value) && isString(value.path) && isString(value.name) && isNumber(value.bytes);
const isHandoff = (value: unknown): value is LineHandoff =>
  isObject(value) &&
  isString(value.id) &&
  isNumber(value.origSeq) &&
  isString(value.phase) &&
  PHASES.includes(value.phase) &&
  (value.callerSeq === undefined || isNumber(value.callerSeq)) &&
  (value.target === undefined || isString(value.target)) &&
  (value.state === undefined || (isString(value.state) && STATES.includes(value.state))) &&
  (value.reason === undefined || isString(value.reason)) &&
  (value.replySeq === undefined || isNumber(value.replySeq));
const isChartPoint = (value: unknown): value is ChartPoint =>
  isObject(value) && isString(value.label) && isNumber(value.value);
/** A widget as the gateway writes it: an HTML fragment, or a bar, pie or line chart of finite points. */
export const isChatWidget = (value: unknown): value is ChatWidget =>
  isObject(value) &&
  isString(value.title) &&
  (value.description === undefined || isString(value.description)) &&
  ((value.kind === "html" && isString(value.html)) ||
    (value.kind === "chart" &&
      isString(value.chartType) &&
      CHART_TYPES.includes(value.chartType) &&
      Array.isArray(value.data) &&
      value.data.every(isChartPoint)));
export const isLine = (value: unknown): value is ChatLine =>
  isObject(value) &&
  isNumber(value.seq) &&
  isNumber(value.at) &&
  isString(value.kind) &&
  KINDS.includes(value.kind) &&
  isString(value.text) &&
  isNumber(value.missing) &&
  (value.files === undefined || (Array.isArray(value.files) && value.files.every(isLineFile))) &&
  (value.speaker === undefined || isString(value.speaker)) &&
  (value.replyTo === undefined || isNumber(value.replyTo)) &&
  (value.names === undefined || (Array.isArray(value.names) && value.names.every(isString))) &&
  (value.reason === undefined || (isString(value.reason) && REASONS.includes(value.reason))) &&
  (value.fallbackButler === undefined || typeof value.fallbackButler === "boolean") &&
  (value.handoff === undefined || isHandoff(value.handoff)) &&
  (value.clientMsgId === undefined || isString(value.clientMsgId)) &&
  (value.widget === undefined || isChatWidget(value.widget));
/** A line of a kind this page does not know: it is left out, not refused. */
export const isUnknownLine = (value: unknown): boolean =>
  isObject(value) && isString(value.kind) && !KINDS.includes(value.kind);
/** The names and reason of a send's `400 not_member` body (evo-a1), or null for any other body, the plain line included. */
export function notMemberOf(body: string): { names: string[]; message: string } | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null; // the plain-text reason of an older gateway or another refusal
  }
  if (!isObject(value) || value.code !== "not_member" || !isString(value.message)) return null;
  if (!Array.isArray(value.names) || !value.names.every(isString)) return null;
  return { names: value.names, message: value.message };
}

/** One normalized entry of a task's tool stream (k-execstream-1), as `GET /api/tasks/:id/stream` gives it. */
export type ToolStreamItem = {
  id: string;
  seq: number;
  time: number;
  executor: string;
  kind: "tool" | "host_call" | "approval" | "finding" | "result";
  tool?: string;
  summary: string;
  isError?: boolean;
  durationMs?: number;
  status: "running" | "done" | "error" | "waiting";
};
/** The newest call the task's event log shows open, and how long it has been open. */
export type PendingToolView = { toolUseId: string; tool: string; startedAt: number; elapsedMs: number };
/** A task's tool stream: its state, its backend, its items oldest first and its open call. */
export type TaskStreamView = {
  taskId: string;
  state: string;
  executor: string;
  items: ToolStreamItem[];
  pendingTool?: PendingToolView;
};

const ITEM_KINDS: readonly string[] = ["tool", "host_call", "approval", "finding", "result"];
const ITEM_STATUSES: readonly string[] = ["running", "done", "error", "waiting"];
export const isToolStreamItem = (value: unknown): value is ToolStreamItem =>
  isObject(value) &&
  isString(value.id) &&
  isNumber(value.seq) &&
  isNumber(value.time) &&
  isString(value.executor) &&
  isString(value.kind) &&
  ITEM_KINDS.includes(value.kind) &&
  (value.tool === undefined || isString(value.tool)) &&
  isString(value.summary) &&
  (value.isError === undefined || typeof value.isError === "boolean") &&
  (value.durationMs === undefined || isNumber(value.durationMs)) &&
  isString(value.status) &&
  ITEM_STATUSES.includes(value.status);
const isPendingTool = (value: unknown): value is PendingToolView =>
  isObject(value) &&
  isString(value.toolUseId) &&
  isString(value.tool) &&
  isNumber(value.startedAt) &&
  isNumber(value.elapsedMs);
export const isTaskStreamView = (value: unknown): value is TaskStreamView =>
  isObject(value) &&
  isString(value.taskId) &&
  isString(value.state) &&
  isString(value.executor) &&
  Array.isArray(value.items) &&
  value.items.every(isToolStreamItem) &&
  (value.pendingTool === undefined || isPendingTool(value.pendingTool));
