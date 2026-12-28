// Purpose: the composer after an expired page token (k-webui-uxfix-1): a send refused with `403 token required`
// keeps the draft in sessionStorage and shows one notice whose Reload action reloads the page; a kept draft comes
// back when the composer mounts, and a send the server took clears it.
import { createRoot, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { RouteError } from "../src/api";
import { Composer } from "../src/Composer";
import { createChatStore } from "../src/chatStore";
import { DRAFT_PREFIX } from "../src/drafts";

type Editor = { value: string; onValueChange: (value: string) => void; onSubmit: () => void };
type Notice = { body: string; actionLabel?: string; onAction?: () => void };

const seen = vi.hoisted((): { editor?: Editor; notices: Notice[] } => ({ notices: [] }));

// Node resolves Solid's server build, whose memos and effects run once: the composer needs the real ones.
vi.mock("solid-js", () => vi.importActual("../node_modules/solid-js/dist/solid.js"));
// The editor and the notice need a document: each fake keeps the props the composer passes.
vi.mock("../src/conversation/ComposerEditor", () => ({
  ComposerEditor(props: Editor) {
    seen.editor = props;
    return null;
  },
}));
vi.mock("../src/conversation/ComposerParts", () => ({
  ComposerSendControl: () => null,
  ComposerAttachmentRow: () => null,
  ComposerNotice(props: Notice) {
    seen.notices.push(props);
    return null;
  },
}));
vi.mock("../src/ui", async (original) => ({
  ...(await original<object>()),
  IconButton: () => null,
  Plus: () => null,
  useText: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  seen.notices = [];
});

/** A composer for `c1` whose send does `send`, over a session storage holding `kept`. */
function mount(send: () => Promise<void>, kept: Record<string, string> = {}) {
  const items = new Map(Object.entries(kept));
  const reload = vi.fn();
  vi.stubGlobal("window", {
    location: { hash: "", reload },
    history: { state: null, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  });
  const store = createChatStore();
  store.getState().setThreads([{ conv: "c1", name: "One", lastSeq: 0, last: null, members: [] }]);
  const loader = { send: vi.fn(send), stop: async () => {} };
  const chat = { locale: "en" as const, state: store.getState, refresh: vi.fn(), api: { upload: vi.fn() }, loader };
  const dispose = createRoot((stop) => {
    Composer({ chat, conv: "c1", running: false });
    return stop;
  });
  flush();
  const editor = seen.editor;
  if (editor === undefined) throw new Error("the composer drew no editor");
  return { editor, items, reload, loader, dispose };
}

it("keeps the draft and offers a reload when a send meets 403 token required", async () => {
  const { editor, items, reload, loader, dispose } = mount(async () => {
    throw new RouteError("token required", 403);
  });
  editor.onValueChange("还没发出的话");
  flush();
  editor.onSubmit();
  await vi.waitFor(() => expect(items.get(`${DRAFT_PREFIX}c1`)).toBe("还没发出的话"));
  flush();
  expect(loader.send).toHaveBeenCalledOnce();
  const notice = seen.notices.find((each) => each.actionLabel !== undefined);
  expect(notice?.body).toContain("Session expired");
  expect(notice?.actionLabel).toBe("Reload");
  expect(seen.notices.some((each) => each.body.includes("Not sent"))).toBe(false);
  notice?.onAction?.();
  expect(reload).toHaveBeenCalledOnce();
  expect(editor.value).toBe("还没发出的话");
  dispose();
});

it("puts a kept draft back on mount and clears it after a send the server took", async () => {
  const { editor, items, loader, dispose } = mount(async () => {}, { [`${DRAFT_PREFIX}c1`]: "kept words" });
  expect(editor.value).toBe("kept words");
  expect(items.has(`${DRAFT_PREFIX}c1`)).toBe(false);
  items.set(`${DRAFT_PREFIX}c1`, "stale copy");
  editor.onSubmit();
  await vi.waitFor(() => expect(items.has(`${DRAFT_PREFIX}c1`)).toBe(false));
  expect(loader.send).toHaveBeenCalledExactlyOnceWith("c1", "kept words", []);
  dispose();
});
