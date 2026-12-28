// The browser preview guard (k-browser-1, architecture section 15.3): where a preview browser keeps its profile,
// which pages it may open, and which actions it may take. Pure checks; session.ts applies them on every call.
// Caller: browser/session.ts.
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/** A check that passed carries its value; a refusal says why, in words fit for the executor. */
export type PolicyResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/** A profile name: short, lower case, no dots or slashes, so it can never leave its folder. */
export const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** The folder under the run directory that holds every preview profile. */
export const PROFILES_DIR = "browser-profiles";

const refuse = <T>(reason: string): PolicyResult<T> => ({ ok: false, reason });

/** A folder that exists must be a real folder, never a symlink; one that does not exist is created 0o700. */
function ensureOwnDir(path: string): string | undefined {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return `${path} is a symlink`;
    if (!stat.isDirectory()) return `${path} is not a directory`;
  } catch {
    mkdirSync(path, { mode: 0o700 });
  }
  chmodSync(path, 0o700);
  return undefined;
}

/**
 * The isolated profile folder `<runDir>/browser-profiles/<profileName>`, created 0o700. It refuses a bad name, a
 * symlink at either level, and any real path outside the profiles folder, so the helper never gets the owner's
 * own Chrome, Safari or Firefox profile.
 */
export function resolveBrowserProfileDir(runDir: string, profileName: string): PolicyResult<string> {
  if (!PROFILE_NAME.test(profileName)) return refuse(`profile name "${profileName}" is not allowed`);
  const root = join(resolve(runDir), PROFILES_DIR);
  const dir = join(root, profileName);
  try {
    const rootProblem = ensureOwnDir(root);
    if (rootProblem) return refuse(rootProblem);
    const dirProblem = ensureOwnDir(dir);
    if (dirProblem) return refuse(dirProblem);
    const realRoot = realpathSync(root);
    const realDir = realpathSync(dir);
    if (!realDir.startsWith(realRoot + sep)) return refuse(`${dir} resolves outside ${root}`);
    return { ok: true, value: realDir };
  } catch (error) {
    return refuse(`profile folder failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Hosts of a development preview on this Mac (the WHATWG URL parser keeps IPv6 brackets). */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Cloud metadata endpoints: refused even when an allowlist names them. */
const METADATA_HOSTS = new Set(["169.254.169.254", "[fd00:ec2::254]"]);

/** The origin of an allowlist entry, or undefined when the entry is not an http or https URL. */
function originOf(entry: string): string | undefined {
  try {
    const url = new URL(entry);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the preview browser may open `rawUrl`: an http page on localhost, 127.0.0.1 or [::1], or a page of an
 * http/https origin the owner allowed. Every other scheme (file:, chrome:, about:, javascript:, data:, ...), the
 * cloud metadata addresses and every other host are refused. The value is the normalised URL.
 */
export function checkPreviewUrl(rawUrl: string, allowedOrigins: readonly string[]): PolicyResult<string> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return refuse(`"${rawUrl}" is not a URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return refuse(`scheme ${url.protocol} is not allowed`);
  if (url.username || url.password) return refuse("a URL with credentials is not allowed");
  const host = url.hostname.toLowerCase();
  if (METADATA_HOSTS.has(host) || host.startsWith("169.254.")) return refuse(`${host} is a cloud metadata address`);
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(host)) return { ok: true, value: url.href };
  const allowed = new Set(allowedOrigins.map(originOf).filter((o): o is string => o !== undefined));
  if (allowed.has(url.origin)) return { ok: true, value: url.href };
  return refuse(`${url.origin} is not a development preview or an origin the owner allowed`);
}

/** An action on a page, always aimed at a ref the latest snapshot showed. */
export type BrowserAction =
  | { kind: "click"; ref: string }
  | { kind: "fill"; ref: string; value: string }
  | { kind: "select"; ref: string; value: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether an action may run: its kind is click, fill or select, it names a `ref` from the latest observed
 * snapshot, and it carries no raw `x`/`y` coordinates (targets come from observation, never a guess).
 */
export function validateBrowserAction(action: unknown, knownRefs: ReadonlySet<string>): PolicyResult<BrowserAction> {
  if (!isRecord(action)) return refuse("an action is an object");
  if ("x" in action || "y" in action) return refuse("raw coordinates are not allowed; act on a ref from a snapshot");
  const { kind, ref, value } = action;
  if (kind !== "click" && kind !== "fill" && kind !== "select") return refuse(`action kind "${String(kind)}" is not allowed`);
  if (typeof ref !== "string" || ref === "") return refuse("an action needs a ref from the latest snapshot");
  if (!knownRefs.has(ref)) return refuse(`ref "${ref}" is not in the latest snapshot; take a snapshot first`);
  if (kind === "click") return { ok: true, value: { kind, ref } };
  if (typeof value !== "string") return refuse(`${kind} needs a string value`);
  return { ok: true, value: { kind, ref, value } };
}
