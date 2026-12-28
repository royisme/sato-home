// The single-choice question cards (evo-a2): the route calls and their status table, the deck that keeps a
// card after it leaves the attention, the D6 = a hint rule, and the stream's `attention_changed` refresh.
// The gateway is a fake `fetch`; the deck, the api and the stream are the real modules.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskingRequest } from "../src/api";
import { answerQuestion, choiceOf, readQuestionStatus } from "../src/api-questions";
import { createChatStore } from "../src/chatStore";
import { type CardState, createQuestionDeck, type QuestionCardView, showsTextHint } from "../src/questionDeck";
import { ATTENTION_DEBOUNCE_MS, type EventSourceLike, openRoomStream } from "../src/roomStream";

/** The attention row as the gateway sends it: `AskingRequest` plus the question's own fields. */
type Row = AskingRequest & { prompt?: string; schema?: string; options?: unknown[] };

const row = (over: Partial<Row> = {}): Row => ({
  id: "q-1",
  task: "t-1",
  conv: "room",
  kind: "question",
  summary: "Which database?",
  prompt: "Which database?",
  schema: "choice.v1",
  options: ["SQLite", "DuckDB"],
  revision: 3,
  digest: "d".repeat(64),
  deadlineAt: 10,
  at: 1,
  ...over,
});

const spec = (over: Partial<Row> = {}) => {
  const question = choiceOf(row(over));
  if (question === undefined) throw new Error("a choice question");
  return question;
};

type Call = { url: string; init?: RequestInit };

/** A fake gateway: one scripted answer per call, every call recorded. */
const gateway = (...answers: (Response | Error)[]) => {
  const calls: Call[] = [];
  const queue = [...answers];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const next = queue.shift();
    if (next === undefined) throw new Error(`unscripted call to ${url}`);
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, deps: { fetch, token: () => "tok" } };
};

const refused = (status: number, code: string, message = code, extra: { answeredVia?: string } = {}) =>
  Response.json({ code, message, ...extra }, { status });

type StatusBody = { status: string; delivery?: string; answeredVia?: string; answeredAt?: number };

const status = (body: StatusBody) => Response.json({ id: "q-1", revision: 3, deadlineAt: 10, ...body });

describe("choiceOf", () => {
  it("reads a choice.v1 question and leaves approvals, forms and rows without options alone", () => {
    expect(choiceOf(row())).toEqual({
      id: "q-1",
      conv: "room",
      revision: 3,
      digest: "d".repeat(64),
      deadlineAt: 10,
      prompt: "Which database?",
      options: ["SQLite", "DuckDB"],
    });
    expect(choiceOf(row({ kind: "approval" }))).toBeUndefined();
    expect(choiceOf(row({ schema: "form.v1" }))).toBeUndefined();
    expect(choiceOf(row({ options: [] }))).toBeUndefined();
    expect(choiceOf(row({ options: ["a", 1] }))).toBeUndefined();
    expect(choiceOf(row({ prompt: undefined }))).toBeUndefined();
  });
});

