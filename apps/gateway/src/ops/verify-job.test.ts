// The verify job on fakes (s-verify-4): one run per head, none while a task is active, the
// smoke run with the read-only and executor cases, one notification per failed case (held at night)
// and three runs a day. The spawn is scripted, the clock is the fixture's and the files are a temp home.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createNotifier } from "../reach/notify";
import { createVerifyJob, smokeCases } from "./verify-job";
import { QUIET, setup } from "../../test/m2-fixture";

/** 2026-11-05T19:00:00Z is 14:00 in Toronto: outside the quiet hours. */
const AT = Date.parse("2026-11-05T19:00:00Z");
/** 2026-11-05T05:00:00Z is 00:00 in Toronto: inside them. */
const NIGHT = Date.parse("2026-11-05T05:00:00Z");
const HEAD = "47e1a028e61202f76d899fd103e82a98ba9bc09b";
const SHORT = HEAD.slice(0, 7);

const temporaryHome = (): string => {
  mkdirSync(".local", { recursive: true });
  return mkdtempSync(join(process.cwd(), ".local", "verify-job-"));
};

/** This process's run file: the head the gateway runs and when it started. */
const writeBuild = (home: string, head: string, startedAt: number): void =>
  writeFileSync(join(home, `run-${process.pid}.json`), JSON.stringify({ startedAt, head, status: "running" }));

/** One case's result file, as the verifier writes it. */
const writeResult = (home: string, name: string, status: string, reason: string, at: number): void =>
  writeFileSync(
    join(home, "verify", `${name}.json`),
    JSON.stringify({ status, reason, at, head: HEAD }),
  );

test("the job starts one run per head and writes the head when the run starts", async () => {
  const tasks = await setup();
  const home = temporaryHome();
  try {
    writeBuild(home, HEAD, AT - 11 * 60_000);
    let runs = 0;
    const job = createVerifyJob({
      database: tasks.db.database,
      notifier: createNotifier({ database: tasks.db.database, now: () => AT, quiet: QUIET }),
      controller: tasks.controller,
      home,
      cases: () => ["log"],
      spawn: () => { runs++; return { exited: Promise.resolve(0) }; },
    });
    await job.run(AT);
    await job.pending;
    await job.run(AT);
    await job.pending;
    expect(runs).toBe(1);
    expect(readFileSync(join(home, "verify", "last-head"), "utf8").trim()).toBe(HEAD);
  } finally {
    await tasks.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("no run starts while a task is active or before the gateway has been up ten minutes", async () => {
  const tasks = await setup();
  const home = temporaryHome();
  try {
    writeBuild(home, HEAD, AT - 11 * 60_000);
    let runs = 0;
    const job = createVerifyJob({
      database: tasks.db.database,
      notifier: createNotifier({ database: tasks.db.database, now: () => AT, quiet: QUIET }),
      controller: tasks.controller,
      home,
      cases: () => ["log"],
      spawn: () => { runs++; return { exited: Promise.resolve(0) }; },
    });
    await tasks.started();
    await job.run(AT);
    expect(runs).toBe(0);
    // The task is over and the gateway is up: the run starts.
    await tasks.db.database.run("UPDATE ha_tasks SET state = 'completed'");
    await job.run(AT);
    expect(runs).toBe(1);
    // A build that is nine minutes old is not verified yet.
    writeBuild(home, "b".repeat(40), AT - 9 * 60_000);
    await job.run(AT);
    expect(runs).toBe(1);
  } finally {
    await tasks.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a failed case enqueues one reminder and announces it", async () => {
  const tasks = await setup();
  const home = temporaryHome();
  try {
    writeBuild(home, HEAD, AT - 11 * 60_000);
    const job = createVerifyJob({
      database: tasks.db.database,
      notifier: createNotifier({ database: tasks.db.database, now: () => AT, quiet: QUIET }),
      controller: tasks.controller,
      home,
      cases: () => ["log"],
      spawn: () => {
        writeResult(home, "log", "fail", "line 3 does not parse", AT);
        return { exited: Promise.resolve(1) };
      },
    });
    await job.run(AT);
    await job.pending;
    const row = await tasks.db.database.get<{ kind: string; priority: number; status: string; payload: string }>(
      "SELECT kind, priority, status, payload FROM ha_notifications",
    );
    expect(row?.kind).toBe("reminder");
    expect(row?.priority).toBe(1);
    expect(row?.status).toBe("pending");
    expect(JSON.parse(row?.payload ?? "{}")).toMatchObject({
      taskId: `verify:${HEAD}`,
      kind: "reminder",
      text: `Verify log failed on ${SHORT}: line 3 does not parse`,
    });
    expect(tasks.announced.map((notification) => notification.text)).toEqual([
      `Verify log failed on ${SHORT}: line 3 does not parse`,
    ]);
  } finally {
    await tasks.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("an all-ok run tells the owner nothing", async () => {
  const tasks = await setup();
  const home = temporaryHome();
  try {
    writeBuild(home, HEAD, AT - 11 * 60_000);
    const job = createVerifyJob({
      database: tasks.db.database,
      notifier: createNotifier({ database: tasks.db.database, now: () => AT, quiet: QUIET }),
      controller: tasks.controller,
      home,
      cases: () => ["log"],
      spawn: () => {
        writeResult(home, "log", "ok", "12 lines parse clean", AT);
        return { exited: Promise.resolve(0) };
      },
    });
    await job.run(AT);
    await job.pending;
    expect(await tasks.db.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM ha_notifications")).toEqual({ n: 0 });
    expect(tasks.announced).toEqual([]);
  } finally {
    await tasks.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a failure at night waits in the quiet queue", async () => {
  const tasks = await setup();
  const home = temporaryHome();
  try {
    writeBuild(home, HEAD, NIGHT - 11 * 60_000);
    const job = createVerifyJob({
      database: tasks.db.database,
      notifier: createNotifier({ database: tasks.db.database, now: () => NIGHT, quiet: QUIET }),
      controller: tasks.controller,
      home,
      cases: () => ["log"],
      spawn: () => {
        writeResult(home, "log", "fail", "tick.json is 200 s old", NIGHT);
        return { exited: Promise.resolve(1) };
      },
    });
    await job.run(NIGHT);
    await job.pending;
    const row = await tasks.db.database.get<{ status: string }>("SELECT status FROM ha_notifications");
    expect(row?.status).toBe("queued_quiet");
  } finally {
    await tasks.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the day holds three runs: the fourth is skipped", async () => {
  const tasks = await setup();
  const home = temporaryHome();
  try {
    let runs = 0;
    const job = createVerifyJob({
      database: tasks.db.database,
      notifier: createNotifier({ database: tasks.db.database, now: () => AT, quiet: QUIET }),
      controller: tasks.controller,
      home,
      cases: () => ["log"],
      spawn: () => { runs++; return { exited: Promise.resolve(0) }; },
    });
    for (const head of ["a", "b", "c", "d"]) {
      writeBuild(home, head.repeat(40), AT - 11 * 60_000);
      await job.run(AT);
      await job.pending;
    }
    expect(runs).toBe(3);
  } finally {
    await tasks.close();
    rmSync(home, { recursive: true, force: true });
  }
});

// Purpose: the smoke group holds the read-only cases and the executor's cases.
test("the smoke group holds the read-only cases and the executor's cases", () => {
  expect(smokeCases()).toEqual([
    "log", "self", "tick", "quota",
    "canary", "ask", "skill-native",
  ]);
});
