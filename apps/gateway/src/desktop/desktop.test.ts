// Purpose: prove the desktop guard (k-desktop-1, section 15.3) over a real helper subprocess speaking stdio JSON-RPC.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHelperClient, type HelperClient } from "./helper-client.ts";
import { createDesktopLease, type DesktopLease } from "./lease.ts";
import { createOsPermissions, forbiddenReason, type OsPermissions } from "./policy.ts";

const FAKE = join(import.meta.dir, "fake-helper.ts");
const TEXTEDIT = { app: "TextEdit", bundleId: "com.apple.TextEdit", title: "Untitled" };

let dir = "";
let client: HelperClient | undefined;

type Setup = { client: HelperClient; lease: DesktopLease; permissions: OsPermissions; acts: () => number; clock: { t: number } };

function setup(opts: { allowed?: string[]; granted?: boolean } = {}): Setup {
  dir = mkdtempSync(join(tmpdir(), "desktop-test-"));
  const log = join(dir, "acts.ndjson");
  const clock = { t: 1_000 };
  const lease = createDesktopLease({ ownerPauseMs: 30_000, now: () => clock.t });
  const permissions = createOsPermissions(opts.granted ?? true);
  client = createHelperClient({
    command: [process.execPath, FAKE, log],
    lease,
    permissions,
    allowedApps: new Set(opts.allowed ?? ["TextEdit", "1Password", "Keychain Access", "System Settings"]),
    envValues: [],
  });
  const acts = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
  return { client, lease, permissions, acts, clock };
}

