// Purpose: prove held-command guard rules (k-heldcmd-1) hold ambiguous cancel/steer calls, advance only on later owner turns, and confirm with live revision.
import { expect, test } from "bun:test";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { createToolRuntime } from "../controller/tool-runtime";
import { createThreads } from "../coordinator/threads";
import { createJournal, type Conv } from "../coordinator/journal";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { setup, type Setup } from "../../test/m2-fixture";
import { createHeldCommands } from "./held-commands";
import { createTaskTools } from "./tools";

async function insertTask(
  database: SqliteDatabase,
  id: string,
  options: { createdAt: number; title?: string | null; objective?: string; state?: string; revision?: number },
) {
  await database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, title, constraints, acceptance, state, revision, created_at)
     VALUES (?, 'demo', ?, ?, ?, '[]', '[]', ?, ?, ?)`,
    id,
    `rk-${id}`,
    options.objective ?? `Objective for ${id}`,
    options.title === undefined ? null : options.title,
    options.state ?? "running",
    options.revision ?? 1,
    options.createdAt,
  );
}

function runtimeWithHeld(tasks: Setup) {
  const held = createHeldCommands({ database: tasks.db.database, now: () => 5000 });
  const threads = createThreads(tasks.db.database);
  const registry = createRegistry();
  registry.install(defineExtension({
    name: "task-tools",
    tools: createTaskTools(tasks.controller, "session-1", { held, threads }),
  }));
  const runtime = createToolRuntime({
    openQuestions: async () => new Map(),
    registry,
    threads,
    rootDeferred: async () => [],
    createTask: () => Promise.reject(new Error("no durable launch")),
  });
  return { held, runtime };
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((part) => part.text ?? "").join("");

test("two active tasks and owner trigger without replyTask holds cancel, preserves ha_tasks and appends refused command row", async () => {
  // Purpose: verify hold() holds cancel on >= 2 active tasks without replyTask, orders candidates by created_at then id with titles, keeps ha_tasks intact, and records one command row with no task.
  const tasks = await setup();
  try {
    await insertTask(tasks.db.database, "t-b", { createdAt: 200, objective: "Second objective\nmore" });
    await insertTask(tasks.db.database, "t-a", { createdAt: 100, title: "First task" });
    await insertTask(tasks.db.database, "t-done", { createdAt: 50, title: "Finished", state: "completed" });
    tasks.handles.set("t-a", tasks.handle);
    tasks.handles.set("t-b", tasks.handle);

    const journal = createJournal(tasks.db.database, () => 1000);
    const triggerSeq = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "stop it" } });
    const { runtime } = runtimeWithHeld(tasks);
    const call = { type: "toolCall" as const, id: "c1", name: "cancel_task", arguments: { task_id: "t-a", reason: "wrong path" } };
    const result = await (await runtime.forTurn("telegram", triggerSeq)).run(call, 1);

    const expectedFact =
      'refused: 2 tasks are active and the owner\'s message names none of them for certain, so the cancel was not sent. ' +
      'It is held with these numbers: 1 = task t-a "First task"; 2 = task t-b "Second objective". ' +
      'It runs only when the owner says a number in a later message (choose_task) and confirms it in a message after that (confirm_task).';
    expect(textOf(result)).toBe(expectedFact);
    expect(result.receipt).toBe("refused");
    expect(tasks.calls).toEqual([]);
    expect(await tasks.taskRow("t-a")).toEqual({ state: "running", revision: 1 });
    expect(await tasks.taskRow("t-b")).toEqual({ state: "running", revision: 1 });
    expect(await tasks.db.database.get("SELECT conv, verb, offered_seq, chosen, chosen_seq FROM ha_held_commands")).toEqual({
      conv: "telegram", verb: "cancel", offered_seq: triggerSeq, chosen: null, chosen_seq: null,
    });
    expect(await tasks.db.database.all("SELECT conv, task, payload FROM ha_events WHERE kind = 'command'")).toEqual([
      { conv: "telegram", task: null, payload: JSON.stringify({ id: `${triggerSeq}:1`, verb: "cancel", receipt: "refused", fact: expectedFact }) },
    ]);
  } finally {
    await tasks.db.close();
  }
});

test("one active task or wake trigger runs cancel_task immediately even without replyTask", async () => {
  // Purpose: verify cancel runs normally when fewer than 2 tasks are active or when the trigger row is a wake rather than owner_said.
  const tasks = await setup();
  try {
    await insertTask(tasks.db.database, "t-1", { createdAt: 100, title: "Only task" });
    await insertTask(tasks.db.database, "t-old", { createdAt: 50, title: "Old", state: "cancelled" });
    tasks.handles.set("t-1", tasks.handle);
    const journal = createJournal(tasks.db.database, () => 1000);
    const ownerSeq = await journal.add({ kind: "owner_said", conv: "page", payload: { text: "stop" } });
    const { runtime } = runtimeWithHeld(tasks);

    const oneRes = await (await runtime.forTurn("page", ownerSeq)).run(
      { type: "toolCall", id: "c1", name: "cancel_task", arguments: { task_id: "t-1", reason: "stop" } },
      1,
    );
    expect(textOf(oneRes)).toBe("accepted: task t-1 was asked to stop; its end is reported when the executor confirms.");
    expect(tasks.calls).toEqual(["cancel"]);

    await insertTask(tasks.db.database, "t-2", { createdAt: 200, title: "Wake two" });
    await insertTask(tasks.db.database, "t-3", { createdAt: 300, title: "Wake three" });
    tasks.handles.set("t-2", tasks.handle);
    const wakeSeq = await journal.add({ kind: "wake", conv: "telegram", payload: { rows: [], text: "wake" } });
    const wakeRes = await (await runtime.forTurn("telegram", wakeSeq)).run(
      { type: "toolCall", id: "c2", name: "cancel_task", arguments: { task_id: "t-2", reason: "stop" } },
      1,
    );
    expect(textOf(wakeRes)).toBe("accepted: task t-2 was asked to stop; its end is reported when the executor confirms.");
    expect(tasks.calls).toEqual(["cancel", "cancel"]);
  } finally {
    await tasks.db.close();
  }
});

test("replyTask equal to call task runs cancel immediately; mismatched replyTask holds it", async () => {
  // Purpose: verify deterministic replyTask bypasses hold only when it matches the called task_id.
  const tasks = await setup();
  try {
    await insertTask(tasks.db.database, "t-1", { createdAt: 100, title: "One" });
    await insertTask(tasks.db.database, "t-2", { createdAt: 200, title: "Two" });
    tasks.handles.set("t-1", tasks.handle);
    tasks.handles.set("t-2", tasks.handle);
    const journal = createJournal(tasks.db.database, () => 1000);
    const { runtime } = runtimeWithHeld(tasks);

    const otherSeq = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "stop 1", replyTask: "t-2" } });
    const heldRes = await (await runtime.forTurn("telegram", otherSeq)).run(
      { type: "toolCall", id: "c1", name: "cancel_task", arguments: { task_id: "t-1", reason: "stop" } },
      1,
    );
    expect(textOf(heldRes)).toStartWith("refused: 2 tasks are active");
    expect(tasks.calls).toEqual([]);

    const matchSeq = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "stop this", replyTask: "t-1" } });
    const okRes = await (await runtime.forTurn("telegram", matchSeq)).run(
      { type: "toolCall", id: "c2", name: "cancel_task", arguments: { task_id: "t-1", reason: "stop" } },
      1,
    );
    expect(textOf(okRes)).toBe("accepted: task t-1 was asked to stop; its end is reported when the executor confirms.");
    expect(tasks.calls).toEqual(["cancel"]);
  } finally {
    await tasks.db.close();
  }
});

test("choose_task and confirm_task enforce turn boundaries, replace/isolate per conv, and cancel chosen task", async () => {
  // Purpose: prove choose/confirm refuse same-turn and invalid candidates, replace only the same conversation's row, clear choice on false, and run chosen task on true while deleting the held row.
  const tasks = await setup();
  try {
    await insertTask(tasks.db.database, "t-1", { createdAt: 100, title: "First" });
    await insertTask(tasks.db.database, "t-2", { createdAt: 200, title: "Second" });
    tasks.handles.set("t-2", tasks.handle);
    const journal = createJournal(tasks.db.database, () => 1000);
    const { held, runtime } = runtimeWithHeld(tasks);

    const pageHoldSeq = await journal.add({ kind: "owner_said", conv: "page", payload: { text: "stop on page" } });
    await (await runtime.forTurn("page", pageHoldSeq)).run(
      { type: "toolCall", id: "p1", name: "cancel_task", arguments: { task_id: "t-1", reason: "page reason" } },
      1,
    );

    const tgHold1 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "first hold" } });
    await (await runtime.forTurn("telegram", tgHold1)).run(
      { type: "toolCall", id: "c1", name: "cancel_task", arguments: { task_id: "t-1", reason: "old reason" } },
      1,
    );
    const tgChooseOld = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "1" } });
    await (await runtime.forTurn("telegram", tgChooseOld)).run(
      { type: "toolCall", id: "c2", name: "choose_task", arguments: { number: 1 } },
      1,
    );

    // A second held command replaces the first on telegram (chosen reset to null) and leaves page intact.
    const tgHold2 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "stop now" } });
    await (await runtime.forTurn("telegram", tgHold2)).run(
      { type: "toolCall", id: "c3", name: "cancel_task", arguments: { task_id: "t-1", reason: "new reason" } },
      1,
    );
    expect(await tasks.db.database.get("SELECT verb, offered_seq, chosen, chosen_seq FROM ha_held_commands WHERE conv = 'telegram'")).toEqual({
      verb: "cancel", offered_seq: tgHold2, chosen: null, chosen_seq: null,
    });
    expect(await tasks.db.database.get("SELECT verb, offered_seq FROM ha_held_commands WHERE conv = 'page'")).toEqual({
      verb: "cancel", offered_seq: pageHoldSeq,
    });

    // Same-turn choose is refused.
    const sameChoose = await (await runtime.forTurn("telegram", tgHold2)).run(
      { type: "toolCall", id: "c4", name: "choose_task", arguments: { number: 2 } },
      2,
    );
    expect(textOf(sameChoose)).toBe("refused: a number counts only from an owner message after the one that held the command; nothing changed.");

    // Missing candidate is refused; valid choose in a later owner message succeeds.
    const tgChoose2 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "2" } });
    const turnChoose = await runtime.forTurn("telegram", tgChoose2);
    expect(textOf(await turnChoose.run({ type: "toolCall", id: "c5", name: "choose_task", arguments: { number: 3 } }, 1)))
      .toBe('refused: there is no candidate 3; the candidates are 1 = task t-1 "First"; 2 = task t-2 "Second".');
    expect(textOf(await turnChoose.run({ type: "toolCall", id: "c6", name: "choose_task", arguments: { number: 2 } }, 2)))
      .toBe('held: candidate 2 is task t-2 "Second". The cancel (reason: "new reason") runs on it only when the owner confirms in a later message (confirm_task). Nothing has run.');

    // Same-turn confirm is refused.
    expect(textOf(await turnChoose.run({ type: "toolCall", id: "c7", name: "confirm_task", arguments: { confirm: true } }, 3)))
      .toBe("refused: a confirmation counts only from an owner message after the one with the number; nothing ran.");
    expect(tasks.calls).toEqual([]);

    // False drops the choice and keeps the row.
    const tgDeny = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "wrong" } });
    expect(textOf(await (await runtime.forTurn("telegram", tgDeny)).run(
      { type: "toolCall", id: "c8", name: "confirm_task", arguments: { confirm: false } },
      1,
    ))).toBe('dropped: nothing ran; the cancel is still held: 1 = task t-1 "First"; 2 = task t-2 "Second".');
    expect(await tasks.db.database.get("SELECT chosen, chosen_seq FROM ha_held_commands WHERE conv = 'telegram'")).toEqual({
      chosen: null, chosen_seq: null,
    });
    expect(textOf(await (await runtime.forTurn("telegram", tgDeny)).run(
      { type: "toolCall", id: "c9", name: "confirm_task", arguments: { confirm: true } },
      2,
    ))).toBe("refused: no choice waits for confirmation in this conversation.");

    // Re-choose candidate 2 (different from t-1 in initial hold!) and confirm true in a later owner trigger.
    const tgRechoose = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "2" } });
    await (await runtime.forTurn("telegram", tgRechoose)).run(
      { type: "toolCall", id: "c10", name: "choose_task", arguments: { number: 2 } },
      1,
    );
    const tgConfirm = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "confirm" } });
    const finalRes = await (await runtime.forTurn("telegram", tgConfirm)).run(
      { type: "toolCall", id: "c11", name: "confirm_task", arguments: { confirm: true } },
      1,
    );
    expect(textOf(finalRes)).toBe("accepted: task t-2 was asked to stop; its end is reported when the executor confirms.");
    expect(finalRes.receipt).toBe("accepted");
    expect(tasks.calls).toEqual(["cancel"]);
    expect(await tasks.taskRow("t-1")).toEqual({ state: "running", revision: 1 });
    expect(await tasks.taskRow("t-2")).toEqual({ state: "cancel_requested", revision: 2 });
    expect(await tasks.db.database.get("SELECT * FROM ha_held_commands WHERE conv = 'telegram'")).toBeUndefined();
    expect(await tasks.db.database.get("SELECT conv FROM ha_held_commands WHERE conv = 'page'")).toEqual({ conv: "page" });

    // Confirming again on empty conversation returns refused, using default now() factory too (T13).
    const bare = createHeldCommands({ database: tasks.db.database });
    expect(await bare.choose({ conv: "self", id: "1:1" }, 1)).toBe("refused: no command is held in this conversation.");
    expect(await bare.confirm({ conv: "self", id: "1:1" }, true)).toEqual({ fact: "refused: no choice waits for confirmation in this conversation." });
    expect(held).toBeDefined();
  } finally {
    await tasks.db.close();
  }
});

test("a held steer command confirmed later sends the held instruction and mode with the task's current revision", async () => {
  // Purpose: prove held steer cuts long instruction at 200 chars on choose, then sends full held instruction/mode using the chosen task's revision read at confirm time.
  const tasks = await setup();
  try {
    await insertTask(tasks.db.database, "t-1", { createdAt: 100, title: "Alpha", revision: 1 });
    await insertTask(tasks.db.database, "t-2", { createdAt: 200, title: "Beta", revision: 3 });
    tasks.handles.set("t-2", tasks.handle);
    const journal = createJournal(tasks.db.database, () => 1000);
    const { runtime } = runtimeWithHeld(tasks);

    const longInstruction = "a".repeat(250);
    const s1 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "steer it" } });
    const holdRes = await (await runtime.forTurn("telegram", s1)).run(
      { type: "toolCall", id: "s1", name: "steer_task", arguments: { task_id: "t-1", instruction: longInstruction, mode: "interrupt", expected_revision: 1 } },
      1,
    );
    expect(textOf(holdRes)).toStartWith("refused: 2 tasks are active");

    const s2 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "2" } });
    const chooseRes = await (await runtime.forTurn("telegram", s2)).run(
      { type: "toolCall", id: "s2", name: "choose_task", arguments: { number: 2 } },
      1,
    );
    expect(textOf(chooseRes)).toBe(
      `held: candidate 2 is task t-2 "Beta". The steer (interrupt): "${"a".repeat(200)}" runs on it only when the owner confirms in a later message (confirm_task). Nothing has run.`,
    );

    // Advance t-2's revision before confirm runs: confirm reads the live revision (5).
    await tasks.db.database.run("UPDATE ha_tasks SET revision = 5 WHERE id = 't-2'");
    const s3 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "yes" } });
    const confirmRes = await (await runtime.forTurn("telegram", s3)).run(
      { type: "toolCall", id: "s3", name: "confirm_task", arguments: { confirm: true } },
      1,
    );
    expect(textOf(confirmRes)).toBe("accepted: task t-2 has the instruction; the executor reads it at its next step.");
    expect(confirmRes.receipt).toBe("accepted");
    expect(tasks.calls).toEqual([`steer interrupt ${longInstruction}`]);
    expect(await tasks.db.database.get("SELECT payload FROM ha_task_events WHERE task = 't-2' AND kind = 'steer'"))
      .toEqual({ payload: JSON.stringify({ type: "steer", text: longInstruction, mode: "interrupt", result: "received" }) });
    expect(await tasks.db.database.get("SELECT * FROM ha_held_commands WHERE conv = 'telegram'")).toBeUndefined();
    const conv: Conv = "telegram";
    const lastCmd = await tasks.db.database.get<{ task: string; payload: string }>(
      "SELECT task, payload FROM ha_events WHERE kind = 'command' AND conv = ? ORDER BY seq DESC LIMIT 1",
      conv,
    );
    expect(lastCmd?.task).toBe("t-2");
    expect(JSON.parse(lastCmd!.payload)).toMatchObject({ id: `${s3}:1`, verb: "steer", receipt: "accepted" });
  } finally {
    await tasks.db.close();
  }
});

test("a brain turn woken by a think row holds an ambiguous cancel and accepts the owner's number from a later think row", async () => {
  // Purpose (k-mind-1 item 11): a wake row whose rows are think notifications answers the newest owner message they name, so the order rules compare the owner's seqs.
  const tasks = await setup();
  try {
    await insertTask(tasks.db.database, "t-1", { createdAt: 100, title: "First" });
    await insertTask(tasks.db.database, "t-2", { createdAt: 200, title: "Second" });
    tasks.handles.set("t-2", tasks.handle);
    const journal = createJournal(tasks.db.database, () => 1000);
    const { runtime } = runtimeWithHeld(tasks);
    /** The owner's words on device, their think row, and the wake row that starts the brain on it. */
    const ownerThenWake = async (text: string) => {
      const ownerSeq = await journal.add({ kind: "owner_said", conv: "device", payload: { text } });
      await tasks.db.database.run(
        "INSERT INTO ha_notifications (id, task, revision, kind, priority, payload, created_at) VALUES (?, ?, 0, 'think', 2, '{}', 1000)",
        `think-${ownerSeq}`,
        `think:${ownerSeq}`,
      );
      const wakeSeq = await journal.add({ kind: "wake", conv: "device", payload: { rows: [`think-${ownerSeq}`], text } });
      return { ownerSeq, wakeSeq };
    };

    const stop = await ownerThenWake("stop it");
    const heldRes = await (await runtime.forTurn("device", stop.wakeSeq)).run(
      { type: "toolCall", id: "c1", name: "cancel_task", arguments: { task_id: "t-1", reason: "stop" } },
      1,
    );
    expect(textOf(heldRes)).toStartWith("refused: 2 tasks are active");
    expect(await tasks.db.database.get("SELECT offered_seq FROM ha_held_commands WHERE conv = 'device'")).toEqual({ offered_seq: stop.ownerSeq });

    const number = await ownerThenWake("2");
    expect(textOf(await (await runtime.forTurn("device", number.wakeSeq)).run(
      { type: "toolCall", id: "c2", name: "choose_task", arguments: { number: 2 } },
      1,
    ))).toBe('held: candidate 2 is task t-2 "Second". The cancel (reason: "stop") runs on it only when the owner confirms in a later message (confirm_task). Nothing has run.');

    const yes = await ownerThenWake("yes");
    expect(textOf(await (await runtime.forTurn("device", yes.wakeSeq)).run(
      { type: "toolCall", id: "c3", name: "confirm_task", arguments: { confirm: true } },
      1,
    ))).toBe("accepted: task t-2 was asked to stop; its end is reported when the executor confirms.");
    expect(tasks.calls).toEqual(["cancel"]);
  } finally {
    await tasks.db.close();
  }
});
