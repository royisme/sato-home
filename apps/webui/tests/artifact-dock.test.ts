// Purpose: the Artifact Dock (k-webui-artifact-1) renders on the server: its tab strip with one selected tab in both
// locales, the Artifacts tab empty, listed, opened (no Expand inside the dock) and gone (k-artifacts-2),
// the Files and Changes views and the Tasks view per state, and the width clamp and kept width.
import { renderToString } from "@solidjs/web";
import { createComponent } from "solid-js";
import { describe, expect, it } from "vitest";
import type { ChatWidget } from "../src/api-validate";
import type { Artifact } from "../src/artifacts/artifactsApi";
import type { Content } from "../src/artifacts/content";
import { DockArtifactsView } from "../src/artifacts/DockArtifacts";
import type { ListLoad } from "../src/artifacts/listRead";
import { clampDockWidth, DOCK_DEFAULT, DockTabStrip, savedDockWidth } from "../src/dock/ArtifactDock";
import { ChangesView, FilesView } from "../src/dock/FilesTab";
import { TasksView } from "../src/dock/TasksTab";

const DEPS = { fetch: async () => new Response("{}"), token: () => "tok" };
const noop = () => {};

describe("tab strip", () => {
  it("shows four tabs with the open one selected, in en and zh", () => {
    const html = renderToString(() => createComponent(DockTabStrip, { locale: "en", tab: "files", onTabChange: noop }));
    expect(html).toContain('role="tablist"');
    for (const word of ["Artifacts", "Files", "Tasks", "Space"]) expect(html).toContain(word);
    expect(html.match(/aria-selected="true"/g)?.length).toBe(1);
    expect(html).toMatch(/aria-selected="true"[^>]*>Files|id="dock-tab-files"[^>]*aria-selected="true"/);
    const zh = renderToString(() => createComponent(DockTabStrip, { locale: "zh", tab: "space", onTabChange: noop }));
    for (const word of ["产物", "文件", "任务", "空间"]) expect(zh).toContain(word);
  });
});

describe("artifacts", () => {
  const items: Artifact[] = [
    { id: "w:5", kind: "chart", title: "Week", at: 5, conv: "thread:a", space: "a" },
    {
      id: "f:n/r.md",
      kind: "file",
      title: "r.md",
      path: "/h/n/r.md",
      bytes: 3,
      modifiedAt: 2,
      at: 2,
      conv: null,
      space: null,
    },
  ];
  const view = (load: ListLoad, openId: string | null, content: Content = { kind: "loading" }) =>
    renderToString(() =>
      createComponent(DockArtifactsView, {
        locale: "en",
        load,
        openId,
        content,
        now: 10,
        fileUrl: (path: string) => path,
        onOpen: noop,
        onOpenPage: noop,
        onRetryList: noop,
        onRetryContent: noop,
        onRefuse: noop,
      }),
    );
  const ready = (list: Artifact[]): ListLoad => ({ kind: "ready", list: { items: list, truncated: false } });

  it("shows the empty note for a room with nothing made", () => {
    expect(view(ready([]), null)).toContain("Nothing made in this room yet.");
  });

  it("lists the room's files and widgets as rows without size or room", () => {
    const html = view(ready(items), null);
    expect(html.match(/artifacts-dock-row/g)?.length).toBe(2);
    expect(html).toContain("Week");
    expect(html).not.toContain("3 B");
  });

  it("opens a widget in place with the way back and to its page, with no Expand", () => {
    const widget: ChatWidget = { kind: "chart", chartType: "bar", title: "Week", data: [{ label: "Mon", value: 2 }] };
    const html = view(ready(items), "w:5", { kind: "widget", widget });
    expect(html).toContain("All in this room");
    expect(html).toContain("Open page");
    expect(html).toContain("genui-chart");
    expect(html).not.toContain("Expand");
  });

  it("says gone for a widget the room's list does not hold", () => {
    const html = view(ready(items), "w:99");
    expect(html).toContain("This file is gone");
    expect(html).not.toContain("Open page");
  });
});

