// Purpose: the Artifact Dock's workspace reads (k-webui-artifact-1): each validator accepts the gateway's answer and
// refuses a malformed one, each fetcher sends the conv, its parameters and the token and returns the checked answer,
// a failed read rejects with the server's reason, and the breadcrumb, size and diff-line helpers read as the dock shows.
import { describe, expect, it } from "vitest";
import {
  crumbsOf,
  diffLineKind,
  fetchDiff,
  fetchFile,
  fetchFiles,
  fetchTasks,
  formatBytes,
  isWorkspaceDiff,
  isWorkspaceFile,
  isWorkspaceListing,
  isWorkspaceTask,
} from "../src/dock/workspaceApi";

const LISTING = {
  rootExists: true,
  sub: "notes",
  entries: [
    { name: "a", path: "notes/a", kind: "dir" },
    { name: "b.md", path: "notes/b.md", kind: "file", bytes: 12 },
  ],
};
const FILE = { path: "notes/b.md", name: "b.md", bytes: 12, truncated: false, content: "hello [secret]" };
const DIFF = { available: true, status: " M b.md", diff: "@@ -1 +1 @@\n-a\n+b", truncated: false };
const TASK = { id: "t-1", state: "running", objective: "build", executor: "pi", updatedAt: 5 };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const recorder = (body: unknown, status = 200) => {
  const urls: string[] = [];
  return {
    urls,
    deps: {
      fetch: async (url: string) => {
        urls.push(url);
        return json(body, status);
      },
      token: () => "to k",
    },
  };
};

describe("validators", () => {
  it("accept the gateway's answers", () => {
    expect(isWorkspaceListing(LISTING)).toBe(true);
    expect(isWorkspaceListing({ rootExists: false, sub: "", entries: [] })).toBe(true);
    expect(isWorkspaceFile(FILE)).toBe(true);
    expect(isWorkspaceDiff(DIFF)).toBe(true);
    expect(isWorkspaceTask(TASK)).toBe(true);
  });
  it("refuse a wrong kind, a missing field or a wrong type", () => {
    expect(isWorkspaceListing({ ...LISTING, entries: [{ name: "x", path: "x", kind: "link" }] })).toBe(false);
    expect(isWorkspaceListing({ ...LISTING, rootExists: "yes" })).toBe(false);
    expect(isWorkspaceFile({ ...FILE, content: undefined })).toBe(false);
    expect(isWorkspaceDiff({ ...DIFF, truncated: 0 })).toBe(false);
    expect(isWorkspaceTask({ ...TASK, updatedAt: "now" })).toBe(false);
    expect(isWorkspaceListing(null)).toBe(false);
  });
});

describe("fetchers", () => {
  it("send the conv, the parameters and the token, and return the checked answer", async () => {
    const files = recorder(LISTING);
    expect(await fetchFiles(files.deps, "thread:id:1", "notes")).toEqual(LISTING);
    const root = recorder(LISTING);
    await fetchFiles(root.deps, "chat", "");
    const file = recorder(FILE);
    expect(await fetchFile(file.deps, "chat", "notes/b.md")).toEqual(FILE);
    const diff = recorder(DIFF);
    expect(await fetchDiff(diff.deps, "chat")).toEqual(DIFF);
    const tasks = recorder({ tasks: [TASK] });
    expect(await fetchTasks(tasks.deps, "chat")).toEqual([TASK]);
    expect([...files.urls, ...root.urls, ...file.urls, ...diff.urls, ...tasks.urls]).toEqual([
      "/api/workspace/files?conv=thread%3Aid%3A1&sub=notes&token=to+k",
      "/api/workspace/files?conv=chat&token=to+k",
      "/api/workspace/file?conv=chat&path=notes%2Fb.md&token=to+k",
      "/api/workspace/diff?conv=chat&token=to+k",
      "/api/workspace/tasks?conv=chat&token=to+k",
    ]);
  });
  it("reject with the server's reason, and reject a malformed answer", async () => {
    const deps = (response: Response) => ({ fetch: async () => response, token: () => "tok" });
    await expect(fetchFile(deps(new Response("binary file", { status: 415 })), "chat", "x")).rejects.toThrow(
      "binary file",
    );
    await expect(fetchDiff(deps(json({ available: true })), "chat")).rejects.toThrow(
      "unexpected answer from /api/workspace/diff",
    );
    await expect(fetchTasks(deps(json({ tasks: [{ id: 1 }] })), "chat")).rejects.toThrow(
      "unexpected answer from /api/workspace/tasks",
    );
  });
});

describe("helpers", () => {
  it("build the breadcrumb, sizes and diff-line kinds", () => {
    expect(crumbsOf("")).toEqual([]);
    expect(crumbsOf("a/b")).toEqual([
      { label: "a", path: "a" },
      { label: "b", path: "a/b" },
    ]);
    expect(formatBytes(12)).toBe("12 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(["+++ b/x", "+a", "-b", "@@ -1 +1 @@", " c"].map(diffLineKind)).toEqual([
      "meta",
      "add",
      "del",
      "hunk",
      "plain",
    ]);
  });
});
