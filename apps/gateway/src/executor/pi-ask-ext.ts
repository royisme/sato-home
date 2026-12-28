// The ask tool of the pi backend (s-ask-1): the executor may ask the owner to choose, and the
// answer comes back as data in the tool result, never as an approval. pi loads this file with a
// second `-e`; the tool calls `ctx.ui.select`, which in RPC mode becomes an `extension_ui_request`
// on pi's stdout and blocks until the client answers (pi `docs/rpc-extension-ui.md`). Our client
// parks it as a `question` event and answers through `TaskHandle.choose`.
//
// The answer is a suggested option, the owner's own words (k-answer-1), or nothing: a cancelled
// dialog leaves the model to decide by itself or to stop and say why, and the result says so.
//
// The second tool, `host_exec` (s-host-1, docs/host-exec-design.md), asks the host to run one command
// outside the sandbox. This file runs inside the sandbox, so it only opens an editor dialog carrying
// the params; the host decides, runs and answers with the result text, which is returned verbatim.

// Web search, fetch (k-ctltools-1) and run_feature (k-secret-2) use the same editor bridge; the gateway serves them without a card.
import { ASK_TOOL, HOST_EXEC_TITLE, RUN_FEATURE_TITLE, WEB_FETCH_TITLE, WEB_SEARCH_TITLE, askResult } from "./pi-wire.ts";

/** The slice of pi's extension API this file touches. */
type AskParams = { question: string; options: string[] };
type HostParams = { argv: string[]; reason: string; cwd?: string };
type ProgressParams = { stage: string; done?: number; total?: number };
type ExtensionContext = {
  ui: {
    /** The owner's choice, or undefined when the dialog was cancelled. */
    select(title: string, options: string[]): Promise<string | undefined>;
    /** The host's free-text answer, or undefined when the dialog was cancelled. */
    editor(title: string, prefill?: string): Promise<string | undefined>;
    /** A fire-and-forget line to the host (the gate uses the same channel). */
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
};
type ToolResult = { content: { type: "text"; text: string }[]; details: unknown };
type ExtensionApi = {
  registerTool<Params>(tool: {
    name: string;
    label: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required: string[];
    };
    execute(
      toolCallId: string,
      params: Params,
      signal: AbortSignal,
      onUpdate: (update: unknown) => void,
      ctx: ExtensionContext,
    ): Promise<ToolResult>;
  }): void;
};

/**
 * The schema the model sees: one short question and two to four short options. A plain JSON
 * Schema is what pi validates the arguments against (pi `docs/extensions.md`, "Custom Tools").
 */
const parameters = {
  type: "object" as const,
  properties: {
    question: {
      type: "string",
      maxLength: 300,
      description: "The question for the owner, at most 300 characters.",
    },
    options: {
      type: "array",
      minItems: 2,
      maxItems: 4,
      items: { type: "string", maxLength: 40 },
      description: "Two to four answers for the owner to choose from, each at most 40 characters.",
    },
  },
  required: ["question", "options"],
};

/** The schema of host_exec: an argv list, never a shell string, so the card shows exactly what runs. */
const hostParameters = {
  type: "object" as const,
  properties: {
    argv: {
      type: "array",
      minItems: 1,
      maxItems: 32,
      items: { type: "string", minLength: 1, maxLength: 200 },
      description: "The program and its arguments, run without a shell. Example: [\"mo\", \"clean\", \"--dry-run\"].",
    },
    reason: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Why the task needs this on the host. The owner reads it on the card.",
    },
    cwd: {
      type: "string",
      maxLength: 240,
      description: "Directory to run in: absolute or ~/... Default: the task's directory.",
    },
  },
  required: ["argv", "reason"],
};

/** The schema of report_progress (s-prog-6): a stage in the owner's language and an optional count. */
const progressParameters = {
  type: "object" as const,
  properties: {
    stage: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "What the task is doing now, in the owner's language, at most 120 characters.",
    },
    done: { type: "integer", minimum: 0, description: "Units finished so far (chapters, files), when countable." },
    total: { type: "integer", minimum: 1, description: "Units in all, when known." },
  },
  required: ["stage"],
};

/** The schema of report_finding (k-finding-1): the finding's text, in the owner's language. */
const findingParameters = {
  type: "object" as const,
  properties: {
    text: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description: "The finding, in the owner's language, at most 500 characters.",
    },
  },
  required: ["text"],
};