describe("files and changes", () => {
  const listing = {
    rootExists: true,
    sub: "notes",
    entries: [
      { name: "deep", path: "notes/deep", kind: "dir" as const },
      { name: "b.md", path: "notes/b.md", kind: "file" as const, bytes: 2048 },
    ],
  };

  it("shows loading, a failed read, a missing folder and an empty folder", () => {
    const view = (props: Parameters<typeof FilesView>[0]) => renderToString(() => createComponent(FilesView, props));
    expect(view({ locale: "en", listing: { kind: "loading" }, preview: null, onOpen: noop })).toContain("Loading…");
    expect(
      view({ locale: "en", listing: { kind: "failed", reason: "offline" }, preview: null, onOpen: noop }),
    ).toContain("Could not read: offline");
    const none = { kind: "ready" as const, value: { rootExists: false, sub: "", entries: [] } };
    expect(view({ locale: "en", listing: none, preview: null, onOpen: noop })).toContain(
      "This space has no folder yet.",
    );
    const empty = { kind: "ready" as const, value: { rootExists: true, sub: "", entries: [] } };
    expect(view({ locale: "en", listing: empty, preview: null, onOpen: noop })).toContain("This folder is empty.");
  });

  it("shows the breadcrumb, the entries and a truncated preview", () => {
    const preview = {
      kind: "ready" as const,
      value: { path: "notes/b.md", name: "b.md", bytes: 70000, truncated: true, content: "line [secret]" },
    };
    const html = renderToString(() =>
      createComponent(FilesView, { locale: "en", listing: { kind: "ready", value: listing }, preview, onOpen: noop }),
    );
    for (const word of ["Workspace", "notes", "deep/", "b.md", "2.0 KB", "68.4 KB", "Truncated", "line [secret]"]) {
      expect(html).toContain(word);
    }
  });

  it("shows a non-git space, no changes, and a styled diff", () => {
    const view = (diff: Parameters<typeof ChangesView>[0]["diff"]) =>
      renderToString(() => createComponent(ChangesView, { locale: "en", diff }));
    const blank = { available: false, status: "", diff: "", truncated: false };
    expect(view({ kind: "ready", value: blank })).toContain("This space is not a git repository.");
    expect(view({ kind: "ready", value: { ...blank, available: true } })).toContain("No uncommitted changes.");
    const html = view({
      kind: "ready",
      value: { available: true, status: " M b.md", diff: "@@ -1 +1 @@\n-a\n+b", truncated: false },
    });
    for (const kind of ["hunk", "del", "add"]) expect(html).toContain(`data-line="${kind}"`);
    expect(html).toContain("M b.md");
  });
});

describe("tasks", () => {
  it("shows each task's state, objective and executor with its closed tool stream, and the empty note", () => {
    const tasks = [{ id: "t-1", state: "running", objective: "build the site", executor: "pi", updatedAt: 0 }];
    const html = renderToString(() =>
      createComponent(TasksView, { locale: "en", deps: DEPS, tasks: { kind: "ready", value: tasks } }),
    );
    for (const word of ['data-state="running"', "build the site", "pi ·", "Tool calls", 'aria-expanded="false"']) {
      expect(html).toContain(word);
    }
    const empty = renderToString(() =>
      createComponent(TasksView, { locale: "en", deps: DEPS, tasks: { kind: "ready", value: [] } }),
    );
    expect(empty).toContain("No tasks in this room yet.");
  });
});

describe("width", () => {
  it("clamps to 320..680 and reads the kept width", () => {
    expect(clampDockWidth(100)).toBe(320);
    expect(clampDockWidth(900)).toBe(680);
    expect(clampDockWidth(455.4)).toBe(455);
    expect(clampDockWidth(Number.NaN)).toBe(DOCK_DEFAULT);
    expect(savedDockWidth(undefined)).toBe(400);
    expect(savedDockWidth({ getItem: () => "500" })).toBe(500);
    expect(savedDockWidth({ getItem: () => "junk" })).toBe(400);
    expect(savedDockWidth({ getItem: () => null })).toBe(400);
  });
});