describe("answerQuestion", () => {
  it("posts exactly the five keys of choice.v1 with the page token", async () => {
    const g = gateway(Response.json({ id: "q-1", status: "answered", delivery: "sending" }));
    expect(await answerQuestion(g.deps, spec(), 1)).toEqual({ kind: "answered", delivery: "sending" });
    expect(g.calls[0]?.url).toBe("/api/questions/answer?token=tok");
    expect(g.calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(g.calls[0]?.init?.body))).toEqual({
      id: "q-1",
      revision: 3,
      digest: "d".repeat(64),
      schema: "choice.v1",
      optionIndex: 1,
    });
  });

  it("maps every status of the frozen table", async () => {
    const answer = async (response: Response) => answerQuestion(gateway(response).deps, spec(), 0);
    expect(await answer(refused(409, "stale_revision"))).toEqual({ kind: "stale" });
    expect(await answer(refused(409, "digest_mismatch"))).toEqual({ kind: "stale" });
    expect(await answer(refused(409, "already_answered", "x", { answeredVia: "telegram" }))).toEqual({
      kind: "answered_elsewhere",
      answeredVia: "telegram",
    });
    expect(await answer(refused(409, "already_answered"))).toEqual({ kind: "answered_elsewhere" });
    expect(await answer(refused(409, "invalidated"))).toEqual({ kind: "invalidated" });
    expect(await answer(refused(410, "expired"))).toEqual({ kind: "expired" });
    expect(await answer(refused(422, "invalid_value", "outside"))).toEqual({
      kind: "invalid_value",
      message: "outside",
    });
    expect(await answer(refused(503, "executor_unavailable", "no executor"))).toEqual({
      kind: "unavailable",
      message: "no executor",
    });
    for (const code of [400, 404, 405, 413, 415]) {
      expect(await answer(refused(code, "x", "nope"))).toEqual({ kind: "refused", status: code, message: "nope" });
    }
    expect(await answer(new Response("token required", { status: 403 }))).toEqual({
      kind: "refused",
      status: 403,
      message: "token required",
    });
  });
});

describe("readQuestionStatus", () => {
  it("reads the projection, answers null for 404 and rejects a body it does not know", async () => {
    const g = gateway(status({ status: "answered", delivery: "recorded", answeredVia: "telegram", answeredAt: 5 }));
    expect(await readQuestionStatus(g.deps, "q-1")).toMatchObject({ status: "answered", answeredVia: "telegram" });
    expect(g.calls[0]?.url).toBe("/api/questions/q-1?token=tok");
    expect(await readQuestionStatus(gateway(refused(404, "unknown_question")).deps, "q-1")).toBeNull();
    await expect(readQuestionStatus(gateway(status({ status: "weird" })).deps, "q-1")).rejects.toThrow("unexpected");
  });
});

