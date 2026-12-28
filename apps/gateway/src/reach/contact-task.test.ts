// The contact task under the durable runtime (`ha.contact`): the task settles under a real Harness,
// and a restart speaks the row once, not twice.
// Caller: `bun test`. The fixtures are in `contact-fixture.ts`.

import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { createRegistry, defineExtension, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openDb } from "../db/open";
import type { Notification } from "../types";
import { createContactTask } from "./contact";
import { AFTERNOON, MINUTE, QUIET, absent, present, setup } from "./contact-fixture";
import { createNotifier } from "./notify";

test("the contact task runs under a real Harness and settles completed", async () => {
  const db = await openDb(":memory:");
  const at = AFTERNOON;
  const notifier = createNotifier({ database: db.database, now: () => at, quiet: QUIET });
  const made = await notifier.enqueue({
    id: "n-1",
    taskId: "t-1",
    revision: 1,
    kind: "completed",
    priority: 2,
    text: "done",
  });
  const spoken: Notification[][] = [];
  const contactTask = createContactTask({
    notifier,
    presence: { reading: () => present() },
    scheduler: {
      requestAnnouncement: async (batch) => {
        spoken.push(batch);
        return "acknowledged";
      },
    },
    now: () => at,
    quiet: QUIET,
  });
  const registry = createRegistry();
  registry.install(defineExtension({ name: "ha-contact", tasks: [contactTask] }));
  // The same database as the `ha_*` rows: Pi Durable's tables live beside them.
  const harness = await Harness.open(
    await SqliteStorage.open(db.database),
    { models: createModels(), registry },
    BACKGROUND_CONTEXT,
  );
  const conversation = await harness.createConversation(
    { ownership: { kind: "ownerless" } },
    BACKGROUND_CONTEXT,
  );
  const id = await conversation.commit(
    (tx) =>
      tx.createTask(
        contactTask,
        { notificationId: made.id },
        { ownership: { kind: "conversation" }, background: true },
      ),
    BACKGROUND_CONTEXT,
  );
  // Scheduling is off until the host resumes it; the phase then speaks the row.
  harness.resume();

  const settled = await harness.waitForTask(id, BACKGROUND_CONTEXT);
  expect(settled.state).toMatchObject({ status: "terminal", outcome: { status: "completed" } });
  expect(spoken).toHaveLength(1);
  expect(await notifier.get(made.id)).toMatchObject({ status: "acknowledged" });
  await harness.close(BACKGROUND_CONTEXT);
});

test("a restart mid-wait speaks the row once, not twice", async () => {
  const s = await setup({ presence: absent });
  try {
    const made = await s.enqueue();
    // The owner is not there: the contact waits 15 minutes.
    const first = await s.attempt(made.id);
    expect(first.sleep?.checkpoint).toEqual({ phase: "attempt", attempt: 1 });

    // A restart: the same database, a new contact task and new dependencies, the stored checkpoint.
    const restarted = await setup({ presence: present, db: s.db });
    try {
      const row = await restarted.row(made.id);
      expect(row).toMatchObject({ status: "pending", attemptCount: 1 });

      restarted.setAt(AFTERNOON + 15 * MINUTE);
      const second = await restarted.attempt(made.id, first.sleep!.checkpoint.attempt);
      expect(restarted.batches).toHaveLength(1);
      expect(restarted.batches[0]![0]).toMatchObject({ id: made.id });
      expect(await restarted.row(made.id)).toMatchObject({ status: "acknowledged" });
    } finally {
      await restarted.close();
    }
  } finally {
    await s.close();
  }
});
