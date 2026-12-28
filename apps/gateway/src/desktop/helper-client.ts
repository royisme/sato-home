// The client of the dedicated desktop helper: newline-delimited JSON-RPC over the helper's stdio.
// Every method is guarded here, before the helper sees it: OS permissions, the lease, the target
// policy and observed element references; every returned string is scrubbed of secrets (K12).
import { scrubSecrets } from "../agent/memory.ts";
import { DesktopRefused, type DesktopLease } from "./lease.ts";
import {
  bypassReason,
  checkTarget,
  elementRefReason,
  forbiddenReason,
  type DesktopTarget,
  type OsPermissions,
} from "./policy.ts";

/** A guarded call either ran on the helper or was refused with a reason. */
export type Guarded<T> = { ok: true; value: T } | { ok: false; reason: string };

export type DesktopWindow = DesktopTarget & { id?: string };
export type TreeNode = { ref: string; role?: string; name?: string };
export type ActRequest = DesktopTarget & {
  action: string;
  elementRef?: string;
  text?: string;
  key?: string;
  x?: unknown;
  y?: unknown;
};

export type HelperClient = {
  listWindows(holderId: string): Promise<Guarded<DesktopWindow[]>>;
  observeTree(holderId: string, target: DesktopTarget): Promise<Guarded<TreeNode[]>>;
  screenshot(holderId: string, target: DesktopTarget): Promise<Guarded<{ path: string }>>;
  act(holderId: string, request: ActRequest): Promise<Guarded<unknown>>;
  close(): Promise<void>;
};

export type HelperOptions = {
  /** The helper's argv, for example `["/path/to/desktop-helper"]`. */
  command: string[];
  lease: DesktopLease;
  permissions: OsPermissions;
  allowedApps: ReadonlySet<string>;
  timeoutMs?: number;
  /** Secret values to scrub; the default is the configured keys (memory.ts). */
  envValues?: readonly string[];
};

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

const targetKey = (t: DesktopTarget) => (t.bundleId ?? t.app).toLowerCase();

export function createHelperClient(options: HelperOptions): HelperClient {
  const { lease, permissions, allowedApps } = options;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const proc = Bun.spawn(options.command, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const pending = new Map<number, Pending>();
  const snapshots = new Map<string, Set<string>>();
  let nextId = 1;
  let closed = false;

  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") return scrubSecrets(value, options.envValues);
    if (Array.isArray(value)) return value.map(scrub);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
    }
    return value;
  };

  const failAll = (why: string) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
      pending.delete(id);
    }
  };

  const onLine = (line: string) => {
    if (!line.trim()) return;
    let msg: { id?: unknown; result?: unknown; error?: { message?: unknown } };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(String(msg.error.message ?? "helper error")));
    else p.resolve(msg.result);
  };

  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        onLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    }
    failAll("desktop helper exited");
  })();

  const call = (method: string, params: unknown): Promise<unknown> => {
    if (closed) return Promise.reject(new Error("desktop helper closed"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`desktop helper timed out on ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      proc.stdin.flush();
    });
  };

  /** The checks every method shares: permissions, then the lease. */
  const gate = (holderId: string): string | undefined => {
    if (!permissions.granted) return "OS permissions not granted by hand";
    try {
      lease.assertCanAct(holderId);
    } catch (e) {
      if (e instanceof DesktopRefused) return e.message;
      throw e;
    }
    return undefined;
  };

  const run = async <T>(refusal: string | undefined, work: () => Promise<T>): Promise<Guarded<T>> => {
    if (refusal) return { ok: false, reason: refusal };
    try {
      return { ok: true, value: await work() };
    } catch (e) {
      return { ok: false, reason: String(scrub(e instanceof Error ? e.message : String(e))) };
    }
  };

  const asArray = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object") : [];

  return {
    listWindows(holderId) {
      return run(gate(holderId), async () => {
        const windows = asArray(await call("list_windows", {})).map((w) => ({
          id: typeof w.id === "string" ? w.id : undefined,
          app: String(w.app ?? ""),
          bundleId: typeof w.bundleId === "string" ? w.bundleId : undefined,
          title: typeof w.title === "string" ? w.title : undefined,
        }));
        // A forbidden window is not even named to the executor.
        return windows.filter((w) => !forbiddenReason(w)).map((w) => scrub(w) as DesktopWindow);
      });
    },
    observeTree(holderId, target) {
      return run(gate(holderId) ?? bypassReason(target) ?? checkTarget(target, allowedApps), async () => {
        const nodes = asArray(await call("observe_tree", target))
          .filter((n) => typeof n.ref === "string")
          .map((n) => ({ ref: String(n.ref), role: n.role === undefined ? undefined : String(n.role), name: n.name === undefined ? undefined : String(n.name) }));
        snapshots.set(targetKey(target), new Set(nodes.map((n) => n.ref)));
        return nodes.map((n) => scrub(n) as TreeNode);
      });
    },
    screenshot(holderId, target) {
      return run(gate(holderId) ?? bypassReason(target) ?? checkTarget(target, allowedApps), async () => {
        const out = (await call("screenshot", target)) as { path?: unknown } | null;
        return { path: String(scrub(String(out?.path ?? ""))) };
      });
    },
    act(holderId, request) {
      // A bypass parameter is refused before anything else, whatever the other state.
      const refusal =
        bypassReason(request) ??
        gate(holderId) ??
        checkTarget(request, allowedApps) ??
        elementRefReason(request, snapshots.get(targetKey(request)));
      return run(refusal, async () => {
        const { app, bundleId, title, action, elementRef, text, key } = request;
        return scrub(await call("act", { app, bundleId, title, action, elementRef, text, key }));
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      failAll("desktop helper closed");
      try {
        proc.stdin.end();
      } catch {
        // The pipe may already be gone with the process.
      }
      proc.kill();
      await proc.exited;
    },
  };
}