describe("question deck", () => {
  const make = (...answers: (Response | Error)[]) => {
    const g = gateway(...answers);
    const refresh = vi.fn();
    const deck = createQuestionDeck({ api: g.deps, refresh });
    return { ...g, deck, refresh };
  };
  const only = (deck: ReturnType<typeof createQuestionDeck>) => {
    const card = deck.cards()[0];
    if (card === undefined) throw new Error("the deck holds a card");
    return card;
  };

  it("selects an option and submits its index; the card turns answered and the attention is read again", async () => {
    const m = make(Response.json({ id: "q-1", status: "answered", delivery: "sending" }));
    m.deck.sync([spec()]);
    m.deck.select("q-1:3", 1);
    expect(only(m.deck)).toMatchObject({ state: "pending", selectedIndex: 1 });
    await m.deck.submit("q-1:3");
    expect(only(m.deck)).toMatchObject({ state: "answered", selectedIndex: 1 });
    expect(JSON.parse(String(m.calls[0]?.init?.body)).optionIndex).toBe(1);
    expect(m.refresh).toHaveBeenCalledTimes(1);
  });

  it("does not submit without a selection", async () => {
    const m = make();
    m.deck.sync([spec()]);
    await m.deck.submit("q-1:3");
    expect(m.calls).toHaveLength(0);
    expect(only(m.deck).state).toBe("pending");
  });

  it("keeps a card the attention dropped and shows where it was answered", async () => {
    const m = make(status({ status: "answered", delivery: "recorded", answeredVia: "telegram" }));
    m.deck.sync([spec()]);
    m.deck.select("q-1:3", 0);
    m.deck.sync([]);
    expect(only(m.deck).state).toBe("checking");
    await vi.waitFor(() => expect(only(m.deck).state).toBe("answered_elsewhere"));
    expect(only(m.deck)).toMatchObject({ answeredVia: "telegram", selectedIndex: 0 });
    m.deck.sync([]);
    expect(m.deck.cards()).toHaveLength(1);
    m.deck.dismiss("q-1:3");
    expect(m.deck.cards()).toHaveLength(0);
  });

  it("settles a dropped card by the status read", async () => {
    const cases: [StatusBody, string][] = [
      [{ status: "expired" }, "expired"],
      [{ status: "cancelled" }, "closed"],
      [{ status: "closed" }, "closed"],
      [{ status: "answered", delivery: "uncertain", answeredVia: "page" }, "answered_uncertain"],
      [{ status: "answered", delivery: "abandoned", answeredVia: "page" }, "closed"],
      [{ status: "answered", delivery: "recorded", answeredVia: "page" }, "answered"],
      [{ status: "answered", delivery: "recorded" }, "answered_elsewhere"],
    ];
    for (const [body, state] of cases) {
      const m = make(status(body));
      m.deck.sync([spec()]);
      m.deck.sync([]);
      await vi.waitFor(() => expect(only(m.deck).state).toBe(state));
    }
    const gone = make(refused(404, "unknown_question"));
    gone.deck.sync([spec()]);
    gone.deck.sync([]);
    await vi.waitFor(() => expect(only(gone.deck).state).toBe("closed"));
  });

  it("returns a dropped card that is still pending to the owner, and says so when the check cannot be read", async () => {
    const pending = make(status({ status: "pending" }));
    pending.deck.sync([spec()]);
    pending.deck.sync([]);
    await vi.waitFor(() => expect(only(pending.deck).state).toBe("pending"));

    const down = make(new Error("offline"), status({ status: "expired" }));
    down.deck.sync([spec()]);
    down.deck.sync([]);
    await vi.waitFor(() => expect(only(down.deck).notice?.key).toBe("question.checkFailed"));
    expect(only(down.deck).state).toBe("checking");
    await down.deck.retryCheck("q-1:3");
    expect(only(down.deck).state).toBe("expired");
  });

  it("maps a submit's refusal to the card's state and keeps the selection", async () => {
    const cases: [Response, string][] = [
      [refused(409, "stale_revision"), "stale"],
      [refused(409, "already_answered", "x", { answeredVia: "voice" }), "answered_elsewhere"],
      [refused(409, "invalidated"), "closed"],
      [refused(410, "expired"), "expired"],
      [Response.json({ id: "q-1", status: "answered", delivery: "uncertain" }), "answered_uncertain"],
      [Response.json({ id: "q-1", status: "answered", delivery: "abandoned" }), "closed"],
    ];
    for (const [response, state] of cases) {
      const m = make(response);
      m.deck.sync([spec()]);
      m.deck.select("q-1:3", 0);
      await m.deck.submit("q-1:3");
      expect(only(m.deck)).toMatchObject({ state, selectedIndex: 0 });
    }
  });

  it("keeps the card editable with the real reason after 422, 503 and a protocol refusal", async () => {
    for (const [response, key, reason] of [
      [refused(422, "invalid_value", "outside the options"), "question.invalid", "outside the options"],
      [refused(503, "executor_unavailable", "no executor"), "question.failed", "no executor"],
      [refused(413, "body_too_large", "too big"), "question.failed", "413 too big"],
    ] as const) {
      const m = make(response);
      m.deck.sync([spec()]);
      m.deck.select("q-1:3", 1);
      await m.deck.submit("q-1:3");
      expect(only(m.deck)).toMatchObject({ state: "pending", selectedIndex: 1, notice: { key, values: { reason } } });
    }
  });

  it("checks the status before sending again when a submit gets no answer", async () => {
    const m = make(new Error("timeout"), status({ status: "answered", delivery: "sending", answeredVia: "page" }));
    m.deck.sync([spec()]);
    m.deck.select("q-1:3", 0);
    await m.deck.submit("q-1:3");
    expect(only(m.deck).state).toBe("answered");
    expect(m.calls.map((call) => call.url.split("?")[0])).toEqual(["/api/questions/answer", "/api/questions/q-1"]);

    const still = make(new Error("timeout"), status({ status: "pending" }));
    still.deck.sync([spec()]);
    still.deck.select("q-1:3", 0);
    await still.deck.submit("q-1:3");
    expect(only(still.deck)).toMatchObject({ state: "pending", notice: { key: "question.failed" } });
  });

  it("treats a new revision as a new card and never moves the old selection", () => {
    const m = make();
    m.deck.sync([spec()]);
    m.deck.select("q-1:3", 1);
    m.deck.sync([spec({ revision: 4, digest: "e".repeat(64) })]);
    const keys = m.deck.cards().map((card) => [card.key, card.selectedIndex]);
    expect(keys).toEqual([
      ["q-1:3", 1],
      ["q-1:4", null],
    ]);
  });

  it("ignores a late answer after dispose and a selection outside the options", async () => {
    let release!: (response: Response) => void;
    const late = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const deck = createQuestionDeck({
      api: { fetch: () => late, token: () => "tok" },
      refresh: () => {
        throw new Error("a disposed deck refreshes nothing");
      },
    });
    deck.sync([spec()]);
    deck.select("q-1:3", 5);
    expect(deck.cards()[0]?.selectedIndex).toBeNull();
    deck.select("q-1:3", 0);
    const sent = deck.submit("q-1:3");
    deck.dispose();
    release(Response.json({ id: "q-1", status: "answered", delivery: "ready" }));
    await sent;
    expect(deck.cards()[0]?.state).toBe("submitting");
  });

  it("tells subscribers about each change", async () => {
    const m = make(Response.json({ id: "q-1", status: "answered", delivery: "ready" }));
    const heard = vi.fn();
    m.deck.subscribe(heard);
    m.deck.sync([spec()]);
    m.deck.select("q-1:3", 0);
    await m.deck.submit("q-1:3");
    expect(heard.mock.calls.length).toBeGreaterThanOrEqual(4);
  });
});

