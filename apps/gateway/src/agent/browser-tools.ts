// The controlled browser preview tools (k-browsertools-1): six deferred controller tools over the Wave 4 browser
// preview session (browser/session.ts). Every page passes the preview policy (again after a redirect), every action
// names a ref from the latest snapshot (never raw coordinates), and every text the helper returns is scrubbed (K12).
// Nothing spawns while browser.enabled is off or no helperCommand is set; only browser_navigate may start a session.
// Caller: wiring/tasks.ts installs the tools; wiring/extensions.ts builds the host.
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { PolicyResult } from "../browser/policy";
import { BrowserSession, type DomNode } from "../browser/session";
import type { AppConfig } from "../config/schema";

export const BROWSER_TOOL_NAMES = [
  "browser_navigate", "browser_snapshot", "browser_act", "browser_screenshot", "browser_logs", "browser_close",
] as const;

/** The live browser preview the tools drive. */
export type BrowserToolHost = {
  /** The open session, or a new one when the browser is enabled and configured; a refusal otherwise, spawning nothing. */
  session(): Promise<PolicyResult<BrowserSession>>;
  /** Closes the open session; true when one was open. */
  close(): Promise<boolean>;
  /** The open session, never starting one. */
  active(): BrowserSession | undefined;
};

export type BrowserToolHostOptions = {
  /** The owner's browser settings now (D3). */
  settings: () => AppConfig["browser"];
  /** The agent home; the isolated profiles live under it. */
  runDir: string;
  /** Secret values the session scrubs. */
  envValues: () => readonly string[];
  /** A session the gateway already started. */
  initial?: BrowserSession;
  callTimeoutMs?: number;
};

export const BROWSER_DISABLED = "Browser preview is not enabled (set browser.enabled and browser.helperCommand in config.json).";
const NO_SESSION = "No browser session is open; call browser_navigate first.";
const SNAPSHOT_LIMIT = 200;
const LOGS_LIMIT = 50;
const LOGS_CHARS = 12_000;
const NODE_TEXT_CHARS = 160;

/** The host over one session at a time: closing frees it, and the next navigate starts a fresh one if still enabled. */
export function createBrowserToolHost(options: BrowserToolHostOptions): BrowserToolHost {
  let current = options.initial;
  const enabled = (): boolean => {
    const browser = options.settings();
    return browser.enabled && browser.helperCommand.length > 0;
  };
  return {
    async session() {
      if (!enabled()) return { ok: false, reason: BROWSER_DISABLED };
      if (current) return { ok: true, value: current };
      const browser = options.settings();
      const started = BrowserSession.start({
        runDir: options.runDir, profileName: browser.profileName, helperCommand: browser.helperCommand,
        allowedOrigins: browser.allowedOrigins, secretValues: options.envValues(),
        ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
      });
      if (started.ok) current = started.value;
      return started;
    },
    async close() {
      const open = current;
      if (!open) return false;
      current = undefined;
      await open.close();
      return true;
    },
    active: () => (enabled() ? current : undefined),
  };
}

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
const refusal = (value: string) => ({ isError: true as const, output: [{ type: "text" as const, text: value }] });
const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** One element per line: `[ref] role "name"`, with its clipped text when it has any. */
export function formatNodes(nodes: readonly DomNode[], limit: number): string {
  if (nodes.length === 0) return "The page shows no elements with a ref.";
  const lines = nodes.slice(0, limit).map((node) => {
    const line = `[${node.ref}] ${node.role} "${node.name}"`;
    const body = node.text?.trim() ?? "";
    return body === "" ? line : `${line} — ${clip(body, NODE_TEXT_CHARS)}`;
  });
  if (nodes.length > limit) lines.push(`[... ${nodes.length - limit} more elements]`);
  return lines.join("\n");
}

