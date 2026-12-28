// The chain count of the turn in flight (k-hop-1): `chainOf` reads the trigger row a tool call's id
// names and answers its hop — 0 for every trigger that starts no chain — so `post_note` and
// `start_task` count a chain with one primary-key read and no model. Caller: `bun test`.
import { afterEach, expect, test } from "bun:test";
import { openDb, type OpenedDb } from "../db/open";
import { chainOf } from "./chain";
import { append } from "./journal";

/** 2026-11-13 14:05 UTC. */
const AT = Date.parse("2026-11-13T14:05:00Z");
const opened: OpenedDb[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

test("chainOf gives 0 for an owner_said trigger, a wake with no hop, a call id with no integer before the colon, and a seq with no row", async () => {
  // Purpose: every trigger that begins a chain answers 0, whatever the row or the call id looks like.
  const db = await openDb(":memory:");
  opened.push(db);
  const owner = await append(db.database, { at: AT, kind: "owner_said", conv: "telegram", payload: { text: "the owner's words" } });
  const noHop = await append(db.database, { at: AT, kind: "wake", conv: "self", payload: { rows: ["n-1"], text: "[wake] no count" } });
  expect(await chainOf(db.database, `${owner}:1`)).toBe(0);
  expect(await chainOf(db.database, `${noHop}:1`)).toBe(0);
  expect(await chainOf(db.database, "old-durable-conversation-call")).toBe(0);
  expect(await chainOf(db.database, "call:1")).toBe(0);
  expect(await chainOf(db.database, "9999:1")).toBe(0);
});

test("chainOf gives 7 for a wake row whose payload has hop 7", async () => {
  // Purpose: the count of the chain is the hop of the wake row the call's id names.
  const db = await openDb(":memory:");
  opened.push(db);
  const wake = await append(db.database, { at: AT, kind: "wake", conv: "thread:法语", payload: { rows: ["n-1"], text: "[wake] the chain", hop: 7 } });
  expect(await chainOf(db.database, `${wake}:3`)).toBe(7);
});
