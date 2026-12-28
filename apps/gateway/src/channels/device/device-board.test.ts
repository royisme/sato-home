// Purpose: proves device-board asks the board for its tools over its link (not the room), installs them as deferred board_* tools from ha.tools, validates their shape, forwards ha.call payloads and RPC error texts, and retries or stops on board change.

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, type Extension, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { createDeviceBoard, type BoardAsk } from "./device-board";
import type { RoomBoard } from "../voice/room-reports";

const FIXTURES_DIR = resolve(import.meta.dir, "../../../../../packages/protocol/fixtures");
const BOARD_TOOLS_RAW = readFileSync(resolve(FIXTURES_DIR, "board-tools.json"), "utf8");
const BOARD_STATUS_RAW = readFileSync(resolve(FIXTURES_DIR, "board-status.json"), "utf8");
const BOARD_TOOLS_FIXTURE = JSON.parse(BOARD_TOOLS_RAW) as {
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
};

const flushMicrotasks = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

const fakeApi = { callId: "test:1" } as Partial<ToolExecutionApi> as ToolExecutionApi;

const textOf = (result: Awaited<ReturnType<ToolRegistration["execute"]>>): string =>
  (result.output ?? [])
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");

// T12: fake RPC errors match @livekit/rtc-node (`node_modules/@livekit/rtc-node/dist/rpc.d.ts`, RpcError with numeric code and message).
const rpcError = (code: number, message: string) => Object.assign(new Error(message), { code });

function makeBoard(
  device: string,
  handler: (method: string, payload: string, responseTimeout: number) => Promise<string>,
): { board: RoomBoard; rpcCalls: Array<{ method: string; payload: string; responseTimeout: number }> } {
  const rpcCalls: Array<{ method: string; payload: string; responseTimeout: number }> = [];
  return {
    rpcCalls,
    board: {
      device,
      call: async () => "",
      rpc: (method, payload, responseTimeout) => {
        rpcCalls.push({ method, payload, responseTimeout });
        return handler(method, payload, responseTimeout);
      },
    },
  };
}

// The ask the link relay hands over: it reaches the same fake handler the room board has.
const askOf = (board: RoomBoard): BoardAsk => (method, payload, timeoutMs) => board.rpc(method, payload, timeoutMs);

async function captureStages<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = orig;
  }
}

