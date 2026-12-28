// The browser preview session (k-browser-1, section 15.3): a JSON-RPC client over stdio that drives a browser helper
// running on its own isolated profile. Every page it opens passes checkPreviewUrl (again after a redirect), every
// action passes validateBrowserAction against the latest snapshot, and every text it returns is scrubbed (K12).
// Caller: the executor's browser tools (later); browser.test.ts.
import { scrubSecrets } from "../agent/memory";
import { type BrowserAction, checkPreviewUrl, type PolicyResult, resolveBrowserProfileDir, validateBrowserAction } from "./policy";

/** One element the helper observed; `ref` is the only handle an action may use. */
export type DomNode = { ref: string; role: string; name: string; text?: string };
export type ConsoleEntry = { level: string; text: string };
export type Screenshot = { mime: "image/png"; base64: string };

export type BrowserSessionOptions = {
  runDir: string;
  profileName: string;
  /** The helper's command line; the session appends `--user-data-dir <isolated profile>`. */
  helperCommand: readonly string[];
  /** http/https origins the owner allowed besides local development previews. */
  allowedOrigins: readonly string[];
  /** Secret values to scrub besides the patterns; defaults to the configured keys. */
  secretValues?: readonly string[];
  /** How long one helper call may take, in ms. */
  callTimeoutMs?: number;
};

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const refuse = <T>(reason: string): PolicyResult<T> => ({ ok: false, reason });

export class BrowserSession {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private knownRefs = new Set<string>();
  /** False until a navigate passed the policy, and again after a page landed somewhere refused. */
  private onAllowedPage = false;
  private closed = false;

  private constructor(
    private readonly proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">>,
    readonly profileDir: string,
    private readonly options: BrowserSessionOptions,
  ) {
    void this.readLoop();
  }

