// Purpose: Settings' read-only Capabilities section (k-webui-workdesk-1): the badges follow each capability's switch,
// helper and token, and the view renders on the server per state: loading, an error with Retry, and the five cards
// with their badges and safe facts, in en and zh, always with the owner-only note.
import { renderToString } from "@solidjs/web";
import { createComponent } from "solid-js";
import { describe, expect, it } from "vitest";
import { badgesOf, type CapabilitiesState, CapabilitiesView } from "../src/CapabilitiesPage";
import type { Capabilities } from "../src/workdeskApi";

const CAPS: Capabilities = {
  ptc: { enabled: true },
  desktop: { enabled: true, configured: false, allowedAppCount: 2, osPermissionsGranted: false },
  browser: { enabled: false, configured: true, profileName: "preview", allowedOriginCount: 1 },
  relay: { enabled: true, mode: "client", roomConfigured: true, tokenSet: false },
  discord: {
    enabled: true,
    tokenSet: true,
    allowDMs: true,
    allowedUserCount: 2,
    allowedGuildCount: 1,
    allowedChannelCount: 0,
  },
};
const noop = () => {};
const render = (state: CapabilitiesState, locale: "en" | "zh" = "en") =>
  renderToString(() => createComponent(CapabilitiesView, { locale, state, onRetry: noop, onReload: noop }));

describe("badges", () => {
  it("are off, needs helper, needs token or enabled", () => {
    expect(badgesOf(CAPS)).toEqual({
      ptc: "enabled",
      desktop: "needsHelper",
      browser: "off",
      relay: "needsToken",
      discord: "enabled",
    });
    expect(badgesOf({ ...CAPS, relay: { ...CAPS.relay, mode: "off", tokenSet: true } }).relay).toBe("off");
    expect(badgesOf({ ...CAPS, ptc: { enabled: false } }).ptc).toBe("off");
  });
});

describe("view", () => {
  it("loading shows a status and the note, and no cards", () => {
    const html = render({ kind: "loading" });
    expect(html).toContain("Reading capabilities…");
    expect(html).toContain("~/.homeagent/config.json");
    expect(html).not.toContain("caps-card");
  });
  it("an error shows the reason and Retry, and expired shows Reload", () => {
    const html = render({ kind: "error", reason: "boom" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("boom");
    expect(html).toContain("Retry");
    const expired = render({ kind: "expired" });
    expect(expired).toContain("Session expired. Reload to reconnect.");
    expect(expired).toContain("Reload");
    expect(expired).not.toContain("Retry");
  });
  it("ready shows five cards with their badges and facts", () => {
    const html = render({ kind: "ready", capabilities: CAPS });
    expect(html.match(/class="caps-card"/g)?.length).toBe(5);
    for (const word of ["Enabled", "Off", "Needs token", "Needs helper", "Profile: preview", "Mode: client"]) {
      expect(html).toContain(word);
    }
    expect(html).toContain("Allowed apps: 2");
    const zh = render({ kind: "ready", capabilities: CAPS }, "zh");
    for (const word of ["已启用", "关闭", "缺少令牌", "缺少助手程序"]) expect(zh).toContain(word);
  });
});
