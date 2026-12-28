// The question notification (s-ask-3): the owner is told about a task's question by voice, and
// the phone's card is the only answer channel. The contact speaks the row once when the owner is
// there, sends no second card when they are not, says nothing at night, and never says a word
// about a question that was already answered.
// Caller: `bun test`. The fixtures are in `contact-fixture.ts`: a fake clock, a fake presence and
// a fake scheduler; no task runs, no provider is reached.

import { expect, test } from "bun:test";
import { MORNING, NIGHT, absent, setup } from "./contact-fixture";

/** The question as the executor asked it, with the request row it waits on. */
const QUESTION = {
  kind: "question",
  requestId: "req-1",
  text: "Which database should I use?",
} as const;

test("an owner who is there hears the question once, and the row is acknowledged", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue({ ...QUESTION });
    const run = await s.attempt(made.id);

    // One batch, one row: the voice says the task's question once.
    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]).toHaveLength(1);
    expect(s.batches[0]![0]).toMatchObject({
      id: made.id,
      kind: "question",
      requestId: "req-1",
      text: "Which database should I use?",
    });
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
    expect(run.terminal).toEqual({ status: "completed", result: null });
    expect(run.sleep).toBeUndefined();
    // The card went out when the question was asked (s-ask-2): no text goes with the line.
    expect(s.texts).toEqual([]);
  } finally {
    await s.close();
  }
});

test("an owner who is away gets no second card for the question", async () => {
  const s = await setup({ presence: absent });
  try {
    const made = await s.enqueue({ ...QUESTION });
    const run = await s.attempt(made.id);

    // Nothing was spoken and nothing was sent: the card went out when the question was asked.
    expect(s.batches).toEqual([]);
    expect(s.texts).toEqual([]);
    expect(await s.row(made.id)).toMatchObject({ status: "pending", attemptCount: 1 });
    // The row stays live: the next attempt speaks it when the owner is back.
    expect(run.sleep).toBeDefined();
  } finally {
    await s.close();
  }
});

test("quiet hours say nothing about a question, and the morning does", async () => {
  const s = await setup({ at: NIGHT });
  try {
    const made = await s.enqueue({ ...QUESTION });
    // The night queue never holds a question: its card went out at once, quiet hours included.
    expect(await s.row(made.id)).toMatchObject({ status: "pending" });

    const night = await s.attempt(made.id);
    expect(night.sleep).toEqual({
      until: MORNING,
      checkpoint: { phase: "attempt", attempt: 0 },
    });
    expect(s.batches).toEqual([]);
    expect(s.texts).toEqual([]);

    // 8:00: the question is said once.
    s.setAt(MORNING);
    await s.attempt(made.id);
    expect(s.batches).toHaveLength(1);
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
  } finally {
    await s.close();
  }
});

test("a question the owner answered on the phone is never said", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue({ ...QUESTION });
    // The answer on the phone acknowledged the row (s-ask-3): nothing is left to say.
    await s.notifier.acknowledgeQuestion("req-1");
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });

    const run = await s.attempt(made.id);
    expect(s.batches).toEqual([]);
    expect(run.terminal).toEqual({ status: "completed", result: null });
  } finally {
    await s.close();
  }
});
