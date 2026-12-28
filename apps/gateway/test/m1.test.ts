// The m1 end-to-end scenarios, all offline: the real gateway, Playback, Turn, scheduler, ledger and
// main wiring, with the provider-facing edges faked. Callers: `bun test`.

import { expect, test } from "bun:test";
import { QUIET_TAIL_MS } from "../src/voice/scheduler";
import { startHarness } from "./harness";

test("a normal voice turn: frames in, one final, the reply's audio out, and the page's acks", async () => {
  const h = await startHarness();
  try {
    h.stt.say("what is the build doing");
    h.llm.reply("The build is running. I will tell you when it finishes.");
    h.tts.script("The build is running.", [{ bytes: 640 }]); // 20 ms
    h.tts.script("I will tell you when it finishes.", [{ bytes: 640 }]);

    await h.page.speak();
    await h.page.until(() => h.llm.submits.length === 1, "the submit");
    expect(h.llm.submits[0]).toEqual({ text: "what is the build doing" });

    await h.page.until(() => h.page.audio.length >= 2, "both chunks of the reply");
    const first = h.page.audio[0]!;
    const second = h.page.audio[1]!;
    expect(first.generation).toBe(0);
    expect(first.utteranceId).toBe(second.utteranceId);
    expect([first.seq, second.seq]).toEqual([0, 1]);

    // The page plays the audio out on the fake clock; its last ack covers the audio sent.
    await h.clock.advance(300);
    await h.page.until(() => h.page.playedFor(first.utteranceId) === 40, "the final ack");
    const acks = h.page.acks.filter((ack) => ack.utteranceId === first.utteranceId);
    expect(acks.at(-1)).toEqual({ generation: 0, utteranceId: first.utteranceId, playedMs: 40 });
    expect(acks.every((ack, index) => index === 0 || ack.playedMs >= acks[index - 1]!.playedMs)).toBe(true);

    // The ack that covers the audio sent ends the reply's playing state.
    await h.page.until(() => h.loop.state().voice === "IDLE", "idle after the reply played");
  } finally {
    await h.stop();
  }
});

test("barge-in: playback stops and the next submit carries the text the owner heard", async () => {
  const h = await startHarness();
  try {
    h.stt.say("run the build");
    h.llm.reply("Sure, the build is running. I will report back when it finishes.");
    h.tts.script("Sure, the build is running.", [{ bytes: 3200 }]); // 100 ms
    // The second sentence is still being synthesized when the owner cuts in.
    h.tts.script("I will report back when it finishes.", [{ bytes: 3200, delayMs: 600 }]);

    await h.page.speak();
    await h.page.until(() => h.page.audio.length === 1, "the first sentence's audio");
    const utteranceId = h.page.audio[0]!.utteranceId;

    // The first sentence plays through and is acked; the fake clock passes the 400 ms barge-in guard.
    await h.clock.advance(420);
    await h.page.until(() => h.page.playedFor(utteranceId) === 100, "the first sentence played");

    h.stt.say("actually check the tests too");
    await h.page.beginSpeech();
    await h.page.until(() => h.stt.sessions.length === 2, "the barge-in's own STT session");
    // A sound alone cuts nothing; the fake STT gives no interim, so the words come with the final (d-noise-1).
    expect(h.llm.aborts).toBe(0);
    await h.page.endSpeech();

    await h.page.until(() => h.llm.submits.length === 2, "the correction submit");
    expect(h.llm.aborts).toBe(1);
    expect(h.llm.submits[1]).toEqual({
      text: "actually check the tests too",
      heard: "Sure, the build is running.",
    });
  } finally {
    await h.stop();
  }
});

test("S9: after a stop the page drops frames of the older generation and never counts them", async () => {
  const h = await startHarness();
  try {
    h.stt.say("say something long");
    h.llm.reply("This reply plays for a while so the stop lands in the middle of its audio.");
    h.tts.script(
      "This reply plays for a while so the stop lands in the middle of its audio.",
      [{ bytes: 32_000 }], // 1000 ms
    );

    await h.page.speak();
    await h.page.until(() => h.page.audio.length === 1, "the reply's audio");
    const stale = h.page.audio[0]!;
    await h.clock.advance(200);
    await h.page.until(() => h.page.playedFor(stale.utteranceId) > 0, "some audio played");

    h.page.sendStop();
    await h.page.until(
      () => h.page.received.some((message) => message.type === "stop_playback"),
      "stop_playback",
    );
    const stop = h.page.received.find((message) => message.type === "stop_playback")!;
    expect(stop.generation).toBe(stale.generation + 1);
    expect(h.page.playGeneration).toBe(stale.generation + 1);

    // The same frame arrives again after the stop: an older generation, dropped and not counted.
    const playedBefore = h.page.playedFor(stale.utteranceId);
    h.page.deliver(stale.frame);
    expect(h.page.dropped).toBe(1);
    expect(h.page.playedFor(stale.utteranceId)).toBe(playedBefore);
    await h.clock.advance(300);
    expect(h.page.playedFor(stale.utteranceId)).toBe(playedBefore);
  } finally {
    await h.stop();
  }
});