export function createBrowserTools(host: () => BrowserToolHost | undefined): readonly ToolRegistration[] {
  /** The open session for an observing tool, or the refusal to return. */
  const open = (): { session: BrowserSession } | { refused: ReturnType<typeof refusal> } => {
    const live = host();
    if (!live) return { refused: refusal(BROWSER_DISABLED) };
    const session = live.active();
    return session ? { session } : { refused: refusal(NO_SESSION) };
  };

  const navigate = defineTool({
    name: "browser_navigate",
    description:
      "Open a page in the isolated browser preview: an http page on localhost, 127.0.0.1 or [::1], or an origin the owner allowed in browser.allowedOrigins. Other schemes, hosts and redirects to them are refused. Starts the preview browser when none is open. Call browser_snapshot next to see the page's elements.",
    parameters: obj({ url: str({ minLength: 1 }) }),
    replay: "unsafe",
    deferred: true,
    execute: async (args) => {
      const live = host();
      if (!live) return refusal(BROWSER_DISABLED);
      const started = await live.session();
      if (!started.ok) return refusal(started.reason);
      const nav = await started.value.navigate(args.url);
      if (!nav.ok) return refusal(`refused: ${nav.reason}`);
      return text(`Navigated to ${nav.value.url} (title: ${nav.value.title}). Call browser_snapshot to observe page elements.`);
    },
  });

  const snapshot = defineTool({
    name: "browser_snapshot",
    description:
      "List the elements of the open preview page as [ref] role \"name\" lines. An action may target only a ref from the latest snapshot.",
    parameters: obj({ limit: opt(int({ minimum: 1, maximum: 500 })) }),
    replay: "safe",
    deferred: true,
    execute: async (args) => {
      const got = open();
      if ("refused" in got) return got.refused;
      const snap = await got.session.snapshot();
      if (!snap.ok) return refusal(`refused: ${snap.reason}`);
      return text(formatNodes(snap.value.nodes, args.limit ?? SNAPSHOT_LIMIT));
    },
  });

  const act = defineTool({
    name: "browser_act",
    description:
      "Click, fill or select one element of the open preview page, named by a ref from the latest browser_snapshot (no coordinates). fill and select need a value. The refs are spent afterwards: take a new snapshot before the next action.",
    parameters: obj({ kind: oneOf(["click", "fill", "select"] as const), ref: str({ minLength: 1 }), value: opt(str()) }),
    replay: "unsafe",
    deferred: true,
    execute: async (args) => {
      const got = open();
      if ("refused" in got) return got.refused;
      const done = await got.session.act({ kind: args.kind, ref: args.ref, ...(args.value === undefined ? {} : { value: args.value }) });
      if (!done.ok) return refusal(`refused: ${done.reason}`);
      return text(`Performed ${args.kind} on ${args.ref}. Call browser_snapshot before the next action.`);
    },
  });

  const screenshot = defineTool({
    name: "browser_screenshot",
    description: "Capture a PNG screenshot of the open preview page.",
    parameters: obj({}),
    replay: "safe",
    deferred: true,
    execute: async () => {
      const got = open();
      if ("refused" in got) return got.refused;
      const shot = await got.session.screenshot();
      if (!shot.ok) return refusal(`refused: ${shot.reason}`);
      return {
        output: [
          { type: "image" as const, data: shot.value.base64, mimeType: shot.value.mime },
          { type: "text" as const, text: "Captured PNG screenshot." },
        ],
      };
    },
  });

  const logs = defineTool({
    name: "browser_logs",
    description: "Read the newest console lines of the open preview page, secrets scrubbed.",
    parameters: obj({ limit: opt(int({ minimum: 1, maximum: 200 })) }),
    replay: "safe",
    deferred: true,
    execute: async (args) => {
      const got = open();
      if ("refused" in got) return got.refused;
      const entries = await got.session.consoleLogs();
      if (!entries.ok) return refusal(`refused: ${entries.reason}`);
      if (entries.value.length === 0) return text("No console logs.");
      const lines = entries.value.slice(-(args.limit ?? LOGS_LIMIT)).map((entry) => `[${entry.level}] ${entry.text}`);
      return text(clip(lines.join("\n"), LOGS_CHARS));
    },
  });

  const close = defineTool({
    name: "browser_close",
    description: "Close the preview browser. A later browser_navigate starts a fresh one.",
    parameters: obj({}),
    replay: "safe",
    deferred: true,
    execute: async () => {
      const live = host();
      if (!live) return refusal(BROWSER_DISABLED);
      return text((await live.close()) ? "Browser session closed." : "No browser session was open.");
    },
  });

  return [navigate, snapshot, act, screenshot, logs, close];
}
