// Purpose: prove the agent can never turn on or loosen a Wave 4 capability through home_write (k-wave4wire-1).
import { expect, test } from "bun:test";
import { defaultConfig } from "../config/schema";
import { protectedConfigChange } from "./protected-config";

test("every Wave 4 section is off by default", () => {
  const config = defaultConfig();
  expect(config.desktop.enabled).toBe(false);
  expect(config.browser.enabled).toBe(false);
  expect(config.relay.enabled).toBe(false);
  expect(config.relay.mode).toBe("off");
  expect(config.discord.enabled).toBe(false);
  expect(config.ptc.enabled).toBe(false);
});

test("a change to desktop, browser, relay, discord or ptc is owner-only", () => {
  const before = defaultConfig();
  expect(protectedConfigChange(before, defaultConfig())).toBeUndefined();
  expect(protectedConfigChange(before, { ...before, desktop: { ...before.desktop, enabled: true } })).toBe("desktop");
  expect(protectedConfigChange(before, { ...before, desktop: { ...before.desktop, allowedApps: ["TextEdit"] } })).toBe("desktop");
  expect(protectedConfigChange(before, { ...before, browser: { ...before.browser, allowedOrigins: ["https://example.com"] } })).toBe("browser");
  expect(protectedConfigChange(before, { ...before, relay: { ...before.relay, mode: "server" } })).toBe("relay");
  expect(protectedConfigChange(before, { ...before, discord: { ...before.discord, allowDMs: true } })).toBe("discord");
  expect(protectedConfigChange(before, { ...before, ptc: { enabled: true } })).toBe("ptc");
});