test("the stop button stops the reply and the session stays: the next turn is answered on the same socket", async () => {
  const h = await startHarness();
  try {
    h.stt.say("say something long");
    h.llm.reply("This reply plays for a while so the stop lands in the middle of its audio.");
    h.tts.script(
      "This reply plays for a while so the stop lands in the middle of its audio.",
      [{ bytes: 32_000 }], // 1000 ms
    );

    await h.page.speak();
    await h.page.until(() => h.page.audio.length === 1, "the reply's audio");

    // The page's stop: the audio stops and the model's stream is aborted.
    h.page.sendStop();
    await h.page.until(
      () => h.page.received.some((message) => message.type === "stop_playback"),
      "stop_playback",
    );
    expect(h.llm.aborts).toBe(1);
    // The session is not over: the socket is the same one.
    expect(h.page.closeCode).toBe(null);

    // The owner speaks again: the same socket gets a new reply.
    h.stt.say("are you still there");
    h.llm.reply("Yes, I am still here.");
    h.tts.script("Yes, I am still here.", [{ bytes: 640 }]);
    await h.page.speak();
    await h.page.until(() => h.llm.submits.length === 2, "the second submit");
    await h.page.until(() => h.page.audio.length >= 2, "the second reply's audio");
    expect(h.page.closeCode).toBe(null);
  } finally {
    await h.stop();
  }
});

test("S8: a completion waits for IDLE plus the quiet tail, and a barge-in sends it back to pending", async () => {
  const h = await startHarness();
  try {
    // The owner starts speaking and keeps speaking.
    await h.page.beginSpeech();
    await h.page.until(() => h.loop.state().voice === "USER_SPEAKING", "the owner speaking");
    const event = h.loop.mockEvent();
    await h.page.until(
      () => h.stages.some((line) => line.stage === "mock_event"),
      "the mock task event",
    );

    // While the owner speaks, time passes and the announcement does not start.
    await h.clock.advance(2000);
    expect(h.loop.state().voice).toBe("USER_SPEAKING");
    expect(h.llm.announcements).toHaveLength(0);
    expect(h.tts.texts).not.toContain("The mock task finished.");

    // The pause: the owner's final, an empty reply, and the completion waiting for the quiet tail.
    h.stt.say("thanks");
    h.llm.reply("");
    h.llm.announceReply("The mock task finished.");
    // 1000 ms of audio, then a chunk still far in TTS: the announcement is unfinished when cut.
    h.tts.script("The mock task finished.", [{ bytes: 32_000 }, { bytes: 3200, delayMs: 3000 }]);
    await h.page.endSpeech();
    await h.page.until(() => h.llm.submits.length === 1, "the owner's submit");
    await h.page.until(() => h.loop.state().voice === "IDLE", "the reply over");
    const idleAt = h.clock.now();

    // Nothing at 1.4 s; at 1.5 s after the idle moment the announcement may start.
    await h.clock.advance(1400);
    expect(h.llm.announcements).toHaveLength(0);
    // Step the clock until the announcement starts, so the barge-in lands while it is still speaking.
    for (let step = 0; step < 20 && !h.tts.texts.includes("The mock task finished."); step++) {
      await h.clock.advance(100);
    }
    await h.page.until(() => h.tts.texts.includes("The mock task finished."), "the announcement");
    const announcedAt = h.tts.calls.find((call) => call.text === "The mock task finished.")!.at;
    expect(announcedAt - idleAt).toBeGreaterThanOrEqual(QUIET_TAIL_MS);
    expect(announcedAt - idleAt).toBeLessThan(QUIET_TAIL_MS + 600);
    expect(h.llm.announcements).toHaveLength(1);
    expect(h.llm.announcements[0]![0]!.kind).toBe("completed");

    // The announcement plays; the owner cuts it off, so it returns to pending.
    await h.page.until(() => h.page.audio.length >= 1, "the announcement's audio");
    await h.clock.advance(450);
    h.stt.say("stop that");
    await h.page.beginSpeech();
    // The owner's first words, not the sound, cut the announcement (d-noise-1).
    h.stt.interim("stop");
    await h.page.until(
      () => h.stages.some((line) => line.stage === "announcement_interrupted"),
      "the interrupted announcement",
    );
    expect(await event).toBe("returned_pending");
    expect(h.loop.state().notifications).toHaveLength(1);

    // The barge-in is now the owner's turn; it ends without reaching a spoken reply.
    await h.page.endSpeech();
  } finally {
    await h.stop();
  }
});

