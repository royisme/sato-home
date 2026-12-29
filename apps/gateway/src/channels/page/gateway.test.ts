// The gateway enforces page access and carries audio, controls and state snapshots through fake Turns.
import { expect, test } from "bun:test";
import { openDb } from "../../db/open";
import type { ClientState } from "../../reach/presence";
import { Playback } from "../../voice/playback";
import {
  pageCard,
  startGateway,
  tokenInPage,
  type GatewayState,
  type TurnLike,
} from "./gateway";
import type { LivekitEnv } from "./page-room-token";

/** The page's own origin, which the gateway accepts; anything else is refused. */
const originOf = (port: number) => `http://127.0.0.1:${port}`;

const EMPTY_STATE: GatewayState = {
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-11-05", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
};

/** The gateway awaits the status view: the fake turns answer a promise like the SQLite tasks do. */
const emptyState = async (): Promise<GatewayState> => EMPTY_STATE;

type Sent = Uint8Array | string;

/** A gateway over a fake Turn: it records what the gateway handed it and keeps the page sink. */
const setup = (livekit?: LivekitEnv) => {
  const frames: Int16Array[] = [];
  const acks: { generation: number; utteranceId: number; playedMs: number }[] = [];
  const clientStates: ClientState[] = [];
  const notificationAcks: string[] = [];
  const calls = { disconnects: 0, stops: 0 };
  let sink: ((message: Sent) => void) | undefined;

  const gateway = startGateway({
    port: 0,
    ...(livekit === undefined ? {} : { livekit }),
    createTurn(send): TurnLike {
      sink = send;
      return {
        onFrame: (pcm) => frames.push(pcm),
        onPlaybackAck: (ack) => {
          acks.push(ack);
        },
        onDisconnect: () => {
          calls.disconnects++;
        },
        stopReply: () => {
          calls.stops++;
        },
      };
    },
    state: emptyState,
    onClientState: (state) => clientStates.push(state),
    onNotificationAck: (id) => notificationAcks.push(id),
  });
  return {
    gateway,
    base: `http://127.0.0.1:${gateway.port}`,
    frames,
    acks,
    clientStates,
    notificationAcks,
    calls,
    /** The page's WebSocket sink, once a connection is open. */
    send: (message: Sent) => sink!(message),
  };
};

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
};

/**
 * The token the served page carries; the upgrade is refused without it. The old page keeps it in
 * `const TOKEN = "..."`, the built UI in `window.__HA_TOKEN__` — either may be the one served.
 */
const tokenOf = async (base: string) => {
  const html = await (await fetch(`${base}/`)).text();
  const token = tokenInPage(html);
  expect(token).toBeDefined();
  return token!;
};

type Page = {
  ws: WebSocket;
  /** Every message the page received, in order. */
  received: Sent[];
};

/**
 * Bun's client can set request headers, so a socket presents an Origin the way a page does. The DOM
 * typings shadow Bun's WebSocket in this program (`lib.dom` is loaded), so the constructor is cast.
 */
const Client = WebSocket as unknown as new (
  url: string,
  options: { headers: Record<string, string> },
) => WebSocket;

const socket = (base: string, origin: string, token: string) =>
  new Client(`ws://127.0.0.1:${new URL(base).port}/ws?token=${token}`, { headers: { origin } });

const open = async (base: string, origin: string, token: string): Promise<Page> => {
  const received: Sent[] = [];
  const ws = socket(base, origin, token);
  ws.binaryType = "arraybuffer";
  ws.addEventListener("message", (event) => {
    received.push(typeof event.data === "string" ? event.data : new Uint8Array(event.data));
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("the upgrade was refused")));
  });
  return { ws, received };
};

/** Whether the upgrade opened or the server refused it; a refusal is an error, not a close. */
const outcome = (base: string, origin: string, token: string) =>
  new Promise<"open" | "refused">((resolve) => {
    const ws = socket(base, origin, token);
    ws.addEventListener("open", () => {
      ws.close();
      resolve("open");
    });
    ws.addEventListener("error", () => resolve("refused"));
  });

test("a page from another host is refused, the loopback page is served with the token", async () => {
  const { gateway, base } = setup();
  try {
    const page = await fetch(`${base}/`, { headers: { host: "evil.example" } });
    expect(page.status).toBe(403);

    const served = await fetch(`${base}/voice/`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await tokenOf(base)).toMatch(/^[0-9a-f-]{36}$/);
    expect((await fetch(`${base}/worklet.js`)).headers.get("content-type")).toBe("application/javascript");
  } finally {
    gateway.stop();
  }
});