  /** Starts the helper on the isolated profile, or says why it may not start. */
  static start(options: BrowserSessionOptions): PolicyResult<BrowserSession> {
    if (options.helperCommand.length === 0) return refuse("no browser helper command");
    const dir = resolveBrowserProfileDir(options.runDir, options.profileName);
    if (!dir.ok) return dir;
    const proc = Bun.spawn([...options.helperCommand, "--user-data-dir", dir.value], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    return { ok: true, value: new BrowserSession(proc, dir.value, options) };
  }

  private scrub(text: string): string {
    return this.options.secretValues ? scrubSecrets(text, this.options.secretValues) : scrubSecrets(text);
  }

  private async readLoop(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of this.proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        this.onLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    this.failAll("the browser helper exited");
  }

  private onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(message) || typeof message.id !== "number") return;
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (isRecord(message.error)) waiting.reject(new Error(this.scrub(String(message.error.message ?? "helper error"))));
    else waiting.resolve(message.result);
  }

  private failAll(reason: string): void {
    for (const [id, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("the browser session is closed"));
    const id = this.nextId++;
    const timeoutMs = this.options.callTimeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`browser helper did not answer ${method} in ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      void this.proc.stdin.flush();
    });
  }

  /** A helper call whose failure becomes a refusal with a scrubbed reason. */
  private async safeCall(method: string, params?: Record<string, unknown>): Promise<PolicyResult<unknown>> {
    try {
      return { ok: true, value: await this.call(method, params) };
    } catch (error) {
      return refuse(this.scrub(error instanceof Error ? error.message : String(error)));
    }
  }

  /** A URL the helper reports the page is on now; a refused one leaves the page unusable until the next navigate. */
  private checkLanded(result: unknown): PolicyResult<string | undefined> {
    const url = isRecord(result) && typeof result.url === "string" ? result.url : undefined;
    if (url === undefined) return { ok: true, value: undefined };
    const check = checkPreviewUrl(url, this.options.allowedOrigins);
    if (check.ok) return check;
    this.onAllowedPage = false;
    this.knownRefs = new Set();
    return refuse(`the page went to a refused address: ${this.scrub(check.reason)}`);
  }

  private needAllowedPage(): PolicyResult<true> {
    return this.onAllowedPage ? { ok: true, value: true } : refuse("no allowed page is open; navigate to a preview first");
  }

  /** Opens a page after the policy check, and checks again where it landed after redirects. */
  async navigate(rawUrl: string): Promise<PolicyResult<{ url: string; title: string }>> {
    const check = checkPreviewUrl(rawUrl, this.options.allowedOrigins);
    if (!check.ok) return check;
    this.knownRefs = new Set();
    this.onAllowedPage = false;
    const result = await this.safeCall("navigate", { url: check.value });
    if (!result.ok) return result;
    const landed = this.checkLanded(result.value);
    if (!landed.ok) return landed;
    this.onAllowedPage = true;
    const title = isRecord(result.value) && typeof result.value.title === "string" ? result.value.title : "";
    return { ok: true, value: { url: landed.value ?? check.value, title: this.scrub(title) } };
  }

  /** The page's elements; their refs become the only targets an action may use. */
  async snapshot(): Promise<PolicyResult<{ url?: string; nodes: DomNode[] }>> {
    const page = this.needAllowedPage();
    if (!page.ok) return page;
    const result = await this.safeCall("snapshot");
    if (!result.ok) return result;
    const landed = this.checkLanded(result.value);
    if (!landed.ok) return landed;
    const raw = isRecord(result.value) && Array.isArray(result.value.nodes) ? result.value.nodes : [];
    const nodes: DomNode[] = raw.filter(isRecord).flatMap((node) => {
      if (typeof node.ref !== "string" || node.ref === "") return [];
      const out: DomNode = {
        ref: node.ref,
        role: typeof node.role === "string" ? node.role : "",
        name: this.scrub(typeof node.name === "string" ? node.name : ""),
      };
      if (typeof node.text === "string") out.text = this.scrub(node.text);
      return [out];
    });
    this.knownRefs = new Set(nodes.map((node) => node.ref));
    return { ok: true, value: { url: landed.value, nodes } };
  }

  /** Runs one action on a ref of the latest snapshot; the refs are spent, so the next action needs a new snapshot. */
  async act(action: unknown): Promise<PolicyResult<BrowserAction>> {
    const page = this.needAllowedPage();
    if (!page.ok) return page;
    const valid = validateBrowserAction(action, this.knownRefs);
    if (!valid.ok) return valid;
    this.knownRefs = new Set();
    const result = await this.safeCall("act", { action: valid.value });
    if (!result.ok) return result;
    const landed = this.checkLanded(result.value);
    if (!landed.ok) return landed;
    return valid;
  }

  async screenshot(): Promise<PolicyResult<Screenshot>> {
    const page = this.needAllowedPage();
    if (!page.ok) return page;
    const result = await this.safeCall("screenshot");
    if (!result.ok) return result;
    const base64 = isRecord(result.value) && typeof result.value.base64 === "string" ? result.value.base64 : undefined;
    if (base64 === undefined) return refuse("the browser helper returned no screenshot");
    return { ok: true, value: { mime: "image/png", base64 } };
  }

  /** The page's console lines, each scrubbed of secrets (K12). */
  async consoleLogs(): Promise<PolicyResult<ConsoleEntry[]>> {
    const page = this.needAllowedPage();
    if (!page.ok) return page;
    const result = await this.safeCall("console");
    if (!result.ok) return result;
    const raw = isRecord(result.value) && Array.isArray(result.value.entries) ? result.value.entries : [];
    const entries = raw.filter(isRecord).map((entry) => ({
      level: typeof entry.level === "string" ? entry.level : "log",
      text: this.scrub(typeof entry.text === "string" ? entry.text : ""),
    }));
    return { ok: true, value: entries };
  }

  /** Asks the helper to close, then ends its process either way. */
  async close(): Promise<void> {
    if (this.closed) return;
    await this.safeCall("close").catch(() => undefined);
    this.closed = true;
    this.failAll("the browser session is closed");
    try {
      void this.proc.stdin.end();
    } catch {
      // The helper may already have closed its input.
    }
    const exited = await Promise.race([this.proc.exited.then(() => true), Bun.sleep(2_000).then(() => false)]);
    if (!exited) this.proc.kill();
    await this.proc.exited;
  }
}
