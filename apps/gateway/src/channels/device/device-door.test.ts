// Purpose: proves the device door lists and runs only registered device tools with validation and one stage line per call.

import { expect, test } from "bun:test";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { createDeviceDoor } from "./device-door";
import { createDeviceTools } from "./device-tools";
import type { DeviceSound } from "../voice/media-output";
import type { ChannelCard } from "../channel-tools";

const CARD: ChannelCard = { name: "Room audio board", state: "in its room", notes: [] };

/** A door over a real registry of the named fake tools; `ran` records each tool that ran. */
function doorOf(tools: ReturnType<typeof defineTool>[]) {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "test-door", tools }));
  const ran: string[] = [];
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  const door = createDeviceDoor({
    registry,
    card: () => CARD,
    onStage: (stage, fields) => stages.push({ stage, fields: fields ?? {} }),
  });
  return { registry, door, ran, stages };
}

test("list() shows the device tools only, sorted by name, and reads the registry at the call", () => {
  const tool = (name: string, run = false) =>
    defineTool({
      name,
      description: `${name} of the test`,
      parameters: obj({ ...(run ? { n: str() } : {}) }),
      execute: async () => ({ output: [{ type: "text" as const, text: `${name} ran` }] }),
    });
  const { registry, door } = doorOf([tool("telegram_x"), tool("device_y", true), tool("board_z"), tool("start_task")]);
  expect(door.list().tools.map((entry) => entry.name)).toEqual(["board_z", "device_y"]);
  expect(door.list().tools[0]).toEqual({ name: "board_z", description: "board_z of the test", parameters: { type: "object", properties: {}, additionalProperties: false } });
  registry.install(defineExtension({ name: "test-late", tools: [tool("board_w")] }));
  expect(door.list().tools.map((entry) => entry.name)).toEqual(["board_w", "board_z", "device_y"]);
});

test("a tool of another channel or the host is no device tool, and its code does not run", async () => {
  const ran: string[] = [];
  const tool = (name: string) =>
    defineTool({
      name,
      description: name,
      parameters: obj({}),
      execute: async () => {
        ran.push(name);
        return { output: [{ type: "text" as const, text: `${name} ran` }] };
      },
    });
  const { door, stages } = doorOf([tool("telegram_x"), tool("device_y"), tool("board_z"), tool("start_task")]);
  expect(await door.call("telegram_x", {})).toEqual({ ok: false, text: 'No device tool "telegram_x".' });
  expect(await door.call("start_task", {})).toEqual({ ok: false, text: 'No device tool "start_task".' });
  expect(ran).toEqual([]);
  expect(stages).toEqual([
    { stage: "device_door_call", fields: { name: "telegram_x", ok: false } },
    { stage: "device_door_call", fields: { name: "start_task", ok: false } },
  ]);
});

test("an input that fails the tool's form gives the validator's message and runs nothing", async () => {
  const { door, ran, stages } = doorOf([
    defineTool({
      name: "device_y",
      description: "y",
      parameters: obj({ n: str() }),
      execute: async () => {
        ran.push("device_y");
        return { output: [{ type: "text" as const, text: "ran" }] };
      },
    }),
  ]);
  const answer = await door.call("device_y", {});
  expect(answer.ok).toBe(false);
  expect(answer.text).toContain('Validation failed for tool "device_y"');
  expect(ran).toEqual([]);
  expect(stages).toEqual([{ stage: "device_door_call", fields: { name: "device_y", ok: false } }]);
});

test("a tool that throws gives ok false with the error's message, and one stage line per call", async () => {
  const { door, stages } = doorOf([
    defineTool({
      name: "board_z",
      description: "z",
      parameters: obj({}),
      execute: async () => {
        throw new Error("the board is gone");
      },
    }),
  ]);
  expect(await door.call("board_z", {})).toEqual({ ok: false, text: "the board is gone" });
  expect(stages).toEqual([{ stage: "device_door_call", fields: { name: "board_z", ok: false } }]);
});

test("a call of the real device tools runs the tool's own text: device_stop_audio", async () => {
  const registry = createRegistry();
  const sound: DeviceSound = {
    play: async () => ({ ok: true }),
    stop: () => undefined,
    current: () => undefined,
  };
  registry.install(defineExtension({ name: "test-real", tools: createDeviceTools(
    { set: () => false, validPhrase: () => true },
    { sound: () => sound, homeRoot: "/tmp" },
  ).tools() }));
  const door = createDeviceDoor({ registry, card: () => CARD, onStage: () => {} });
  expect(await door.call("device_stop_audio", {})).toEqual({ ok: true, text: "Nothing was playing." });
});
