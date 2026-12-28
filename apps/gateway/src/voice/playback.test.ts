// Proves playback drops late frames after stop and computes the heard text from the timeline and the owner's ack.
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { openDb } from "../db/open";
import { Playback, type PlaybackAck } from "./playback";

type Sent = Uint8Array | string;

const setup = async (path = ":memory:") => {
  const db = await openDb(path);
  const sent: Sent[] = [];
  const playback = new Playback({ send: (message) => sent.push(message), database: db.database });
  return { db, playback, sent };
};

const frames = (sent: Sent[]) =>
  sent.filter((message): message is Uint8Array => typeof message !== "string").map((frame) => {
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    return { generation: view.getUint32(0), utteranceId: view.getUint32(4), seq: view.getUint32(8), bytes: frame.byteLength - 12 };
  });

type Row = { id: number; generation: number; reply_text: string; heard_chars: number };

const row = (database: SqliteDatabase, id: number) =>
  database.get<Row>("SELECT id, generation, reply_text, heard_chars FROM ha_utterances WHERE id = ?", id);

const ack = (utteranceId: number, playedMs: number, generation = 0): PlaybackAck => ({
  generation,
  utteranceId,
  playedMs,
});

test("stop bumps the generation and late frames of the old reply never go out", async () => {
  const { db, playback, sent } = await setup();
  const id = await playback.begin();

  await playback.sentence("Hello there.");
  playback.audio(new Uint8Array(640));
  expect(frames(sent)).toEqual([{ generation: 0, utteranceId: id, seq: 0, bytes: 640 }]);

  await playback.stop();
  expect(playback.currentGeneration).toBe(1);
  expect(sent.at(-1)).toBe(JSON.stringify({ type: "stop_playback", generation: 1 }));

  playback.audio(new Uint8Array(640));
  expect(frames(sent)).toHaveLength(1);

  const next = await playback.begin();
  await playback.sentence("Second reply.");
  playback.audio(new Uint8Array(320));
  expect(frames(sent).at(-1)).toEqual({ generation: 1, utteranceId: next, seq: 0, bytes: 320 });

  await db.close();
});

test("an announcement names its notifications before its audio", async () => {
  const { db, playback, sent } = await setup();
  const id = await playback.begin();

  playback.announcement(["n-1", "n-2"]);
  await playback.sentence("The mock task finished.");
  playback.audio(new Uint8Array(320));

  expect(sent[0]).toBe(JSON.stringify({ type: "announcement", utteranceId: id, ids: ["n-1", "n-2"] }));
  expect(frames(sent)).toHaveLength(1);

  await db.close();
});

test("a heard offset comes from the timeline: finished sentences, mid-sentence share, ack past the end", async () => {
  const { db, playback, sent } = await setup();
  const id = await playback.begin();

  // 640 bytes at 32 bytes/ms is 20 ms, 480 bytes 15 ms, 320 bytes 10 ms.
  await playback.sentence("Hello there.");
  playback.audio(new Uint8Array(640));
  await playback.sentence("Second one.");
  playback.audio(new Uint8Array(480));
  await playback.sentence("Third one.");
  playback.audio(new Uint8Array(320));
  expect(frames(sent).map((frame) => frame.seq)).toEqual([0, 1, 2]);

  await playback.ack(ack(id, 10));
  expect((await row(db.database, id))?.heard_chars).toBe(6);

  // The first sentence's 20 ms are through, plus the separator at 12 that leads to the second.
  await playback.ack(ack(id, 20));
  expect((await row(db.database, id))?.heard_chars).toBe(13);

  // Five of the second sentence's 15 ms: a third of its 11 characters past the separator at 13.
  await playback.ack(ack(id, 25));
  expect((await row(db.database, id))?.heard_chars).toBe(17);

  // All audio sent so far was played, but the third sentence is still arriving: only whole sentences count.
  await playback.ack(ack(id, 35));
  expect((await row(db.database, id))?.heard_chars).toBe(24);
  await playback.ack(ack(id, 999));
  expect((await row(db.database, id))?.heard_chars).toBe(24);

  await db.close();
});

