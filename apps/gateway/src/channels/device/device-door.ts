// The device door (k-devctl-1): the one way to run a registered device tool outside a controller
// turn. It holds no rule of its own — the tool's own code keeps its rules — and it never runs a
// tool of another channel (a `telegram_` tool: words for the owner come from a turn). Callers:
// `channels/device/device-channel.ts` (through the page server's `/device/` routes) and tests.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { RegistryReader, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { DEVICE_PREFIXES } from "../../controller/tool-list";
import type { Stage } from "../../ops/log";
import type { ChannelCard } from "../channel-tools";

/** One device tool as the door lists it for a probe or a script. */
export type DeviceDoorTool = { name: string; description: string; parameters: object };

/** The door: `list()` shows the card and the device tools; `call()` runs one by its name. */
export type DeviceDoor = {
  list(): { card: ChannelCard; tools: DeviceDoorTool[] };
  call(name: string, input: object): Promise<{ ok: boolean; text: string }>;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createDeviceDoor(deps: { registry: RegistryReader; card(): ChannelCard; onStage: Stage }): DeviceDoor {
  /** Read at each call, so a tool installed later is listed too. */
  const deviceTools = () =>
    deps.registry
      .snapshot()
      .tools()
      .map((entry) => entry.tool)
      .filter((tool) => DEVICE_PREFIXES.some((prefix) => tool.name.startsWith(prefix)));
  let calls = 0;
  return {
    list() {
      return {
        card: deps.card(),
        tools: deviceTools()
          .sort((a, b) => (a.name < b.name ? -1 : 1))
          .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
      };
    },
    async call(name, input) {
      const stage = (ok: boolean) => deps.onStage("device_door_call", { name, ok });
      const tool = deviceTools().find((candidate) => candidate.name === name);
      if (tool === undefined) {
        stage(false);
        return { ok: false, text: `No device tool "${name}".` };
      }
      // The same preparation and validation a turn gives the tool (`controller/tool-runtime.ts`).
      let args: unknown;
      try {
        const prepared = tool.prepareArguments === undefined ? input : tool.prepareArguments(input);
        args = validateToolArguments(tool, {
          type: "toolCall",
          id: `door:${calls + 1}`,
          name,
          arguments: prepared as ToolCall["arguments"],
        } satisfies ToolCall);
      } catch (error) {
        stage(false);
        return { ok: false, text: messageOf(error) };
      }
      calls += 1;
      try {
        const result = await tool.execute(
          args as object,
          { callId: `door:${calls}` } as Partial<ToolExecutionApi> as ToolExecutionApi,
          BACKGROUND_CONTEXT,
        );
        const text = (result.output ?? [])
          .filter((part): part is { type: "text"; text: string } => part.type === "text")
          .map((part) => part.text)
          .join("\n");
        const ok = result.isError !== true;
        stage(ok);
        return { ok, text };
      } catch (error) {
        stage(false);
        return { ok: false, text: messageOf(error) };
      }
    },
  };
}