export default function (pi: ExtensionApi) {
  pi.registerTool<{ text: string }>({
    name: "report_finding",
    label: "Report a finding",
    description:
      "Report a finding to the conversation that started this task, while the task keeps running: something the agent should know before the task ends. That conversation gets a turn with your text, word for word; what the owner is told, if anything, is decided there. It does not ask the owner anything and does not wait.",
    parameters: findingParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      ctx.ui.notify(JSON.stringify({ homeagent: "finding", text: params.text }), "info");
      return { content: [{ type: "text", text: "Finding sent to the agent's conversation." }], details: {} };
    },
  });
  pi.registerTool<ProgressParams>({
    name: "report_progress",
    label: "Report progress",
    description:
      "Tell the owner what the task is doing now: a short stage in the owner's language, and done/total when countable. It shows on the owner's task card and in status answers. Each call counts as activity for the host's silence limit.",
    parameters: progressParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      ctx.ui.notify(JSON.stringify({ homeagent: "progress", ...params }), "info");
      return { content: [{ type: "text", text: "Progress shown to the owner." }], details: {} };
    },
  });
  pi.registerTool<AskParams>({
    name: ASK_TOOL,
    label: "Ask the owner",
    description:
      "Ask the owner a question, with two to four suggested answers. Use it when the decision is the owner's to make and guessing would be wrong. The owner may pick a suggestion or answer in their own words; the answer comes back as the result.",
    parameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const choice = await ctx.ui.select(params.question, params.options);
      return { content: [{ type: "text", text: askResult(params.options, choice) }], details: {} };
    },
  });
  // k-webtools-1: the optional fields match `agent/web-tools.ts`; the gateway keeps only valid ones (`agent/web-options.ts`).
  pi.registerTool<{ query: string; maxResults?: number; allowedDomains?: string[]; blockedDomains?: string[]; freshness?: string; includeContent?: boolean }>({
    name: "web_search",
    label: "Search the web",
    description:
      "Search the internet for current facts. Returns a short answer or a numbered list of results (title, url, snippet) with source links; the host adds today's date and time zone. query is a plain question or phrase. maxResults is 1-10 (default 5); allowedDomains keeps only results from those sites; blockedDomains drops results from those sites; freshness limits results to the past day, week, month or year; includeContent asks for longer page content in each result.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        maxResults: { type: "integer", minimum: 1, maximum: 10 },
        allowedDomains: { type: "array", items: { type: "string", minLength: 1 } },
        blockedDomains: { type: "array", items: { type: "string", minLength: 1 } },
        freshness: { type: "string", enum: ["day", "week", "month", "year"] },
        includeContent: { type: "boolean" },
      },
      required: ["query"],
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const text = (await ctx.ui.editor(WEB_SEARCH_TITLE, JSON.stringify(params))) ?? "Web search was cancelled.";
      return { content: [{ type: "text", text }], details: {} };
    },
  });
  pi.registerTool<{ url: string; startLine?: number; maxLines?: number; includeChrome?: boolean }>({
    name: "web_fetch",
    label: "Fetch a web page",
    description:
      "Fetch one public http or https page and read it as Markdown text: headings, lists, tables, code blocks, links as [text](url). Local and private addresses are refused. A page longer than 15000 characters shows its first lines and saves its whole text to a file whose path the result gives. url is the full address. startLine (1-indexed) and maxLines return that slice of the page's lines instead. includeChrome keeps navigation, footers and sidebars that are otherwise left out of a page with a main or article part.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", minLength: 1 },
        startLine: { type: "integer", minimum: 1 },
        maxLines: { type: "integer", minimum: 1 },
        includeChrome: { type: "boolean" },
      },
      required: ["url"],
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const text = (await ctx.ui.editor(WEB_FETCH_TITLE, JSON.stringify(params))) ?? "Web fetch was cancelled.";
      return { content: [{ type: "text", text }], details: {} };
    },
  });
  pi.registerTool<{ name: string; args?: string[] }>({
    name: "run_feature",
    label: "Run a feature",
    description:
      "Run one of your features, the program <name>/run in your features directory, on the host, with args as its argv. Its environment holds PATH, HOME, TMPDIR, LANG and each key the owner shared, under the key's own name. Returns what it printed to stdout (cut at 16000 characters; a shared key's value shows as [secret]) and a non-zero exit code; it is stopped after 2 minutes.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, description: "The feature's directory name." },
        args: { type: "array", items: { type: "string" }, description: "Arguments, passed to the program as argv." },
      },
      required: ["name"],
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const text =
        (await ctx.ui.editor(RUN_FEATURE_TITLE, JSON.stringify(params))) ??
        "The feature did not run: the request was cancelled.";
      return { content: [{ type: "text", text }], details: {} };
    },
  });
  pi.registerTool<HostParams>({
    name: "host_exec",
    label: "Run on the owner's Mac",
    description:
      "Run ONE command on the owner's Mac outside the task sandbox, for system-level work the sandbox blocks (for example `mo clean --dry-run`). The owner sees a card with the exact command and must allow it; each allow covers this one call. The result is the exit code and the end of the output. Not for work inside your run directory: use bash. sudo, secrets, launchd, publishing, pushing and the other hard stops are always refused.",
    parameters: hostParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const text =
        (await ctx.ui.editor(HOST_EXEC_TITLE, JSON.stringify(params))) ??
        "The command did not run: the request was cancelled.";
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