afterEach(async () => {
  await client?.close();
  client = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("desktop guard", () => {
  test("(a) a second holder is refused at once, never queued", async () => {
    const { client, lease } = setup();
    expect(lease.acquire("task-1")).toBeUndefined();
    expect(lease.acquire("task-2")).toContain("refused, not queued");
    const second = await client.listWindows("task-2");
    expect(second.ok).toBe(false);
    lease.release("task-1");
    // Released: nothing was waiting, task-2 must ask again itself.
    expect(lease.holderId).toBeUndefined();
    expect(lease.acquire("task-2")).toBeUndefined();
  });

  test("(b) forbidden targets are refused even when allowed or forced", async () => {
    const { client, lease, acts } = setup();
    lease.acquire("t");
    const targets = [
      { app: "1Password", bundleId: "com.1password.1password" },
      { app: "Keychain Access", bundleId: "com.apple.keychainaccess" },
      { app: "System Settings", bundleId: "com.apple.systempreferences" },
      { app: "TextEdit", title: "Enter your password" },
    ];
    for (const target of targets) {
      const tree = await client.observeTree("t", target);
      expect(tree.ok).toBe(false);
      const forced = await client.act("t", { ...target, action: "click", elementRef: "e1", force_forbidden: true } as never);
      expect(forced).toEqual({ ok: false, reason: "bypass parameter refused: force_forbidden" });
      const nested = await client.act("t", { ...target, action: "click", elementRef: "e1", options: { force: true } } as never);
      expect(nested.ok).toBe(false);
    }
    // A bypass flag is refused on an otherwise allowed target too.
    await client.observeTree("t", TEXTEDIT);
    const bypass = await client.act("t", { ...TEXTEDIT, action: "click", elementRef: "e1", bypassForbidden: true } as never);
    expect(bypass.ok).toBe(false);
    expect(acts()).toBe(0);
    // The window list never names a forbidden window.
    const windows = await client.listWindows("t");
    expect(windows.ok && windows.value.map((w) => w.app)).toEqual(["TextEdit"]);
    expect(forbiddenReason({ app: "Bitwarden" })).toBeDefined();
  });

  test("(c) an unapproved app is refused; an approved app acts on an observed elementRef", async () => {
    const { client, lease, acts } = setup({ allowed: ["com.apple.TextEdit"] });
    lease.acquire("t");
    const notes = await client.observeTree("t", { app: "Notes", bundleId: "com.apple.Notes" });
    expect(notes).toEqual({ ok: false, reason: "app not accepted by the owner: Notes" });
    const tree = await client.observeTree("t", TEXTEDIT);
    expect(tree.ok).toBe(true);
    // The helper's secret-looking text is scrubbed on the way back.
    expect(JSON.stringify(tree)).not.toContain("sk-abcdefghijklmnopqrstuv"); // secret-scan: allow
    expect(JSON.stringify(tree)).toContain("[secret]");
    const done = await client.act("t", { ...TEXTEDIT, action: "click", elementRef: "e1" });
    expect(done).toEqual({ ok: true, value: { done: true, action: "click", elementRef: "e1" } });
    const stale = await client.act("t", { ...TEXTEDIT, action: "click", elementRef: "e99" });
    expect(stale.ok).toBe(false);
    expect(acts()).toBe(1);
  });

  test("(d) guessed raw coordinates are refused", async () => {
    const { client, lease, acts } = setup();
    lease.acquire("t");
    await client.observeTree("t", TEXTEDIT);
    const raw = await client.act("t", { ...TEXTEDIT, action: "click", x: 100, y: 200 });
    expect(raw.ok).toBe(false);
    const noRef = await client.act("t", { ...TEXTEDIT, action: "type", text: "hi" });
    expect(noRef.ok).toBe(false);
    expect(acts()).toBe(0);
  });

  test("(e) owner input pauses at once and refuses actions until the cooldown passes", async () => {
    const { client, lease, clock, acts } = setup();
    lease.acquire("t");
    await client.observeTree("t", TEXTEDIT);
    lease.onOwnerInput();
    const during = await client.act("t", { ...TEXTEDIT, action: "click", elementRef: "e1" });
    expect(during.ok).toBe(false);
    clock.t += 29_999;
    expect(lease.acquire("t")).toContain("paused");
    clock.t += 1;
    expect(lease.acquire("t")).toBeUndefined();
    const after = await client.act("t", { ...TEXTEDIT, action: "click", elementRef: "e1" });
    expect(after.ok).toBe(true);
    expect(acts()).toBe(1);
  });

  test("(f) a bare stop freezes automation and asks for confirmation", async () => {
    const { client, lease, acts } = setup();
    lease.acquire("t");
    await client.observeTree("t", TEXTEDIT);
    const fact = lease.freezeByStop();
    expect(fact).toMatchObject({ status: "needs_owner_confirmation", frozen: true, holderId: "t" });
    const frozen = await client.act("t", { ...TEXTEDIT, action: "click", elementRef: "e1" });
    expect(frozen.ok).toBe(false);
    expect(lease.acquire("other")).toContain("frozen");
    lease.clearFreeze();
    const resumed = await client.act("t", { ...TEXTEDIT, action: "click", elementRef: "e1" });
    expect(resumed.ok).toBe(true);
    expect(acts()).toBe(1);
  });

  test("(g) missing manual OS permissions refuse every action; a spoken yes does not grant them", async () => {
    const { client, lease, permissions, acts } = setup({ granted: false });
    lease.acquire("t");
    for (const result of [
      await client.listWindows("t"),
      await client.observeTree("t", TEXTEDIT),
      await client.screenshot("t", TEXTEDIT),
      await client.act("t", { ...TEXTEDIT, action: "click", elementRef: "e1" }),
    ]) {
      expect(result).toEqual({ ok: false, reason: "OS permissions not granted by hand" });
    }
    expect(permissions.grantOsPermissions("spoken_yes")).toBeDefined();
    expect(permissions.granted).toBe(false);
    expect(permissions.grantOsPermissions("manual")).toBeUndefined();
    const shot = await client.screenshot("t", TEXTEDIT);
    expect(shot).toEqual({ ok: true, value: { path: "/tmp/fake-desktop-shot.png" } });
    expect(acts()).toBe(0);
  });
});
