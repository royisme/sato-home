// Purpose: a write grant the host refused is written after the answer's own attention signal, so it signals once more; an applied grant writes nothing and signals nothing (evo-review-fixes). Caller: `bun test`.

import { expect, test } from "bun:test";
import { subscribeAttentionChanged } from "../channels/page/attention-events";
import { openDb } from "../db/open";
import { applyGrantAnswer } from "./grant-answer";
import { SqliteTaskController } from "./tasks";

const NOW = 1_700_000_000_000;

test("a refused grant emits attention_changed after its own write, an applied one does not", async () => {
  const db = await openDb(":memory:");
  const controller = new SqliteTaskController({
    database: db.database, root: "/tmp", now: () => NOW, launch: async () => {},
  });
  const started = await controller.start({ requestKey: "session-1:call-1", objective: "write", constraints: [], acceptance: [] });
  if ("refused" in started) throw new Error(started.refused);
  await db.database.run(
    `INSERT INTO ha_requests
      (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt, status, expires_at, created_at)
     VALUES ('g-1', ?, 'approval', 1, NULL, '[]', ?, 'ask', 'pending', ?, ?)`,
    started.taskId, "0".repeat(64), NOW + 60_000, NOW,
  );
  const request = { id: "g-1", task: started.taskId, path: "/tmp/out" };
  let emitted = 0;
  const stop = subscribeAttentionChanged(() => { emitted++; });
  try {
    expect(await applyGrantAnswer(db.database, request, "allow", { outcome: "allowed" }, "page")).toBe("approved");
    expect(emitted).toBe(0);
    expect(await applyGrantAnswer(db.database, request, "allow", { outcome: "refused" }, "page")).toBe("refused");
    expect(emitted).toBe(1);
    expect(await db.database.get("SELECT status FROM ha_requests WHERE id = 'g-1'")).toEqual({ status: "refused" });
  } finally {
    stop();
    await db.close();
  }
});
