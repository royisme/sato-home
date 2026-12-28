// The board-declared tools bridge (k-boardtools-1): asks an audio board for its declared tools
// (`ha.tools`) when the board's link is ready, over the link (d-toolsready-1), validates only
// their form, installs them in `homeagent-board` as deferred `board_<name>` tools, and forwards
// each tool call through the room to the board (`ha.call`).
// Holds no list of board abilities, writes no descriptions, reads no result fields, and adds no
// guard beyond form.
//
// Callers: `channels/device/device-channel.ts`, tests. The tests supply fake `RoomBoard`, `install`,
// and `sleep` seams and import nothing from `@livekit/rtc-node`.

import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { createStageLog } from "../../ops/log";
import { errMessage, type RoomBoard } from "../voice/room-reports";

/** Extension name for tools declared by the board; kept separate from `homeagent-channels`. */
const BOARD_EXTENSION = "homeagent-board";

/** Room RPC method used to ask the board for its tool list. */
export const TOOLS_RPC = "ha.tools";

/** Room RPC method used to run one declared tool on the board. */
export const CALL_RPC = "ha.call";

/** Timeout in milliseconds for both `ha.tools` and `ha.call` room RPCs. */
const RPC_TIMEOUT_MS = 5000;

/** Retry delays when `ha.tools` fails shortly after a board joins, matching `device-wake.ts`. */
const RETRY_DELAYS_MS = [1000, 2000] as const;

/** Maximum number of tools accepted from one `ha.tools` answer. */
const MAX_BOARD_TOOLS = 16;

/** Maximum length in characters accepted for a board tool description. */
const MAX_DESCRIPTION_CHARS = 2048;

/** Maximum prefix length logged when an invalid tool entry is left out. */
const MAX_LOG_NAME_CHARS = 32;

/**
 * Valid board tool name without the `board_` prefix: lowercase letter followed by up to 31
 * lowercase letters, digits, or underscores. Must not match empty strings, uppercase letters,
 * leading digits or underscores, punctuation/whitespace, or names longer than 32 characters.
 */
const TOOL_NAME_REGEX = /^[a-z][a-z0-9_]{0,31}$/;

/** LiveKit room RPC codes handled without importing `@livekit/rtc-node`. */
const RPC_UNSUPPORTED_METHOD = 1400;
const RPC_RECIPIENT_NOT_FOUND = 1401;
const RPC_REQUEST_TOO_LARGE = 1402;
const RPC_APPLICATION_ERROR = 1500;
const RPC_CONNECTION_TIMEOUT = 1501;
const RPC_RESPONSE_TIMEOUT = 1502;
const RPC_RECIPIENT_DISCONNECTED = 1503;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export type DeviceBoardDeps = {
  install(extension: Extension): void;
  sleep?(ms: number): Promise<void>;
};

/** One RPC to a board over its own link, not through the room (d-toolsready-1). */
export type BoardAsk = (method: string, payload: string, timeoutMs: number) => Promise<string>;

export type DeviceBoard = {
  joined(board: RoomBoard | undefined): void;
  /** The board's link relay is ready: its room handlers are registered, so the board can be asked for its tools now. */
  linkReady(device: string, ask: BoardAsk): void;
};

type BoardToolSpec = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

type CallOutcome =
  | "ok"
  | "refused"
  | "not_in_room"
  | "timeout"
  | "left"
  | "unsupported"
  | "too_long"
  | "failed";

