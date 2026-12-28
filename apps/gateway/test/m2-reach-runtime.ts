// Test drivers for the contact phase and fake time; the real reach path stays in m2-reach.test.ts.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ContactCheckpoint, ContactTask } from "../src/reach/contact";
import type { FakeClock } from "./harness";

type Run = {
  terminal?: { status: string; result: null };
  sleep?: { until: number; checkpoint: ContactCheckpoint };
};

const fakeRuntime = (run: Run) =>
  ({
    commit: async (change: (tx: unknown, current: unknown) => unknown) => {
      const state = (await change(undefined, undefined)) as {
        status: string;
        outcome: { status: string; result: null };
      };
      if (state.status === "terminal") run.terminal = state.outcome;
    },
    sleepUntil: async (until: number, checkpoint: ContactCheckpoint) => {
      run.sleep = { until, checkpoint };
    },
  }) as unknown as Parameters<ContactTask["definition"]["phases"]["attempt"]>[1];

export const attempt = async (contact: ContactTask, notificationId: string, attemptAt = 0): Promise<Run> => {
  const run: Run = {};
  const phases = contact.definition.phases;
  await phases.attempt(
    {
      input: { notificationId },
      state: { status: "running", checkpoint: { phase: "attempt", attempt: attemptAt } },
    } as unknown as Parameters<typeof phases.attempt>[0],
    fakeRuntime(run),
    BACKGROUND_CONTEXT,
  );
  return run;
};

export const eventually = async (reached: () => boolean | Promise<boolean>, label = "the condition") => {
  for (let round = 0; round < 400; round++) {
    if (await reached()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
};

// The scheduler arms timers from promises, so advance only after that promise work has run.
export const advanceUntil = async (
  clock: FakeClock,
  check: () => boolean | Promise<boolean>,
  label: string,
) => {
  for (let step = 0; step < 200; step++) {
    if (await check()) return;
    await clock.advance(100);
  }
  throw new Error(`the clock never reached ${label}`);
};

// The Telegram wire without a socket (s-flaky-1): grammY calls the injected `fetch`, which answers
// the Bot API exactly as the old loopback server did. A real `Bun.serve` on an ephemeral port made
// the sends racy under load — loopback connections were reset or answered by a stale pooled peer
// (ECONNRESET, half-read bodies), and grammY does not retry transport errors, so the text never
// arrived at all and the row was never marked sent.
export const fakeTelegram = () => {
  const texts: string[] = [];
  let nextMessageId = 0;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = new URL(String(input)).pathname.split("/").at(-1)!;
    const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
    if (method === "sendMessage") texts.push(String(body.text));
    nextMessageId += 1;
    return Response.json({ ok: true, result: { message_id: nextMessageId } });
  };
  // `preconnect` is Bun's fetch's own warm-up hook; the wire here opens no socket, so it is a no-op.
  return { texts, fetch: Object.assign(fetch, { preconnect: () => {} }) };
};
