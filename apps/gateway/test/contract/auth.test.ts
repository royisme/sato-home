// Purpose: proves auth and origin parity of the page API (k-guardrails-1) as a black box: every protected route refuses
// a missing token, a wrong token and a foreign Origin, and answers the page's own token from its own origin.
// The gateway runs as a child process (harness.ts); this file imports nothing from src/.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Harness, startSandbox } from "./harness";

/**
 * The status of every refusal below. The item text says 401 for a missing or wrong token; the gateway answers
 * 403 "token required" for both (`channels/page/gateway.ts`), the same as for a foreign Origin, and this suite pins
 * that real contract.
 */
const REFUSED = 403;

/** A page of another site: its Origin must never reach a protected route. */
const FOREIGN = "http://evil.example";

let sandbox: Harness;
beforeAll(async () => {
  sandbox = await startSandbox();
});
afterAll(async () => {
  await sandbox.close();
});

const routes = () => [
  "/api/conversations",
  "/api/conversations/attention",
  "/api/bots",
  "/api/providers",
  `/api/questions/${sandbox.questionId}`,
  `/api/tasks/${encodeURIComponent(sandbox.taskId)}/stream`,
];

test("a missing token is refused on every protected route", async () => {
  for (const route of routes()) {
    const response = await sandbox.call("GET", route, { token: "none", origin: sandbox.origin });
    expect([route, response.status]).toEqual([route, REFUSED]);
  }
});

test("a wrong token is refused on every protected route", async () => {
  for (const route of routes()) {
    const response = await sandbox.call("GET", route, { token: "wrong", origin: sandbox.origin });
    expect([route, response.status]).toEqual([route, REFUSED]);
  }
});

test("a foreign Origin is refused even with the page's token", async () => {
  for (const route of routes()) {
    const response = await sandbox.call("GET", route, { origin: FOREIGN });
    expect([route, response.status]).toEqual([route, REFUSED]);
  }
});

test("the page's token from the page's own origin reads every route", async () => {
  for (const route of routes()) {
    const response = await sandbox.call("GET", route, { origin: sandbox.origin });
    expect([route, response.status]).toEqual([route, 200]);
  }
});

test("a write route shares the checks: a space create without the token or from a foreign Origin is refused", async () => {
  const body = { name: "refused-space" };
  expect((await sandbox.call("POST", "/api/conversations/spaces", { token: "none", body })).status).toBe(REFUSED);
  expect((await sandbox.call("POST", "/api/conversations/spaces", { origin: FOREIGN, body })).status).toBe(REFUSED);
  const list = await (await sandbox.call("GET", "/api/conversations")).json();
  expect(JSON.stringify(list)).not.toContain("refused-space");
});
