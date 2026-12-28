// The composer and its recipients (evo-a1): a `?to=` is taken once into the draft, and a `not_member`
// refusal keeps the draft, reads the list again and holds send until the refused chip is removed.
import { createRoot, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { NotMember } from "../src/api";
import { Composer } from "../src/Composer";
import { createChatStore } from "../src/chatStore";
import { hashFor } from "../src/route";
import { withPicked } from "../src/rows";

type Editor = { value: string; onValueChange: (value: string) => void; onSubmit: () => void };

const seen = vi.hoisted((): { editor?: Editor; control?: { disabled: boolean } } => ({}));

// Node resolves Solid's server build, whose memos and effects run once: the composer needs the real ones.
vi.mock("solid-js", () => vi.importActual("../node_modules/solid-js/dist/solid.js"));
// The editor and the send control need a document: each fake keeps the props the composer passes.
vi.mock("../src/conversation/ComposerEditor", () => ({
  ComposerEditor(props: Editor) {
    seen.editor = props;
    return null;
  },
}));
vi.mock("../src/conversation/ComposerParts", () => ({
  ComposerSendControl(props: { disabled: boolean }) {
    seen.control = props;
    return null;
  },
  ComposerAttachmentRow: () => null,
  ComposerNotice: () => null,
}));
vi.mock("../src/ui", async (original) => ({
  ...(await original<object>()),
  IconButton: () => null,
  Plus: () => null,
  useText: () => ({ t: (key: string) => key }),
}));

afterEach(() => vi.unstubAllGlobals());

/** A composer for space `c1`, whose one bot is `a`, at `hash`. */
function mount(hash: string) {
  const location = { hash };
  const replaceState = vi.fn((_state: null, _title: string, url: string) => {
    location.hash = url;
  });
  vi.stubGlobal("window", {
    location,
    history: { state: null, replaceState },
    addEventListener() {},
    removeEventListener() {},
  });
  const store = createChatStore();
  store.getState().setThreads([{ conv: "c1", name: "One", lastSeq: 0, last: null, members: ["a"] }]);
  const send = vi.fn(async (): Promise<void> => {
    throw new NotMember("refused", ["a"]);
  });
  const refresh = vi.fn();
  const chat = {
    locale: "en" as const,
    state: store.getState,
    refresh,
    api: { upload: vi.fn() },
    loader: { send, stop: async () => {} },
  };
  const dispose = createRoot((stop) => {
    Composer({ chat, conv: "c1", running: false });
    return stop;
  });
  flush();
  const editor = seen.editor;
  if (editor === undefined) throw new Error("the composer drew no editor");
  return { editor, location, replaceState, send, refresh, dispose };
}

it("puts a member preselected by the hash into the draft and takes it out of the address", () => {
  const { editor, location, replaceState, dispose } = mount(hashFor("c1", false, "a"));
  expect(editor.value).toBe(withPicked("", "a"));
  expect(replaceState).toHaveBeenCalledOnce();
  expect(location.hash).toBe(hashFor("c1"));
  dispose();
});

it("puts no chip in for a preselected bot that is not in the space", () => {
  const { editor, location, dispose } = mount(hashFor("c1", false, "gone"));
  expect(editor.value).toBe("");
  expect(location.hash).toBe(hashFor("c1"));
  dispose();
});

it("keeps the draft, reads the list again and stays off until the refused chip is gone", async () => {
  const { editor, send, refresh, dispose } = mount(hashFor("c1"));
  const draft = withPicked("hello", "a");
  const submit = () => {
    editor.onSubmit();
    flush();
  };

  editor.onValueChange(draft);
  flush();
  expect(seen.control?.disabled).toBe(false);
  submit();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  flush();

  expect(send).toHaveBeenCalledExactlyOnceWith("c1", "@a hello", ["a"]);
  expect(editor.value).toBe(draft);
  expect(seen.control?.disabled).toBe(true);
  submit();
  expect(send).toHaveBeenCalledOnce();

  editor.onValueChange("hello");
  flush();
  expect(seen.control?.disabled).toBe(false);
  dispose();
});