test("an ack at the end of a sentence credits nothing of the next sentence that has no audio", async () => {
  const { db, playback } = await setup();
  const id = await playback.begin();

  // 320 bytes is 10 ms of "Hi."; the second sentence was opened but its TTS call has not answered yet.
  await playback.sentence("Hi.");
  playback.audio(new Uint8Array(320));
  await playback.sentence("Second one.");
  await playback.ack(ack(id, 10));

  expect((await row(db.database, id))?.heard_chars).toBe(3);

  await db.close();
});

test("a one-sentence reply is all heard after finish(), and lost to a barge-in without it", async () => {
  const withoutFinish = await setup();
  const lost = await withoutFinish.playback.begin();
  await withoutFinish.playback.sentence("Hello there.");
  withoutFinish.playback.audio(new Uint8Array(640));
  await withoutFinish.playback.ack(ack(lost, 20));
  expect((await row(withoutFinish.db.database, lost))?.heard_chars).toBe(0);
  expect(await withoutFinish.playback.stop()).toBe("");
  await withoutFinish.db.close();

  const { db, playback } = await setup();
  const id = await playback.begin();
  await playback.sentence("Hello there.");
  playback.audio(new Uint8Array(640));
  playback.finish();
  await playback.ack(ack(id, 20));
  expect((await row(db.database, id))?.heard_chars).toBe(12);
  expect(await playback.stop()).toBe("Hello there.");
  await db.close();
});

test("after finish() an ack past the end of a two-sentence reply gives the full text", async () => {
  const { db, playback } = await setup();
  const id = await playback.begin();
  await playback.sentence("Hello there.");
  playback.audio(new Uint8Array(640));
  await playback.sentence("Second one.");
  playback.audio(new Uint8Array(480));
  playback.finish();
  await playback.ack(ack(id, 999));

  expect((await row(db.database, id))?.heard_chars).toBe(24);
  expect(await playback.stop()).toBe("Hello there. Second one.");

  await db.close();
});

test("the row is opened empty and its reply text grows one sentence at a time", async () => {
  const { db, playback, sent } = await setup();
  const id = await playback.begin();
  expect(await row(db.database, id)).toEqual({ id, generation: 0, reply_text: "", heard_chars: 0 });

  await playback.sentence("Hello there.");
  expect(await row(db.database, id)).toEqual({ id, generation: 0, reply_text: "Hello there.", heard_chars: 0 });

  playback.audio(new Uint8Array(320));

  await playback.sentence("Second one.");
  expect(await row(db.database, id)).toEqual({ id, generation: 0, reply_text: "Hello there. Second one.", heard_chars: 0 });

  // Five of the first sentence's 10 ms, now that it is whole.
  await playback.ack(ack(id, 5));
  expect((await row(db.database, id))?.heard_chars).toBe(6);
  expect(sent).toHaveLength(1);

  await db.close();
});

test("a second Playback on the same table takes ids that are free", async () => {
  const path = `${process.env.TMPDIR ?? "/tmp"}/playback-${process.pid}-${Date.now()}.sqlite`;
  const { db, playback } = await setup(path);
  const first = await playback.begin();
  await playback.sentence("Hello there.");
  await db.close();

  const reopened = await openDb(path);
  const sent: Sent[] = [];
  const second = new Playback({ send: (message) => sent.push(message), database: reopened.database });
  const next = await second.begin();
  await second.sentence("After a restart.");
  expect(next).toBe(first + 1);
  expect(await row(reopened.database, next)).toEqual({
    id: next,
    generation: 0,
    reply_text: "After a restart.",
    heard_chars: 0,
  });

  await reopened.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
});

test("stop returns the heard text and keeps it for the next submit", async () => {
  const { db, playback } = await setup();
  const id = await playback.begin();
  await playback.sentence("Hello there.");
  playback.audio(new Uint8Array(640));
  await playback.sentence("Second one.");
  playback.audio(new Uint8Array(480));
  await playback.sentence("Third one.");
  playback.audio(new Uint8Array(320));
  await playback.ack(ack(id, 25));

  expect(await playback.stop()).toBe("Hello there. Seco");
  expect(playback.heard).toBe("Hello there. Seco");

  await playback.begin();
  expect(playback.heard).toBeUndefined();

  await db.close();
});
