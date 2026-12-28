// A task's read-only tool stream on the page (k-execstream-1): the call to `GET /api/tasks/:id/stream`
// (`apps/gateway/src/channels/page/task-stream.ts`), the panel's own words in `en` and `zh`, and how a
// duration reads. Kept apart from `api.ts` and `text.ts`, which sit at their size limit (Z2). The answer
// is checked once here (`isTaskStreamView`) and passed inward typed; a 404 is null (the task is gone).
//
// Callers: `TaskStream.tsx`. A test passes its own `fetch` and token.
import type { ChatApiDeps } from "./api";
import { isTaskStreamView, type TaskStreamView, type ToolStreamItem } from "./api-validate";
import type { Locale } from "./text";

export type { PendingToolView, TaskStreamView, ToolStreamItem } from "./api-validate";

/** One task's stream, or null when the gateway knows no such task; any other failure rejects with its reason. */
export async function fetchTaskStream(deps: ChatApiDeps, taskId: string): Promise<TaskStreamView | null> {
  const url = `/api/tasks/${encodeURIComponent(taskId)}/stream?token=${encodeURIComponent(deps.token())}`;
  const response = await deps.fetch(url);
  if (response.status === 404) return null;
  if (!response.ok) {
    const reason = (await response.text()).trim();
    throw new Error(reason === "" ? `${response.status} ${response.statusText}`.trim() : reason);
  }
  const body: unknown = await response.json();
  if (!isTaskStreamView(body)) throw new Error(`unexpected answer from ${url.split("?")[0]}`);
  return body;
}

const en = {
  title: "Tool calls",
  loading: "Loading…",
  empty: "No tool calls yet",
  gone: "This task is gone",
  failed: "Could not read: {reason}",
  open: "Open for {time}: {tool}",
  refresh: "Refresh",
  "status.running": "Running",
  "status.waiting": "Waiting on you",
  "status.done": "Done",
  "status.error": "Failed",
  "kind.host_call": "Host call",
  "kind.approval": "Approval",
  "kind.finding": "Finding",
  "kind.result": "Result",
};
const zh: Record<keyof typeof en, string> = {
  title: "工具调用",
  loading: "加载中…",
  empty: "还没有工具调用",
  gone: "这个任务已不存在",
  failed: "读取失败：{reason}",
  open: "已等待 {time}：{tool}",
  refresh: "刷新",
  "status.running": "运行中",
  "status.waiting": "等你处理",
  "status.done": "完成",
  "status.error": "失败",
  "kind.host_call": "主机调用",
  "kind.approval": "审批",
  "kind.finding": "发现",
  "kind.result": "结果",
};
export type StreamTextKey = keyof typeof en;

/** The panel's words in the app's locale, with `{name}` filled from `values`. */
export function streamText(locale: Locale, key: StreamTextKey, values: Record<string, string> = {}): string {
  return (locale === "zh" ? zh : en)[key].replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

/** A duration as the row shows it: milliseconds under a second, seconds with one decimal under a minute, else minutes. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

/** The name a row shows: the tool's, else its kind's word (a finding or a result names no tool). */
export function itemName(locale: Locale, item: ToolStreamItem): string {
  if (item.tool !== undefined && item.kind !== "finding" && item.kind !== "result") return item.tool;
  return item.kind === "tool" ? "" : streamText(locale, `kind.${item.kind}`);
}
