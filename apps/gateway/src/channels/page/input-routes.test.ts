// Purpose: proves `POST /input` shares the page's token and origin checks, answers 404 without a door, passes a good body to the door and refuses any other body or method (k-input-1).
import { expect, test } from "bun:test";
import type { InputDoor } from "../../coordinator/input-door";
import type { GatewayState, TurnLike } from "./gateway";
import { startGateway, tokenInPage } from "./gateway";

const EMPTY_STATE: GatewayState = {
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-11-14", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
};

/** A door that records its calls and answers a fixed result. */
const fakeDoor = (): InputDoor & { calls: { from: string; text: string }[] } => {
  const calls: { from: string; text: string }[] = [];
  return { calls, post: async (from, text) => { calls.push({ from, text }); return { ok: true, text: "applied" }; } };
};

const start = (inputDoor?: InputDoor) => {
  const gateway = startGateway({
    port: 0,
    ...(inputDoor === undefined ? {} : { inputDoor }),
    createTurn: (): TurnLike => ({ onFrame: () => {}, onPlaybackAck: () => {}, onDisconnect: () => {}, stopReply: () => {} }),
    state: async () => EMPTY_STATE,
    onClientState: () => {},
    onNotificationAck: () => {},
  });
  return { gateway, base: `http://127.0.0.1:${gateway.port}` };
};

const post = (base: string, token: string, body: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/input?token=${token}`, { method: "POST", body, headers });

test("/input asks for the page's token and refuses a foreign origin", async () => {
  const door = fakeDoor();
  const { gateway, base } = start(door);
  try {
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    const body = JSON.stringify({ from: "a", text: "x" });
    const noToken = await fetch(`${base}/input`, { method: "POST", body });
    expect(noToken.status).toBe(403);
    expect(await noToken.text()).toBe("token required");
    const foreign = await post(base, token, body, { origin: "http://evil.example" });
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).toBe("origin not allowed");
    expect(door.calls).toEqual([]);
  } finally {
    gateway.stop();
  }
});

test("with the token and no door /input is 404 no input door", async () => {
  const { gateway, base } = start();
  try {
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    const answer = await post(base, token, JSON.stringify({ from: "a", text: "x" }));
    expect(answer.status).toBe(404);
    expect(await answer.text()).toBe("no input door");
  } finally {
    gateway.stop();
  }
});

test("a good body reaches the door and returns its JSON; any other body is 400; GET is 404", async () => {
  const door = fakeDoor();
  const { gateway, base } = start(door);
  try {
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    const good = await post(base, token, JSON.stringify({ from: "bedroom-sensor", text: "pressed" }));
    expect(good.status).toBe(200);
    expect(good.headers.get("cache-control")).toBe("no-store");
    expect(await good.json()).toEqual({ ok: true, text: "applied" });
    expect(door.calls).toEqual([{ from: "bedroom-sensor", text: "pressed" }]);
    for (const body of ["not json", JSON.stringify([1]), JSON.stringify({ from: "a", text: 5 }), JSON.stringify({ from: "a" })]) {
      const bad = await post(base, token, body);
      expect(bad.status).toBe(400);
      expect(await bad.text()).toBe("bad request");
    }
    expect(door.calls).toHaveLength(1);
    const get = await fetch(`${base}/input?token=${token}`);
    expect(get.status).toBe(404);
    expect(await get.text()).toBe("not found");
  } finally {
    gateway.stop();
  }
});
