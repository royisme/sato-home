// s-role-1: the `roles` section of the persisted config and the holder's role methods. A helper
// role takes any model id (r-money-5); at a switch only the allowlist refuses, and then the
// holder changes nothing.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, ROLE_NAMES } from "../src/config/schema";
import { loadConfig, saveConfig } from "../src/config/store";
import { createHealth } from "../src/ops/health";
import { startGateway } from "../src/channels/page/gateway";
import { DISTRIBUTION } from "../src/config/distribution";
import { FIXTURE_ROLES, modelRig } from "./model-fixture";

/** The rig's vision role (the switch tests); the schema tests read the distribution's own defaults. */
const VISION_MODEL = FIXTURE_ROLES.vision.model;
const VISION_ALLOWLIST = FIXTURE_ROLES.vision.allowlist;
const DEFAULT_VISION = DISTRIBUTION.defaults.vision;

const tempEnv = () => ({ HOMEAGENT_HOME: join(mkdtempSync(join(tmpdir(), "ha-roles-")), "home") });

describe("roles schema", () => {
  test("the defaults hold the vision role only", () => {
    expect(ROLE_NAMES).toEqual(["vision"]);
    expect(ConfigSchema.parse({}).roles).toEqual({ vision: DEFAULT_VISION });
  });
  test("a file without `roles` loads with the defaults", () => {
    const env = tempEnv();
    saveConfig({ task: { defaultModel: "magpie/group/deepseek-flash" } }, env);
    const { config: loaded, repaired } = loadConfig(env);
    expect(repaired).toBeUndefined();
    expect(loaded.roles).toEqual({ vision: DEFAULT_VISION });
  });
  test("saveConfig merges a role switch and keeps the allowlist", () => {
    const env = tempEnv();
    saveConfig({ roles: { vision: { model: "magpie/codex/gpt-6.1-terra" } } }, env);
    const { config: loaded } = loadConfig(env);
    expect(loaded.roles.vision.model).toBe("magpie/codex/gpt-6.1-terra");
    expect(loaded.roles.vision.allowlist).toEqual(DEFAULT_VISION.allowlist);
  });
});

describe("role switch", () => {
  test("an allowlisted id switches: saved once, audited once as the task model is", () => {
    const rig = modelRig();
    expect(rig.choice.roleModel("vision")).toBe(VISION_MODEL);
    expect(rig.choice.roleChoices("vision")).toEqual(VISION_ALLOWLIST);
    expect(rig.choice.setRoleModel("vision", "magpie/codex/gpt-6.1-terra")).toBe("switched");
    expect(rig.choice.roleModel("vision")).toBe("magpie/codex/gpt-6.1-terra");
    expect(rig.saved).toEqual([{ roles: { vision: { model: "magpie/codex/gpt-6.1-terra" } } }]);
    expect(rig.stages).toEqual(["model_switched"]);
    expect(rig.stageFields).toEqual([{ layer: "role:vision", from: VISION_MODEL, to: "magpie/codex/gpt-6.1-terra" }]);
    expect(rig.choice.setRoleModel("vision", "magpie/codex/gpt-6.1-terra")).toBe("same");
    expect(rig.saved).toHaveLength(1);
    expect(rig.stages).toHaveLength(1);
  });
  test("an id off the allowlist changes nothing: no save, no audit", () => {
    const rig = modelRig();
    expect(rig.choice.setRoleModel("vision", "openai/gpt-4o")).toBe("unknown");
    expect(rig.choice.setRoleModel("vision", "magpie/other")).toBe("unknown");
    expect(rig.choice.roleModel("vision")).toBe(VISION_MODEL);
    expect(rig.saved).toEqual([]);
    expect(rig.stages).toEqual([]);
  });
});

describe("role exposure", () => {
  test("the /healthz body carries the role models by name", async () => {
    const health = createHealth({ probes: [], roles: () => [{ name: "vision", model: VISION_MODEL }] });
    expect((await health.report()).roles).toEqual([{ name: "vision", model: VISION_MODEL }]);
    health.stop();
  });
  test("GET /api/config shows the role model and no key", async () => {
    const previous = process.env.HOMEAGENT_HOME;
    process.env.HOMEAGENT_HOME = tempEnv().HOMEAGENT_HOME;
    const gateway = startGateway({
      port: 0,
      createTurn: () => { throw new Error("no voice connection in roles test"); },
      state: async () => { throw new Error("no page state in roles test"); },
      onClientState: () => {}, onNotificationAck: () => {},
    });
    try {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/api/config`);
      expect(response.status).toBe(200);
      const body = JSON.stringify(await response.json());
      expect(body).toContain(`"model":"${DEFAULT_VISION.model}"`);
      for (const secret of ["TELEGRAM_BOT_TOKEN", "GEMINI_API_KEY", "FISH_AUDIO_API_KEY", "apiKey", "token"]) {
        expect(body).not.toContain(secret);
      }
      expect((await fetch(`http://127.0.0.1:${gateway.port}/api/config`, { method: "POST" })).status).toBe(404);
    } finally {
      gateway.stop();
      if (previous === undefined) delete process.env.HOMEAGENT_HOME;
      else process.env.HOMEAGENT_HOME = previous;
    }
  });
});