describe("createDeviceBoard (k-boardtools-1)", () => {
  it("installs the fixture's tools once as deferred board_* tools, skips unchanged rejoins, and reinstalls when the set changes", async () => {
    const installed: Extension[] = [];
    const registry = createRegistry();
    const sleeps: number[] = [];
    const meter = createDeviceBoard({
      install: (extension) => {
        installed.push(extension);
        registry.install(extension);
      },
      sleep: async (ms) => { sleeps.push(ms); },
    });

    expect(installed).toHaveLength(0);

    let toolsAnswer = BOARD_TOOLS_RAW;
    const { board: board1, rpcCalls } = makeBoard("desk", async () => toolsAnswer);
    meter.joined(board1);
    meter.linkReady("desk", askOf(board1));
    await flushMicrotasks();

    expect(rpcCalls).toEqual([{ method: "ha.tools", payload: "", responseTimeout: 5000 }]);
    expect(installed).toHaveLength(1);
    expect(installed[0]!.name).toBe("homeagent-board");
    const tools = installed[0]!.tools ?? [];
    expect(tools).toHaveLength(BOARD_TOOLS_FIXTURE.tools.length);
    for (const [i, declared] of BOARD_TOOLS_FIXTURE.tools.entries()) {
      const tool = tools[i]!;
      expect(tool.name).toBe(`board_${declared.name}`);
      expect(tool.description).toBe(declared.description);
      expect(tool.parameters).toEqual(declared.inputSchema);
      expect(tool.replay).toBe("unsafe");
      expect(tool.deferred).toBe(true);
    }

    // Leaving uninstalls nothing; rejoining with the same answer installs nothing again.
    meter.joined(undefined);
    expect(installed).toHaveLength(1);
    expect(registry.snapshot().extension("homeagent-board")?.tools).toHaveLength(BOARD_TOOLS_FIXTURE.tools.length);

    const { board: board2 } = makeBoard("desk", async () => toolsAnswer);
    meter.joined(board2);
    meter.linkReady("desk", askOf(board2));
    await flushMicrotasks();
    expect(installed).toHaveLength(1);

    // Changing the declared set installs again.
    toolsAnswer = JSON.stringify({ tools: BOARD_TOOLS_FIXTURE.tools.slice(0, 1) });
    const { board: board3 } = makeBoard("desk", async () => toolsAnswer);
    meter.joined(board3);
    meter.linkReady("desk", askOf(board3));
    await flushMicrotasks();
    expect(installed).toHaveLength(2);
    expect(installed[1]!.tools).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("refuses malformed or oversized lists and leaves out tools failing name, description, or schema form checks", async () => {
    const installed: Extension[] = [];
    const meter = createDeviceBoard({ install: (extension) => installed.push(extension), sleep: async () => {} });

    const validTool = {
      name: "valid_one",
      description: "Valid tool description.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    };
    const seventeen = Array.from({ length: 17 }, (_, i) => ({
      ...validTool,
      name: `tool_${i}`,
    }));

    const { lines } = await captureStages(async () => {
      meter.linkReady("d1", askOf(makeBoard("d1", async () => "not-json").board));
      await flushMicrotasks();
      meter.linkReady("d2", askOf(makeBoard("d2", async () => JSON.stringify({ tools: "nope" })).board));
      await flushMicrotasks();
      meter.linkReady("d3", askOf(makeBoard("d3", async () => JSON.stringify({ tools: seventeen })).board));
      await flushMicrotasks();
    });
    expect(installed).toHaveLength(0);
    expect(lines.filter((l) => l.includes("board_tools_refused"))).toHaveLength(3);

    const mixed = [
      { ...validTool, name: "BadName" },
      { ...validTool, name: "a".repeat(33) },
      { ...validTool, name: "long_desc", description: "x".repeat(2049) },
      { ...validTool, name: "empty_desc", description: "" },
      { ...validTool, name: "array_schema", inputSchema: { type: "array", items: { type: "string" } } },
      { ...validTool, name: "bad_compile", inputSchema: { type: "object", $ref: "#/$defs/missing" } },
      { name: 42, description: "non-string name", inputSchema: validTool.inputSchema },
      validTool,
    ];
    const { lines: mixedLines } = await captureStages(async () => {
      meter.linkReady("d4", askOf(makeBoard("d4", async () => JSON.stringify({ tools: mixed })).board));
      await flushMicrotasks();
    });

    expect(installed).toHaveLength(1);
    expect(installed[0]!.tools?.map((t) => t.name)).toEqual(["board_valid_one"]);
    expect(mixedLines.filter((l) => l.includes("board_tool_left_out"))).toHaveLength(7);
  });

  it("forwards ha.call payloads for the fixture's first tool and maps every RPC outcome verbatim without logging payload text", async () => {
    const installed: Extension[] = [];
    const meter = createDeviceBoard({ install: (extension) => installed.push(extension), sleep: async () => {} });
    const first = BOARD_TOOLS_FIXTURE.tools[0]!;

    let nextCall: () => Promise<string> = async () => BOARD_STATUS_RAW;
    const { board, rpcCalls } = makeBoard("desk", async (method) => {
      if (method === "ha.tools") return BOARD_TOOLS_RAW;
      return nextCall();
    });
    meter.joined(board);
    meter.linkReady("desk", askOf(board));
    await flushMicrotasks();

    const firstTool = installed[0]!.tools![0]!;
    expect(firstTool.name).toBe(`board_${first.name}`);

    const okLines = await captureStages(async () => {
      const result = await firstTool.execute({}, fakeApi, BACKGROUND_CONTEXT);
      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toBe(BOARD_STATUS_RAW);
    });
    expect(rpcCalls[1]).toEqual({
      method: "ha.call",
      payload: JSON.stringify({ name: first.name, arguments: {} }),
      responseTimeout: 5000,
    });
    const okCallStage = okLines.lines.find((l) => l.includes("board_call"));
    expect(okCallStage).toBeDefined();
    expect(okCallStage).toContain(`"name":"${first.name}"`);
    expect(okCallStage).toContain('"outcome":"ok"');
    expect(okCallStage).not.toContain(BOARD_STATUS_RAW);

    const cases: Array<{ err: unknown; text: string; outcome: string }> = [
      { err: rpcError(1500, "volume out of range"), text: "The board did not do it: volume out of range", outcome: "refused" },
      { err: rpcError(1401, "gone"), text: "The board is not in its room now (off or no network), so nothing was sent.", outcome: "not_in_room" },
      { err: rpcError(1501, "conn"), text: "The board did not answer within 5 s. Whether it ran the call is not known.", outcome: "timeout" },
      { err: rpcError(1502, "resp"), text: "The board did not answer within 5 s. Whether it ran the call is not known.", outcome: "timeout" },
      { err: rpcError(1503, "disc"), text: "The board left its room before it answered. Whether it ran the call is not known.", outcome: "left" },
      { err: rpcError(1400, "unsup"), text: "The board in the room now does not take tool calls.", outcome: "unsupported" },
      { err: rpcError(1402, "big"), text: "Not sent: the call is over 15360 bytes, the most the room carries.", outcome: "too_long" },
      { err: rpcError(1505, "send err"), text: "The call failed (1505: send err). Whether the board ran it is not known.", outcome: "failed" },
      { err: new Error("plain failure"), text: "The call failed (no code: plain failure). Whether the board ran it is not known.", outcome: "failed" },
    ];

    for (const entry of cases) {
      nextCall = async () => { throw entry.err; };
      const captured = await captureStages(async () => {
        const res = await firstTool.execute({}, fakeApi, BACKGROUND_CONTEXT);
        expect(res.isError).toBe(true);
        expect(textOf(res)).toBe(entry.text);
      });
      expect(captured.lines.some((l) => l.includes(`"outcome":"${entry.outcome}"`))).toBe(true);
    }
  });

  it("sends nothing when no board is kept (after leave or before join) and returns the absent-board text with isError", async () => {
    const installed: Extension[] = [];
    // T13: build one bridge with its default sleep implementation.
    const meter = createDeviceBoard({ install: (extension) => installed.push(extension) });
    expect(installed).toHaveLength(0);

    const { board, rpcCalls } = makeBoard("desk", async () => BOARD_TOOLS_RAW);
    meter.joined(board);
    meter.linkReady("desk", askOf(board));
    await flushMicrotasks();
    expect(rpcCalls).toHaveLength(1);

    meter.joined(undefined);
    const tool = installed[0]!.tools![0]!;
    const result = await tool.execute({}, fakeApi, BACKGROUND_CONTEXT);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("The board is not in its room now (off or no network), so nothing was sent.");
    expect(rpcCalls).toHaveLength(1);
  });

  it("retries ha.tools after 1000 ms and 2000 ms on every failure, asks again after a 1400, and ignores an overtaken link", async () => {
    // Retries twice and succeeds on the third try.
    const installedRetry: Extension[] = [];
    const sleepsRetry: number[] = [];
    const meterRetry = createDeviceBoard({
      install: (extension) => installedRetry.push(extension),
      sleep: async (ms) => { sleepsRetry.push(ms); },
    });
    let attempts = 0;
    meterRetry.linkReady(
      "desk",
      askOf(makeBoard("desk", async () => {
        attempts += 1;
        if (attempts < 3) throw rpcError(1502, "busy");
        return BOARD_TOOLS_RAW;
      }).board),
    );
    await flushMicrotasks(12);
    expect(attempts).toBe(3);
    expect(sleepsRetry).toEqual([1000, 2000]);
    expect(installedRetry).toHaveLength(1);

    // Stops after 3 exhausted failures with board_tools_failed.
    const installedNone: Extension[] = [];
    const sleepsNone: number[] = [];
    const meterNone = createDeviceBoard({
      install: (extension) => installedNone.push(extension),
      sleep: async (ms) => { sleepsNone.push(ms); },
    });
    const { lines: noneLines } = await captureStages(async () => {
      meterNone.linkReady("desk", askOf(makeBoard("desk", async () => { throw rpcError(1502, "timeout"); }).board));
      await flushMicrotasks(12);
    });
    expect(installedNone).toHaveLength(0);
    expect(sleepsNone).toEqual([1000, 2000]);
    expect(noneLines.some((l) => l.includes("board_tools_failed") && l.includes('"tries":3'))).toBe(true);

    // Changing the link during retry discards the stale link's late answer.
    const installedSwap: Extension[] = [];
    let releaseFirstSleep!: () => void;
    const meterSwap = createDeviceBoard({
      install: (extension) => installedSwap.push(extension),
      sleep: () => new Promise<void>((resolve) => { releaseFirstSleep = resolve; }),
    });
    let oldCalls = 0;
    meterSwap.linkReady(
      "old",
      askOf(makeBoard("old", async () => {
        oldCalls += 1;
        if (oldCalls === 1) throw rpcError(1502, "wait");
        return BOARD_TOOLS_RAW;
      }).board),
    );
    await flushMicrotasks();
    expect(oldCalls).toBe(1);

    meterSwap.linkReady("new", async () => { throw rpcError(1502, "wait"); });
    releaseFirstSleep();
    await flushMicrotasks(12);
    expect(oldCalls).toBe(1);
    expect(installedSwap).toHaveLength(0);
  });

  it("asks nothing when the board joins the room, and asks over the link only once it is ready (the timing of 2026-11-28)", async () => {
    const installed: Extension[] = [];
    const meter = createDeviceBoard({ install: (extension) => installed.push(extension), sleep: async () => {} });
    // No handler is registered yet in the room: every method answers 1400, as participant.cjs does.
    const { board, rpcCalls } = makeBoard("desk", async () => { throw rpcError(1400, "Method not supported at destination"); });
    meter.joined(board);
    await flushMicrotasks();
    expect(rpcCalls).toEqual([]);
    expect(installed).toHaveLength(0);

    const asked: Array<[string, string, number]> = [];
    meter.linkReady("desk", async (method, payload, timeoutMs) => {
      asked.push([method, payload, timeoutMs]);
      return BOARD_TOOLS_RAW;
    });
    await flushMicrotasks();
    expect(asked).toEqual([["ha.tools", "", 5000]]);
    expect(installed).toHaveLength(1);
    expect(installed[0]!.tools?.map((t) => t.name)).toEqual(BOARD_TOOLS_FIXTURE.tools.map((t) => `board_${t.name}`));
    expect(rpcCalls).toEqual([]);
  });

  it("takes a 1400 from the link as not ready yet: asks again after 1000 ms, never as the final no-tools answer", async () => {
    const installed: Extension[] = [];
    const sleeps: number[] = [];
    const meter = createDeviceBoard({
      install: (extension) => installed.push(extension),
      sleep: async (ms) => { sleeps.push(ms); },
    });
    let asks = 0;
    const { lines } = await captureStages(async () => {
      meter.linkReady("desk", async () => {
        asks += 1;
        if (asks === 1) throw rpcError(1400, "Method not supported at destination");
        return BOARD_TOOLS_RAW;
      });
      await flushMicrotasks(12);
    });
    expect(asks).toBe(2);
    expect(sleeps).toEqual([1000]);
    expect(installed).toHaveLength(1);
    expect(lines.some((l) => l.includes("board_tools_none"))).toBe(false);
  });

  it("skips empty install before any tools existed, logs install errors without throwing, and retries the same set on next join", async () => {
    const installed: Extension[] = [];
    let shouldThrow = true;
    const meter = createDeviceBoard({
      install: (extension) => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error("install failed once");
        }
        installed.push(extension);
      },
      sleep: async () => {},
    });

    // Empty kept set before anything was installed counts as no change.
    meter.linkReady("desk", askOf(makeBoard("desk", async () => JSON.stringify({ tools: [] })).board));
    await flushMicrotasks();
    expect(installed).toHaveLength(0);

    // Throwing install logs board_tools_install_failed, keeps last-installed record unset, and next join installs.
    const { lines } = await captureStages(async () => {
      meter.linkReady("desk", askOf(makeBoard("desk", async () => BOARD_TOOLS_RAW).board));
      await flushMicrotasks();
    });
    expect(installed).toHaveLength(0);
    expect(lines.some((l) => l.includes("board_tools_install_failed") && l.includes('"device":"desk"'))).toBe(true);

    meter.linkReady("desk", askOf(makeBoard("desk", async () => BOARD_TOOLS_RAW).board));
    await flushMicrotasks();
    expect(installed).toHaveLength(1);
    expect(installed[0]!.tools).toHaveLength(BOARD_TOOLS_FIXTURE.tools.length);
  });
});
