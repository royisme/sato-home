// RoomCards keeps each approval's failure with that card and ignores answers after disposal; its single-choice
// question cards (evo-a2) come from the room's deck: options, submit, the hint rule and a card kept after it leaves.
import { createRoot } from "solid-js";
import { expect, it, vi } from "vitest";
import type { AskingRequest } from "../src/api";
import { createChatStore } from "../src/chatStore";
import type { QuestionCardProps } from "../src/QuestionCard";
import { RoomCards } from "../src/RoomCards";

const cards = vi.hoisted(() => new Map<string, () => Promise<boolean>>());
const notices = vi.hoisted((): (() => string | null)[] => []);
const questionCards = vi.hoisted((): QuestionCardProps[] => []);

vi.mock("../src/QuestionCard", () => ({
  QuestionCard(props: QuestionCardProps) {
    questionCards.push(props);
    return null;
  },
}));

vi.mock("../src/conversation/Cards", () => ({
  ApprovalCard(props: { approval: { requestId: string }; onApprove: () => Promise<boolean> }) {
    cards.set(props.approval.requestId, props.onApprove);
    return null;
  },
  UiBlockCard: () => null,
}));
// Solid's Node renderer takes a single snapshot. Keep each inline Show's live condition for inspection.
vi.mock("solid-js", async (original) => ({
  ...(await original<object>()),
  Show(props: { when: string | null }) {
    notices.push(() => props.when);
    return null;
  },
}));

const UNUSED_DEPS = {
  fetch: async (): Promise<Response> => {
    throw new Error("an approval makes no question call");
  },
  token: () => "tok",
};

it("renders two approvals, isolates errors, and ignores a late response", async () => {
  const store = createChatStore();
  store.getState().setAttention({
    requests: ["first", "second"].map((id) => ({
      id,
      task: id,
      conv: "room",
      kind: "approval",
      summary: id,
      revision: 1,
      digest: id,
      deadlineAt: 10,
      at: 1,
    })),
    tasks: [],
  });
  let finish!: (value: "expired") => void;
  const pending = new Promise<"expired">((resolve) => {
    finish = resolve;
  });
  const dispose = createRoot((stop) => {
    RoomCards({
      conv: "room",
      chat: {
        state: store.getState,
        locale: "en",
        questionDeps: UNUSED_DEPS,
        refresh: () => {},
        answer: async (request) => {
          if (request.id === "first") throw new Error("offline");
          return pending;
        },
      },
    });
    return stop;
  });
  expect([...cards.keys()]).toEqual(["first", "second"]);
  expect(await cards.get("first")?.()).toBe(false);
  expect(notices.map((read) => read())).toEqual(["Your answer was not sent: offline", null]);
  const late = cards.get("second")?.();
  dispose();
  finish("expired");
  expect(await late).toBe(true);
  expect(notices[1]()).toBeNull();
});

type QuestionRow = AskingRequest & { prompt: string; schema: string; options: string[] };

const question = (id: string, over: Partial<QuestionRow> = {}): QuestionRow => ({
  id,
  task: id,
  conv: "room",
  kind: "question",
  summary: id,
  prompt: `Which for ${id}?`,
  schema: "choice.v1",
  options: ["SQLite", "DuckDB"],
  revision: 3,
  digest: "d".repeat(64),
  deadlineAt: 10,
  at: 1,
  ...over,
});

/** A room with these attention rows and a scripted gateway; the QuestionCards it renders are in `questionCards`. */
const mountQuestions = (rows: AskingRequest[], answers: Response[] = []) => {
  questionCards.length = 0;
  const store = createChatStore();
  const setRows = (next: AskingRequest[]) => store.getState().setAttention({ requests: next, tasks: [] });
  setRows(rows);
  const calls: { url: string; init?: RequestInit }[] = [];
  const queue = [...answers];
  const dispose = createRoot((stop) => {
    RoomCards({
      conv: "room",
      chat: {
        state: store.getState,
        locale: "en",
        questionDeps: {
          fetch: async (url, init) => {
            calls.push({ url, init });
            const next = queue.shift();
            if (next === undefined) throw new Error("unscripted call");
            return next;
          },
          token: () => "tok",
        },
        refresh: () => {},
        answer: async () => "applied",
      },
    });
    return stop;
  });
  const latest = (index: number) => {
    const props = questionCards[index];
    if (props === undefined) throw new Error(`no question card ${index}`);
    return props;
  };
  return { calls, dispose, setRows, latest };
};

it("renders a choice question as a question card, never as an approval, and submits the option's index", async () => {
  cards.clear();
  const room = mountQuestions(
    [question("q-1")],
    [Response.json({ id: "q-1", status: "answered", delivery: "sending" })],
  );
  expect(cards.size).toBe(0);
  expect(questionCards).toHaveLength(1);
  expect(room.latest(0).card.spec.options).toEqual(["SQLite", "DuckDB"]);
  // The deck holds the selection; the Node renderer takes one snapshot of the props, so the submit proves it.
  room.latest(0).onSelect(1);
  room.latest(0).onSubmit();
  await vi.waitFor(() => expect(room.calls).toHaveLength(1));
  expect(room.calls[0]?.url).toBe("/api/questions/answer?token=tok");
  expect(JSON.parse(String(room.calls[0]?.init?.body))).toMatchObject({ id: "q-1", revision: 3, optionIndex: 1 });
  room.dispose();
});

it("shows the text hint for one open question and not for two (D6 = a)", () => {
  const one = mountQuestions([question("q-1")]);
  expect(one.latest(0).showHint).toBe(true);
  one.dispose();

  const two = mountQuestions([question("q-1"), question("q-2")]);
  expect(questionCards).toHaveLength(2);
  expect(two.latest(0).showHint).toBe(false);
  expect(two.latest(1).showHint).toBe(false);
  two.dispose();
});

it("leaves another room's question and a form question out of the cards", () => {
  const room = mountQuestions([question("q-1", { conv: "other" }), question("q-2", { schema: "form.v1" })]);
  expect(questionCards).toHaveLength(0);
  room.dispose();
});