test("the upgrade needs the served token and a loopback origin", async () => {
  const { gateway, base } = setup();
  try {
    const token = await tokenOf(base);
    const origin = originOf(gateway.port);
    // The upgrade itself answers 403, so the refusal is the check and not a broken client.
    expect((await fetch(`${base}/ws?token=nope`, { headers: { origin } })).status).toBe(403);
    expect((await fetch(`${base}/ws?token=${token}`, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await fetch(`${base}/ws?token=${token}`, { headers: { origin } })).status).toBe(400);
    expect(await outcome(base, origin, "not-the-token")).toBe("refused");
    expect(await outcome(base, "http://evil.example", token)).toBe("refused");
    expect(await outcome(base, origin, token)).toBe("open");
  } finally {
    gateway.stop();
  }
});

test("a frame reaches the turn and the control messages reach their callbacks", async () => {
  const { gateway, base, frames, acks, clientStates, notificationAcks, calls } = setup();
  try {
    const token = await tokenOf(base);
    const { ws, received } = await open(base, originOf(gateway.port), token);
    await until(() => received.length > 0);
    expect(JSON.parse(received[0] as string)).toEqual({ type: "state", ...EMPTY_STATE });

    // 320 samples of 20 ms, little-endian like the worklet writes them.
    const pcm = new Uint8Array(640);
    new DataView(pcm.buffer).setInt16(0, -1234, true);
    new DataView(pcm.buffer).setInt16(638, 4321, true);
    ws.send(pcm);
    await until(() => frames.length > 0);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toBeInstanceOf(Int16Array);
    expect(frames[0]!.length).toBe(320);
    expect([frames[0]![0], frames[0]![319]]).toEqual([-1234, 4321]);

    ws.send(JSON.stringify({ type: "playback_ack", generation: 2, utteranceId: 7, playedMs: 240 }));
    ws.send(
      JSON.stringify({
        type: "client_state",
        visible: true,
        audioContextState: "running",
        aec: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
      }),
    );
    ws.send(JSON.stringify({ type: "ack", notificationId: "n-1" }));
    ws.send(JSON.stringify({ type: "stop" }));
    await until(() => calls.stops === 1);
    expect(acks).toEqual([{ generation: 2, utteranceId: 7, playedMs: 240 }]);
    expect(clientStates).toEqual([
      {
        visible: true,
        audioContextState: "running",
        aec: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
      },
    ]);
    expect(notificationAcks).toEqual(["n-1"]);
    expect(calls.stops).toBe(1);
    // The status view follows the control messages; a 100 ms playback_ack pushes no state. Each
    // push is the old `state` and then its `snapshot` (ui-protocol v1).
    await until(() => received.filter((message) => typeof message === "string" && message.includes('"type":"snapshot"')).length === 4);
    expect(received).toHaveLength(8);
    const snapshots = received
      .filter((message) => typeof message === "string" && message.includes('"type":"snapshot"'))
      .map((message) => JSON.parse(message as string) as Record<string, unknown>);
    expect(snapshots.map((snapshot) => snapshot.seq)).toEqual([1, 2, 3, 4]);
    expect(snapshots[0]).toMatchObject({ type: "snapshot", version: 1, voice: "IDLE" });
    expect(snapshots[0]!.sessionId).toMatch(/^[0-9a-f-]{36}$/);

    ws.close();
  } finally {
    gateway.stop();
  }
});

test("A socket's `stop {}` stops its own Turn's reply, never another connection's", async () => {
  // One counter per connection, in connection order: `createTurn` runs once per open socket.
  const counters: { stops: number }[] = [];
  const gateway = startGateway({
    port: 0,
    createTurn(): TurnLike {
      const counter = { stops: 0 };
      counters.push(counter);
      return {
        onFrame: () => {},
        onPlaybackAck: () => {},
        onDisconnect: () => {},
        stopReply: () => {
          counter.stops++;
        },
      };
    },
    state: emptyState,
    onClientState: () => {},
    onNotificationAck: () => {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const token = await tokenOf(base);
    const origin = originOf(gateway.port);
    const older = await open(base, origin, token);
    const newer = await open(base, origin, token);
    // The first state push comes from the `open` handler, so once it arrived each Turn exists.
    await until(() => older.received.length > 0 && newer.received.length > 0);

    older.ws.send(JSON.stringify({ type: "stop" }));
    await until(() => counters[0]?.stops === 1);
    expect(counters.map((counter) => counter.stops)).toEqual([1, 0]);

    newer.ws.send(JSON.stringify({ type: "stop" }));
    await until(() => counters[1]?.stops === 1);
    expect(counters.map((counter) => counter.stops)).toEqual([1, 1]);

    // A task stop goes to the controller's cancel, not to any Turn's reply; its state push is the
    // proof it was handled, so the counts are read after it, not after a sleep.
    const before = older.received.length;
    older.ws.send(JSON.stringify({ type: "stop", taskId: "t-1" }));
    await until(() => older.received.length >= before + 2);
    expect(counters.map((counter) => counter.stops)).toEqual([1, 1]);

    older.ws.close();
    newer.ws.close();
  } finally {
    gateway.stop();
  }
});

test("outbound audio keeps the Playback header and a stop is JSON", async () => {
  const { gateway, base, send } = setup();
  const db = await openDb(":memory:");
  try {
    const token = await tokenOf(base);
    const { ws, received } = await open(base, originOf(gateway.port), token);
    const playback = new Playback({ send, database: db.database });

    const utteranceId = await playback.begin();
    await playback.sentence("Hello there.");
    playback.audio(new Uint8Array(320));
    await until(() => received.some((message) => typeof message !== "string"));
    const frame = received.find((message) => typeof message !== "string") as Uint8Array;
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    expect(view.getUint32(0)).toBe(0);
    expect(view.getUint32(4)).toBe(utteranceId);
    expect(view.getUint32(8)).toBe(0);
    expect(frame.byteLength).toBe(12 + 320);

    await playback.stop();
    await until(() => received.some((message) => typeof message === "string" && message.includes("stop_playback")));
    expect(received.at(-1)).toBe(JSON.stringify({ type: "stop_playback", generation: 1 }));
    ws.close();
  } finally {
    await db.close();
    gateway.stop();
  }
});

test("a disconnect reaches the turn", async () => {
  const { gateway, base, calls } = setup();
  try {
    const token = await tokenOf(base);
    const { ws } = await open(base, originOf(gateway.port), token);
    ws.close();
    await until(() => calls.disconnects === 1);
    expect(calls.disconnects).toBe(1);
  } finally {
    gateway.stop();
  }
});

test("GET /voice/token checks Host, Origin, and page token, returning 503 when unconfigured and JWT for room page when configured (k-lkpage-1)", async () => {
  // Purpose: verify /voice/token enforces loopback Host, optional same-origin Origin, and page token, and mints a 1h LiveKit JWT for room 'page'.
  const livekit: LivekitEnv = {
    LIVEKIT_URL: "ws://127.0.0.1:7880",
    LIVEKIT_API_KEY: "test-api-key",
    LIVEKIT_API_SECRET: "test-api-secret-at-least-32-chars",
  };
  const configured = setup(livekit);
  const unconfigured = setup();
  try {
    const pageToken = await tokenOf(configured.base);
    const origin = originOf(configured.gateway.port);

    // Browser same-origin fetch (no Origin header) succeeds.
    const noOrigin = await fetch(`${configured.base}/voice/token?token=${pageToken}`);
    expect(noOrigin.status).toBe(200);
    expect(noOrigin.headers.get("cache-control")).toBe("no-store");
    const body = (await noOrigin.json()) as { url: string; token: string };
    expect(body.url).toBe("ws://127.0.0.1:7880");
    const claims = JSON.parse(Buffer.from(body.token.split(".")[1]!, "base64url").toString("utf8")) as {
      sub: string;
      nbf?: number;
      iat?: number;
      exp: number;
      video: Record<string, unknown>;
    };
    expect(claims.sub).toMatch(/^page-/);
    expect(claims.exp - (claims.nbf ?? claims.iat ?? 0)).toBe(3600);
    expect(claims.video).toMatchObject({
      roomJoin: true,
      room: "page",
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    // Same-origin Origin header also succeeds.
    const sameOrigin = await fetch(`${configured.base}/voice/token?token=${pageToken}`, { headers: { origin } });
    expect(sameOrigin.status).toBe(200);

    // Missing/wrong token, foreign Origin, or foreign Host are 403.
    expect((await fetch(`${configured.base}/voice/token`)).status).toBe(403);
    expect((await fetch(`${configured.base}/voice/token?token=wrong`)).status).toBe(403);
    expect((await fetch(`${configured.base}/voice/token?token=${pageToken}`, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await fetch(`${configured.base}/voice/token?token=${pageToken}`, { headers: { host: "evil.example" } })).status).toBe(403);

    // Missing LiveKit env returns 503 with fixed text.
    const missingToken = await tokenOf(unconfigured.base);
    const notConfigured = await fetch(`${unconfigured.base}/voice/token?token=${missingToken}`);
    expect(notConfigured.status).toBe(503);
    expect(await notConfigured.text()).toBe("voice room not configured");
  } finally {
    configured.gateway.stop();
    unconfigured.gateway.stop();
  }
});

test("pageCard reflects room presence with exact name, state and notes", () => {
  // Purpose: proves pageCard derives channel state from room presence and keeps exact k-lkpage-2 wording.
  const closed = pageCard(() => false);
  const open = pageCard(() => true);
  expect(closed.name).toBe("Voice web page");
  expect(closed.state).toBe("not open");
  expect(open.name).toBe("Voice web page");
  expect(open.state).toBe("open, in its room");
  expect(open.notes).toEqual([
    "On the voice page the owner hears a short tone when their words are taken, then your words as you write them, one sentence at a time.",
    "The owner can speak while you speak; your speech then stops where it stood, and the next turn shows the part they heard.",
    "Your turns on the page do not wait for tasks: a task you start runs beside the conversation, and its result comes back to you as an event.",
  ]);
  expect(closed.notes).toEqual(open.notes);
});
