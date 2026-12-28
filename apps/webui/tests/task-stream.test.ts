// The task tool stream (k-execstream-1): `isTaskStreamView` accepts the route's answer and refuses a malformed
// item, `fetchTaskStream` sends the token and the encoded id and reads a 404 as gone, and `TaskStreamBody` shows
// each state (loading, failed, gone, empty, rows with their statuses and the open call); the panel starts closed.
import { renderToString } from "@solidjs/web";
import { describe, expect, it } from "vitest";
import { isTaskStreamView, type TaskStreamView } from "../src/api-validate";
import { TaskStream, TaskStreamBody } from "../src/TaskStream";
import { fetchTaskStream, formatDuration } from "../src/taskStreamApi";
import { toolIcon } from "../src/toolIcon";
import { Code, FilePen, FileText, Globe, Terminal, Wrench } from "../src/ui";

const VIEW: TaskStreamView = {
  taskId: "t-1",
  state: "running",
  executor: "pi",
  items: [
    {
      id: "c-1",
      seq: 2,
      time: 1,
      executor: "pi",
      kind: "tool",
      tool: "bash",
      summary: "bun test",
      isError: false,
      durationMs: 1200,
      status: "done",
    },
    {
      id: "c-2",
      seq: 4,
      time: 2,
      executor: "pi",
      kind: "tool",
      tool: "read",
      summary: "src/a.ts",
      isError: true,
      durationMs: 7,
      status: "error",
    },
    {
      id: "req-1",
      seq: 5,
      time: 3,
      executor: "pi",
      kind: "approval",
      tool: "bash",
      summary: "rm -rf build",
      status: "waiting",
    },
    { id: "c-3", seq: 6, time: 4, executor: "pi", kind: "tool", tool: "bash", summary: "make", status: "running" },
  ],
  pendingTool: { toolUseId: "c-3", tool: "bash", startedAt: 4, elapsedMs: 180_000 },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("isTaskStreamView", () => {
  it("accepts the route's answer, with and without an open call", () => {
    expect(isTaskStreamView(VIEW)).toBe(true);
    expect(isTaskStreamView({ ...VIEW, pendingTool: undefined, items: [] })).toBe(true);
  });
  it("refuses an unknown status, an unknown kind, a missing summary or a bad open call", () => {
    const item = VIEW.items[0];
    expect(isTaskStreamView({ ...VIEW, items: [{ ...item, status: "stalled" }] })).toBe(false);
    expect(isTaskStreamView({ ...VIEW, items: [{ ...item, kind: "progress" }] })).toBe(false);
    expect(isTaskStreamView({ ...VIEW, items: [{ ...item, summary: undefined }] })).toBe(false);
    expect(isTaskStreamView({ ...VIEW, pendingTool: { tool: "bash" } })).toBe(false);
    expect(isTaskStreamView(null)).toBe(false);
  });
});

describe("fetchTaskStream", () => {
  it("sends the token and the encoded id, and returns the checked view", async () => {
    const urls: string[] = [];
    const view = await fetchTaskStream(
      {
        fetch: async (url) => {
          urls.push(url);
          return json(VIEW);
        },
        token: () => "to k",
      },
      "t/1",
    );
    expect(urls).toEqual(["/api/tasks/t%2F1/stream?token=to%20k"]);
    expect(view).toEqual(VIEW);
  });
  it("reads 404 as gone, rejects with the server's reason, and rejects a malformed answer", async () => {
    const deps = (response: Response) => ({ fetch: async () => response, token: () => "tok" });
    expect(await fetchTaskStream(deps(new Response("unknown task", { status: 404 })), "t-1")).toBeNull();
    await expect(fetchTaskStream(deps(new Response("token required", { status: 403 })), "t-1")).rejects.toThrow(
      "token required",
    );
    await expect(fetchTaskStream(deps(json({ taskId: "t-1" })), "t-1")).rejects.toThrow(
      "unexpected answer from /api/tasks/t-1/stream",
    );
  });
});

describe("TaskStreamBody", () => {
  const html = (state: Parameters<typeof TaskStreamBody>[0]["state"], locale: "en" | "zh" = "en") =>
    renderToString(() => TaskStreamBody({ locale, state, onRefresh: () => {} }));

  it("shows loading, a failed read with its reason, and a gone task", () => {
    expect(html({ kind: "loading" })).toContain("Loading…");
    expect(html({ kind: "loading" })).not.toContain("Refresh");
    expect(html({ kind: "failed", reason: "offline" })).toContain("Could not read: offline");
    expect(html({ kind: "gone" })).toContain("This task is gone");
  });

  it("shows an empty stream", () => {
    expect(html({ kind: "ready", view: { ...VIEW, items: [], pendingTool: undefined } })).toContain(
      "No tool calls yet",
    );
  });

  it("shows each row's status, name, duration and summary, and the open call", () => {
    const out = html({ kind: "ready", view: VIEW });
    for (const status of ["done", "error", "waiting", "running"]) expect(out).toContain(`data-status="${status}"`);
    for (const word of [
      "Done",
      "Failed",
      "Waiting on you",
      "Running",
      "bun test",
      "src/a.ts",
      "rm -rf build",
      "1.2 s",
      "7 ms",
      "Refresh",
    ]) {
      expect(out).toContain(word);
    }
    expect(out).toContain("Open for 3 min: bash");
    expect(html({ kind: "ready", view: VIEW }, "zh")).toContain("已等待 3 min：bash");
  });
});

it("the panel starts closed and reads nothing until opened", () => {
  const calls: string[] = [];
  const out = renderToString(() =>
    TaskStream({
      locale: "en",
      taskId: "t-1",
      deps: {
        fetch: async (url) => {
          calls.push(url);
          return json(VIEW);
        },
        token: () => "tok",
      },
    }),
  );
  expect(out).toContain('aria-expanded="false"');
  expect(out).toContain("Tool calls");
  expect(out).not.toContain("Loading…");
  expect(calls).toEqual([]);
});

it("formats durations by size", () => {
  expect(formatDuration(40)).toBe("40 ms");
  expect(formatDuration(1250)).toBe("1.3 s");
  expect(formatDuration(150_000)).toBe("3 min");
});

it("a tool's icon says what the call does, whatever the backend's spelling (k-webui-icons-1)", () => {
  expect(toolIcon("bash", "git status")).toBe(Terminal);
  expect(toolIcon("Bash", "python3 build.py")).toBe(Code);
  expect(toolIcon("run_feature", "novel")).toBe(Code);
  expect(toolIcon("WebSearch", "weather")).toBe(Globe);
  expect(toolIcon("browser_click", "Send")).toBe(Globe);
  expect(toolIcon("home_write", "notes.md")).toBe(FilePen);
  expect(toolIcon("Read", "src/a.ts")).toBe(FileText);
  expect(toolIcon("mcp__board__status", "")).toBe(Wrench);
});