const textResult = (text: string, isError?: boolean) => ({
  output: [{ type: "text" as const, text }],
  ...(isError ? { isError: true } : {}),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRpcError(error: unknown): { code?: number; message: string } {
  const fields = isRecord(error) ? error : undefined;
  const code = typeof fields?.code === "number" ? fields.code : undefined;
  const message =
    error instanceof Error
      ? error.message
      : typeof fields?.message === "string"
        ? fields.message
        : String(error);
  return { ...(code === undefined ? {} : { code }), message };
}

function isValidSchema(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || value.type !== "object") return false;
  try {
    compile(value);
    return true;
  } catch {
    return false;
  }
}

function formatCallFailure(code: number | undefined, message: string): { outcome: CallOutcome; text: string } {
  if (code === RPC_APPLICATION_ERROR) return { outcome: "refused", text: `The board did not do it: ${message}` };
  if (code === RPC_RECIPIENT_NOT_FOUND) {
    return { outcome: "not_in_room", text: "The board is not in its room now (off or no network), so nothing was sent." };
  }
  if (code === RPC_CONNECTION_TIMEOUT || code === RPC_RESPONSE_TIMEOUT) {
    return { outcome: "timeout", text: "The board did not answer within 5 s. Whether it ran the call is not known." };
  }
  if (code === RPC_RECIPIENT_DISCONNECTED) {
    return { outcome: "left", text: "The board left its room before it answered. Whether it ran the call is not known." };
  }
  if (code === RPC_UNSUPPORTED_METHOD) return { outcome: "unsupported", text: "The board in the room now does not take tool calls." };
  if (code === RPC_REQUEST_TOO_LARGE) {
    return { outcome: "too_long", text: "Not sent: the call is over 15360 bytes, the most the room carries." };
  }
  return {
    outcome: "failed",
    text: `The call failed (${code ?? "no code"}: ${message}). Whether the board ran it is not known.`,
  };
}

export function createDeviceBoard(deps: DeviceBoardDeps): DeviceBoard {
  const sleep = deps.sleep ?? defaultSleep;
  const stage = createStageLog("channels/device/device-board.ts");

  let roomBoard: RoomBoard | undefined = undefined;
  let link: { device: string; ask: BoardAsk } | undefined = undefined;
  let lastInstalledKey = JSON.stringify([]);

  const logStage = (name: string, fields: Record<string, unknown>) => {
    try {
      stage(name, fields);
    } catch {
      // Observation never fails the board bridge path (E3).
    }
  };

  function parseToolsAnswer(raw: string): { refused: string } | { tools: BoardToolSpec[] } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { refused: "not_json" };
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.tools)) return { refused: "bad_shape" };
    if (parsed.tools.length > MAX_BOARD_TOOLS) return { refused: "too_many_tools" };

    const kept: BoardToolSpec[] = [];
    const seen = new Set<string>();
    for (const [index, entry] of parsed.tools.entries()) {
      const rawName = isRecord(entry) ? entry.name : undefined;
      const rawDesc = isRecord(entry) ? entry.description : undefined;
      const rawSchema = isRecord(entry) ? entry.inputSchema : undefined;
      if (
        typeof rawName === "string"
        && TOOL_NAME_REGEX.test(rawName)
        && !seen.has(rawName)
        && typeof rawDesc === "string"
        && rawDesc.length >= 1
        && rawDesc.length <= MAX_DESCRIPTION_CHARS
        && isValidSchema(rawSchema)
      ) {
        seen.add(rawName);
        kept.push({ name: rawName, description: rawDesc, inputSchema: rawSchema });
      } else {
        logStage(
          "board_tool_left_out",
          typeof rawName === "string" ? { index, name: rawName.slice(0, MAX_LOG_NAME_CHARS) } : { index },
        );
      }
    }
    return { tools: kept };
  }

  function buildTool(spec: BoardToolSpec): ToolRegistration {
    return defineTool({
      name: `board_${spec.name}`,
      description: spec.description,
      parameters: spec.inputSchema,
      replay: "unsafe",
      deferred: true,
      execute: async (input) => {
        const startedAt = performance.now();
        const logCall = (outcome: CallOutcome) =>
          logStage("board_call", { name: spec.name, outcome, ms: Math.round(performance.now() - startedAt) });

        const target = roomBoard;
        if (target === undefined) {
          logCall("not_in_room");
          return textResult("The board is not in its room now (off or no network), so nothing was sent.", true);
        }
        try {
          const answer = await target.rpc(CALL_RPC, JSON.stringify({ name: spec.name, arguments: input ?? {} }), RPC_TIMEOUT_MS);
          logCall("ok");
          return textResult(answer);
        } catch (error: unknown) {
          const { code, message } = readRpcError(error);
          const failure = formatCallFailure(code, message);
          logCall(failure.outcome);
          return textResult(failure.text, true);
        }
      },
    });
  }

  function installIfChanged(device: string, tools: BoardToolSpec[]): void {
    const key = JSON.stringify(tools);
    if (key === lastInstalledKey) return;
    try {
      deps.install(defineExtension({ name: BOARD_EXTENSION, tools: tools.map(buildTool) }));
      lastInstalledKey = key;
    } catch (error: unknown) {
      logStage("board_tools_install_failed", { device, message: errMessage(error) });
    }
  }

  async function fetchTools(current: { device: string; ask: BoardAsk }): Promise<void> {
    const { device, ask } = current;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const raw = await ask(TOOLS_RPC, "", RPC_TIMEOUT_MS);
        if (link !== current) return;
        const parsed = parseToolsAnswer(raw);
        if ("refused" in parsed) {
          logStage("board_tools_refused", { device, reason: parsed.refused });
          return;
        }
        logStage("board_tools", { device, count: parsed.tools.length });
        installIfChanged(device, parsed.tools);
        return;
      } catch (error: unknown) {
        if (link !== current) return;
        const { message } = readRpcError(error);
        const delay = RETRY_DELAYS_MS[attempt - 1];
        if (delay === undefined) {
          logStage("board_tools_failed", { device, tries: attempt, message });
          return;
        }
        await sleep(delay);
        if (link !== current) return;
      }
    }
  }

  return {
    joined(board: RoomBoard | undefined): void {
      roomBoard = board;
    },
    linkReady(device: string, ask: BoardAsk): void {
      const current = { device, ask };
      link = current;
      void fetchTools(current);
    },
  };
}
