// The `input <from> <text>` command (k-input-1, k-taps-1): a program on this Mac gives the agent an
// input in its own conversation `self` through the running gateway's loopback `/input` route, with
// optional caller idempotency `key` and `settleMs` debounce window. Caller: `cli/main.ts`; `fetch`
// is injected for tests.

import { SERVER_PORT } from "../channels/page/gateway";
import type { InputPostOptions } from "../coordinator/input-door";
import { readDoorToken, type DoorFetch } from "./device";

export async function inputCommand(
  from: string,
  text: string,
  fetchImpl: DoorFetch = fetch,
  options?: InputPostOptions,
): Promise<number> {
  const token = await readDoorToken(fetchImpl);
  if (token === undefined) {
    console.error(`The gateway does not answer on 127.0.0.1:${SERVER_PORT}.`);
    return 1;
  }
  const payload = {
    from,
    text,
    ...(options?.key === undefined ? {} : { key: options.key }),
    ...(options?.settleMs === undefined ? {} : { settleMs: options.settleMs }),
  };
  const answer = await fetchImpl(`http://127.0.0.1:${SERVER_PORT}/input?token=${token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (answer.status !== 200) {
    console.error(`${answer.status} ${await answer.text()}`);
    return 1;
  }
  const result = (await answer.json()) as { ok: boolean; text: string };
  console.log(result.text);
  return result.ok ? 0 : 1;
}