test("a played-out announcement is acked by the page, so the scheduler resolves acknowledged", async () => {
  const h = await startHarness();
  try {
    await h.page.until(() => h.loop.state().voice === "IDLE", "the page's turn");
    h.llm.announceReply("The mock task finished.");
    // 100 ms of audio, so the page has a played-out moment to acknowledge at.
    h.tts.script("The mock task finished.", [{ bytes: 3200 }]);
    const event = h.loop.mockEvent();
    await h.page.until(
      () => h.stages.some((line) => line.stage === "mock_event"),
      "the mock task event",
    );

    // The announcement starts after the quiet tail, and its ids reach the page before its audio.
    await h.clock.advance(QUIET_TAIL_MS + 100);
    await h.page.until(() => h.page.audio.length >= 1, "the announcement's audio");
    const announcement = h.page.received.find((message) => message.type === "announcement")!;
    expect(announcement.utteranceId).toBe(h.page.audio[0]!.utteranceId);
    expect(announcement.ids).toEqual(h.loop.state().notifications.map((notification) => notification.id));

    // The audio plays out on the fake clock; the page acks the notification, which closes the window.
    await h.clock.advance(300);
    await h.page.until(() => h.page.notificationAcks.length === 1, "the page's notification ack");
    expect(await event).toBe("acknowledged");
    expect(h.stages.some((line) => line.stage === "announcement_acknowledged")).toBe(true);
    expect(h.stages.some((line) => line.stage === "announcement_ack_timeout")).toBe(false);
    // The acked notification is gone from the status view, not left pending for a retry.
    expect(h.loop.state().notifications).toHaveLength(0);
    expect(h.loop.state().voice).toBe("IDLE");
  } finally {
    await h.stop();
  }
});

test("an idle page keeps listening: ten silent minutes, then speech is answered on the same socket", async () => {
  const h = await startHarness();
  try {
    // One turn is answered first, so the silence starts after a reply played out.
    h.stt.say("what is the build doing");
    h.llm.reply("The build is running.");
    h.tts.script("The build is running.", [{ bytes: 640 }]);
    await h.page.speak();
    await h.page.until(() => h.llm.submits.length === 1, "the first submit");
    await h.page.until(() => h.page.audio.length >= 1, "the first reply's audio");
    await h.clock.advance(300);

    // Ten minutes of the page's own 20 ms frames, silent: the socket stays, and nothing closes it.
    for (let sent = 0; sent < 600_000; sent += 20_000) {
      for (let i = 0; i < 1_000; i++) h.page.sendPcm(0);
      await h.clock.advance(20_000);
    }
    expect(h.stages.some((line) => line.stage === "idle_close")).toBe(false);
    expect(h.page.closeCode).toBe(null);

    // The same socket hears the owner again: the reply needs no reconnect.
    h.stt.say("are you back");
    h.llm.reply("Yes, I am back.");
    h.tts.script("Yes, I am back.", [{ bytes: 640 }]);
    await h.page.speak();
    await h.page.until(() => h.llm.submits.length === 2, "the second submit on the same socket");
    expect(h.llm.submits[1]).toEqual({ text: "are you back" });
    await h.page.until(() => h.page.audio.length >= 2, "the second reply's audio");
    expect(h.page.closeCode).toBe(null);
  } finally {
    await h.stop();
  }
});

test("an owner turn re-reads the persona before it submits, and waits for it", async () => {
  let release = () => {};
  const persona = new Promise<void>((resolve) => {
    release = resolve;
  });
  const turns: string[] = [];
  const h = await startHarness({
    onOwnerTurn: () => {
      turns.push("persona");
      return persona;
    },
  });
  try {
    h.stt.say("what is the build doing");
    h.llm.reply("The build is running.");
    h.tts.script("The build is running.", [{ bytes: 640 }]);
    await h.page.speak();

    // The turn waits for the refresh: nothing reaches the model while the persona is still read.
    await h.clock.advance(50);
    expect(turns).toEqual(["persona"]);
    expect(h.llm.submits).toHaveLength(0);

    release();
    await h.page.until(() => h.llm.submits.length === 1, "the submit after the refresh");
    expect(h.llm.submits).toEqual([{ text: "what is the build doing" }]);
  } finally {
    await h.stop();
  }
});
