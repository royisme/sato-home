// The `/device/` routes (k-devctl-1): behind the page's token and origin checks, the door answers
// the loopback CLI — the list, one call — and nothing else under `/device/`.

import { expect, test } from "bun:test";
import type { ClientState } from "../../reach/presence";
import type { GatewayState, TurnLike } from "./gateway";
import { startGateway, tokenInPage } from "./gateway";
import type { DeviceDoor } from "../device/device-door";

const EMPTY_STATE: GatewayState = {
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-11-14", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
};

/** A door whose answers the test sets per call; the routes must pass them through unchanged. */
const fakeDoor = (): DeviceDoor & { calls: { name: string; input: object }[] } => {
  const calls: { name: string; input: object }[] = [];
  return {
    calls,
    list: () => ({ card: { name: "Room audio board", state: "in its room", notes: ["n1"] }, tools: [{ name: "device_y", description: "d", parameters: { type: "object" } }] }),
    call: async (name, input) => {
      calls.push({ name, input });
      return { ok: true, text: "ran" };
    },
  };
};

/** A gateway over a fake Turn; its port and page token are the door's way in. */
const start = (deviceDoor?: DeviceDoor) => {
  const clientStates: ClientState[] = [];
  const gateway = startGateway({
    port: 0,
    ...(deviceDoor === undefined ? {} : { deviceDoor }),
    createTurn: (): TurnLike => ({
      onFrame: () => {},
      onPlaybackAck: () => {},
      onDisconnect: () => {},
      stopReply: () => {},
    }),
    state: async () => EMPTY_STATE,
    onClientState: (state) => clientStates.push(state),
    onNotificationAck: () => {},
  });
  return { gateway, base: `http://127.0.0.1:${gateway.port}` };
};

test("the door asks for the page's token and refuses a foreign origin, like /voice/token", async () => {
  const door = fakeDoor();
  const { gateway, base } = start(door);
  try {
    const page = await (await fetch(`${base}/`)).text();
    const token = tokenInPage(page);
    expect(typeof token).toBe("string");
    const noToken = await fetch(`${base}/device/tools`);
    expect(noToken.status).toBe(403);
    expect(await noToken.text()).toBe("token required");
    const foreign = await fetch(`${base}/device/tools?token=${token}`, { headers: { origin: "http://evil.example" } });
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).toBe("origin not allowed");
    expect(door.calls).toEqual([]);
  } finally {
    gateway.stop();
  }
});

test("GET /device/tools returns the door's list; POST /device/call runs the door's call", async () => {
  const door = fakeDoor();
  const { gateway, base } = start(door);
  try {
    const token = tokenInPage(await (await fetch(`${base}/`)).text());
    const list = await fetch(`${base}/device/tools?token=${token}`);
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    expect(await list.json()).toEqual({
      card: { name: "Room audio board", state: "in its room", notes: ["n1"] },
      tools: [{ name: "device_y", description: "d", parameters: { type: "object" } }],
    });
    const call = await fetch(`${base}/device/call?token=${token}`, {
      method: "POST",
      body: JSON.stringify({ name: "device_y", input: { n: "1" } }),
    });
    expect(call.status).toBe(200);
    expect(await call.json()).toEqual({ ok: true, text: "ran" });
    expect(door.calls).toEqual([{ name: "device_y", input: { n: "1" } }]);
    const noInput = await fetch(`${base}/device/call?token=${token}`, { method: "POST", body: JSON.stringify({ name: "device_y" }) });
    expect(noInput.status).toBe(200);
    expect(door.calls.at(-1)).toEqual({ name: "device_y", input: {} });
  } finally {
    gateway.stop();
  }
});

test("without a door 404; a body that is not {name, input?} 400; any other /device/ path 404", async () => {
  const { gateway: bare, base: bareBase } = start();
  const door = fakeDoor();
  const { gateway, base } = start(door);
  try {
    const noDoorToken = tokenInPage(await (await fetch(`${bareBase}/`)).text())!;
    const noDoor = await fetch(`${bareBase}/device/tools?token=${noDoorToken}`);
    expect(noDoor.status).toBe(404);
    expect(await noDoor.text()).toBe("no device channel");
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    for (const body of ["not json", JSON.stringify([1]), JSON.stringify({ name: 5 }), JSON.stringify({ name: "x", input: 5 }), JSON.stringify({ input: {} })]) {
      const bad = await fetch(`${base}/device/call?token=${token}`, { method: "POST", body });
      expect(bad.status).toBe(400);
      expect(await bad.text()).toBe("bad request");
    }
    const other = await fetch(`${base}/device/nope?token=${token}`);
    expect(other.status).toBe(404);
    expect(await other.text()).toBe("not found");
    expect(door.calls).toEqual([]);
  } finally {
    bare.stop();
    gateway.stop();
  }
});

test("POST /board/update asks for the page's token and refuses a foreign origin", async () => {
  // Purpose: verify the flash tool's route shares the door's token and origin checks (k-otapath-1).
  const { gateway, base } = start();
  try {
    const token = tokenInPage(await (await fetch(`${base}/`)).text());
    const noToken = await fetch(`${base}/board/update`, { method: "POST", body: new Uint8Array([1]) });
    expect(noToken.status).toBe(403);
    expect(await noToken.text()).toBe("token required");
    const foreign = await fetch(`${base}/board/update?token=${token}`, { method: "POST", body: new Uint8Array([1]), headers: { origin: "http://evil.example" } });
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).toBe("origin not allowed");
  } finally {
    gateway.stop();
  }
});