describe("the text hint (D6 = a)", () => {
  const cards = (...states: CardState[]): QuestionCardView[] =>
    states.map((state, index) => ({ key: `k${index}`, spec: spec(), selectedIndex: null, state, notice: null }));

  it("shows for exactly one open question and for none of two or more", () => {
    expect(showsTextHint(cards("pending"))).toBe(true);
    expect(showsTextHint(cards("pending", "pending"))).toBe(false);
    expect(showsTextHint(cards())).toBe(false);
  });

  it("counts only open cards, so a read-only card beside one open question leaves the hint", () => {
    expect(showsTextHint(cards("pending", "answered", "expired", "checking"))).toBe(true);
    expect(showsTextHint(cards("answered"))).toBe(false);
  });
});

describe("attention_changed on the room stream", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  class Source implements EventSourceLike {
    listeners = new Map<string, (event: { data?: unknown }) => void>();
    addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
      this.listeners.set(type, listener);
    }
    close() {}
  }

  it("coalesces a burst of frames into one refresh and stops with the stream", () => {
    const source = new Source();
    const onAttention = vi.fn();
    const close = openRoomStream(
      {
        store: createChatStore(),
        token: () => "tok",
        createSource: () => source,
        setTimer: (run, ms) => setTimeout(run, ms),
        clearTimer: (timer) => clearTimeout(timer),
        onIdle: () => {},
        onAttention,
      },
      "room",
    );
    const frame = source.listeners.get("attention_changed");
    if (frame === undefined) throw new Error("the stream listens for attention_changed");
    frame({ data: "{}" });
    frame({ data: "{}" });
    frame({ data: "{}" });
    expect(onAttention).not.toHaveBeenCalled();
    vi.advanceTimersByTime(ATTENTION_DEBOUNCE_MS);
    expect(onAttention).toHaveBeenCalledTimes(1);
    frame({ data: "{}" });
    vi.advanceTimersByTime(ATTENTION_DEBOUNCE_MS);
    expect(onAttention).toHaveBeenCalledTimes(2);
    frame({ data: "{}" });
    close();
    vi.advanceTimersByTime(ATTENTION_DEBOUNCE_MS * 4);
    expect(onAttention).toHaveBeenCalledTimes(2);
  });
});
