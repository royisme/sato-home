// The desktop target policy (section 15.3): forbidden targets with no bypass, an app-by-app
// allowlist, observed element references for input, and OS permissions granted by hand only.

/** Bundle id families that are never a desktop target; an id matches itself or any id below it. */
export const FORBIDDEN_BUNDLE_IDS: readonly string[] = Object.freeze([
  "com.1password",
  "com.agilebits",
  "com.bitwarden",
  "org.keepassxc",
  "com.dashlane",
  "com.apple.keychainaccess",
  "com.apple.Passwords",
  "com.apple.systempreferences",
  "com.apple.SecurityAgent",
  "com.apple.LocalAuthentication.UIAgent",
  "com.ledger.live",
  "io.exodus.Exodus",
  "io.trezor.TrezorSuite",
]);

/** App names that are never a desktop target; a name matches when it contains one, in any case. */
export const FORBIDDEN_APP_NAMES: readonly string[] = Object.freeze([
  "1Password",
  "Bitwarden",
  "KeePassXC",
  "Dashlane",
  "Keychain Access",
  "Passwords",
  "System Settings",
  "System Preferences",
  "SecurityAgent",
  "Ledger Live",
  "Exodus",
  "Trezor Suite",
  "Electrum",
  "Wallet",
]);

/** Window titles that mark a credential, security or wallet dialog in any app. */
export const FORBIDDEN_TITLE_PATTERNS: readonly RegExp[] = Object.freeze([
  /password/i,
  /passcode/i,
  /passphrase/i,
  /keychain/i,
  /credential/i,
  /wallet/i,
  /seed phrase/i,
  /recovery key/i,
  /privacy (&|and) security/i,
  /security (&|and) privacy/i,
]);

/** What a desktop request aims at, as the helper reports a window. */
export type DesktopTarget = { app: string; bundleId?: string; title?: string };

/** A refusal reason, or `undefined` when the check passes. */
export type Refusal = string | undefined;

const lower = (s: string) => s.toLowerCase();

/** Whether a target is forbidden, whatever the allowlist says. */
export function forbiddenReason(target: DesktopTarget): Refusal {
  const id = target.bundleId ? lower(target.bundleId) : undefined;
  if (id && FORBIDDEN_BUNDLE_IDS.some((b) => id === lower(b) || id.startsWith(`${lower(b)}.`))) {
    return `forbidden target: bundle ${target.bundleId}`;
  }
  const app = lower(target.app);
  if (FORBIDDEN_APP_NAMES.some((name) => app.includes(lower(name)))) return `forbidden target: app ${target.app}`;
  const title = target.title ?? "";
  if (FORBIDDEN_TITLE_PATTERNS.some((re) => re.test(title))) return "forbidden target: credential or security dialog";
  return undefined;
}

/** Forbidden first, then the owner's allowlist by app name or bundle id. */
export function checkTarget(target: DesktopTarget, allowedApps: ReadonlySet<string>): Refusal {
  const forbidden = forbiddenReason(target);
  if (forbidden) return forbidden;
  const allowed = [...allowedApps].map(lower);
  const named = allowed.includes(lower(target.app)) || (target.bundleId !== undefined && allowed.includes(lower(target.bundleId)));
  return named ? undefined : `app not accepted by the owner: ${target.app}`;
}

const BYPASS_KEYS = new Set(["forceforbidden", "bypassforbidden"]);

/** A request that carries any bypass parameter, at any depth, is refused outright; no bypass path exists. */
export function bypassReason(request: unknown, depth = 0): Refusal {
  if (depth > 8 || request === null || typeof request !== "object") return undefined;
  for (const [key, value] of Object.entries(request)) {
    const k = lower(key).replace(/[_-]/g, "");
    if (BYPASS_KEYS.has(k) || (k === "force" && value === true)) return `bypass parameter refused: ${key}`;
    const inner = bypassReason(value, depth + 1);
    if (inner) return inner;
  }
  return undefined;
}

/** The input actions; each needs an element reference from the latest observed tree. */
export const INPUT_ACTIONS: readonly string[] = Object.freeze(["click", "type", "press"]);

/** An input action names an observed element; raw coordinates are never accepted. */
export function elementRefReason(
  request: { action: string; elementRef?: string; x?: unknown; y?: unknown },
  observedRefs: ReadonlySet<string> | undefined,
): Refusal {
  if (!INPUT_ACTIONS.includes(request.action)) return `unknown desktop action: ${request.action}`;
  if (request.x !== undefined || request.y !== undefined) return "raw coordinates refused: target an observed elementRef";
  if (!request.elementRef) return "elementRef required: observe the tree first";
  if (!observedRefs?.has(request.elementRef)) return "elementRef not in the latest observed tree";
  return undefined;
}

/** Where a permission grant came from; only the owner's own hand counts. */
export type GrantSource = "manual" | "spoken_yes";

/** The OS permission state (Accessibility, Screen Recording), set by hand only. */
export type OsPermissions = {
  readonly granted: boolean;
  grantOsPermissions(source: GrantSource): Refusal;
  revoke(): void;
};

export function createOsPermissions(granted = false): OsPermissions {
  let state = granted;
  return {
    get granted() {
      return state;
    },
    grantOsPermissions(source) {
      if (source !== "manual") return "OS permissions are granted by hand, never by a spoken yes";
      state = true;
      return undefined;
    },
    revoke() {
      state = false;
    },
  };
}
