// The tools of a controller turn (k-ctltools-1): only the instant allow-list and channel prefixes,
// read from the shared registry at turn start. Every conversation declares the same tools in the same
// order (k-crossprefix-1); deferred discovery and execution keep the per-conversation gate, so a call
// a conversation may not make is refused before its arguments are read.
// The old durable conversation keeps its full registry. Each call gets `callId` =
// `<trigger seq>:<call number>`, or `<trigger seq>:bot:<encoded name>:<call number>` for a bot's turn, because the
// members of a space answer one trigger and each counts from 1 (evo-0a). A rerun of the
// same trigger finds the same `request_key` in `start_task` and `steer_task`, and a conversation id of
// its own (`threads.conversationId`, k-thread-1), so `startedVia`, `reset` and the command tools know
// the call came from a coordinator conversation. A command tool's result carries its receipt (k-cmd-1), which the turn reads.
//
// The tool API: `rg -n "api\." agent channels` shows the tools read only `callId`, `conversationId`
// and `createTask` (and `tool_search` reads `agent().deferred`). Brain tools supply their per-turn env;
// this harness collects streaming output and diagnostics as pi's harness does (k-braintools-2).
// `createTask` goes through the root conversation (`conversation.startTask`).
//
// A call whose arguments fail validation is repaired against the tool's schema once (`controller/tool-repair.ts`) and
// validated again; a valid call is never altered (k-toolrepair-1). A result whose text exceeds `overflowChars` is
// saved whole to the overflow store and the model gets its head with a footer naming the file; the read tools are
// never spilled, so reading a spilled file does not spill again (k-toolrepair-1).
//
// Caller: `controller/turn.ts`, built in `run.ts`. A test passes a registry of fake tools and a temp overflow store.

import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { OutputBuffer } from "@earendil-works/chord/output";
import type { Agent, RegistryReader, ToolDiagnostic, ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import type { Tool, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { workDirOf } from "../agent/layout";
import { receiptOf, type QuestionSnapshots, type Receipt, type TurnApi } from "../agent/task-commands";
import type { StartApi } from "../agent/tools";
import type { Conv } from "../coordinator/journal";
import type { Threads } from "../coordinator/threads";
import { isControllerTool, isDeclaredControllerTool } from "./tool-list";
import { brainTools, type BrainToolsDeps } from "./brain-tools";
import { createPtcTool, PTC_TOOL_NAME } from "../agent/ptc-tool";
import type { PtcInvokeResult } from "../executor/ptc";
import type { OverflowStore } from "../agent/overflow-store";
import { repairToolArguments } from "./tool-repair";
import { createActiveToolStore, expandCompanions, type ActiveToolStore } from "./active-tools";

export type ToolRuntimeDeps = {
  registry: RegistryReader;
  /** The conversation id a turn's calls carry, and a thread's name for its work directory (`coordinator/threads.ts`). */
  threads: Pick<Threads, "conversationId" | "nameOf"> & Partial<Pick<Threads, "existing">>;
  /** `conversation.deferredNames()`: the deferred tools the root has not loaded. */
  rootDeferred(): Promise<string[]>;
  /** `conversation.startTask`: the task a tool starts is created on the root conversation. */
  createTask: StartApi["createTask"];
  /** The pending questions now, for a turn whose caller bound none, so `answer_task` reaches only those (evo-p1-fix). */
  openQuestions(): Promise<QuestionSnapshots>;
  /** Per-turn pi tools; absent on registry-only test runtimes (k-braintools-2). */
  brain?: BrainToolsDeps;
  /**
   * Tool batches (k-wave4wire-1): `run_tool_batch` runs its steps only while `enabled()` is true, each step through
   * this turn's own guarded `run`; absent or off, the registry's tool refuses every batch. `envValues` are scrubbed.
   */
  ptc?: { enabled: () => boolean; envValues: () => readonly string[] };
  /** Where a result longer than `overflowChars` (default 32,000) is saved whole (k-toolrepair-1); absent: results stay whole. */
  overflow?: OverflowStore;
  overflowChars?: number;
  /** The deferred tools each conversation has loaded (k-activetools-1); absent: a store of this runtime's own. */
  activeTools?: ActiveToolStore;
  /** Called after a `reset` call of `conv` took, so staged compaction drops its work there (k-compact-stage-1). */
  onReset?: (conv: Conv) => void;
  /** `tool_args_repaired`, `tool_output_overflow` and `deferred_tool_activated` lines. */
  onStage?: (stage: string, fields?: Record<string, unknown>) => void;
};

/** Result text above this many characters is spilled to the overflow store. */
const OVERFLOW_CHARS = 32_000;
/** The head of a spilled result the model still sees, cut back to a line boundary. */
const OVERFLOW_HEAD_CHARS = 12_000;
/** The tools that read files back, never spilled, so reading a spilled file never spills it again. */
const READ_TOOLS = new Set(["read", "hashline_read", "memory_read", "home_read", "conversation_read"]);

/** The tools whose result starts with a receipt (k-cmd-1, `post_note` k-self-1, `set_next_wake` k-wakenext-1): the commands a turn hands out. */
const COMMAND_TOOLS = new Set(["start_task", "steer_task", "cancel_task", "confirm_task", "answer_task", "post_note", "set_next_wake"]);

/** `receipt` is set for a command tool's call only. */
export type CallResult = { content: ToolResultMessage["content"]; isError: boolean; receipt?: Receipt };

/** An offered tool; `prepareArguments` is its registration's, so a loop that validates before `run` repairs the same arguments first (k-agentloop-1). */
export type OfferedTool = Tool & { prepareArguments?(args: unknown): unknown };

export type TurnTools = {
  /** The tools the next round offers; a `tool_search` in this turn adds what it found. */
  offered(): OfferedTool[];
  run(call: ToolCall, callNumber: number): Promise<CallResult>;
  /** Loads a deferred tool this conversation may call but was not offered, with its companions; returns what it loaded, else `[]` (k-activetools-1). */
  activateDeferred?(name: string): string[];
};

/** pi-durable 1.7.0 dist/truncate.js defaults (not exported from the package). */
const PI_OUTPUT_LIMITS = { maxBytes: 50 * 1024, maxLines: 2000 };

const errorResult = (text: string): CallResult => ({ content: [{ type: "text", text }], isError: true });

/** Why a declared tool is refused in `conv` (k-crossprefix-1). */
const refusalOf = (name: string, conv: Conv): string => {
  if (conv === "self" && name.startsWith("telegram_")) {
    return `Tool ${name} is not available in self; use post_note to reach a channel conversation`;
  }
  if (name === "set_next_wake" && conv !== "self") return `Tool set_next_wake is only available in self, not in ${conv}`;
  return `Tool ${name} is not available in ${conv}`;
};

/** The conversation a `compact_conversation` call names (its arguments are validated); `conv` when it names none. */
function compactTarget(args: unknown, conv: Conv, existing?: Threads["existing"]): Conv {
  if (typeof args !== "object" || args === null || !("conversation" in args) || typeof args.conversation !== "string") return conv;
  const resolved = existing?.(args.conversation);
  return resolved !== undefined && "conv" in resolved ? resolved.conv : args.conversation as Conv;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A step's result as the batch reads it: its text parts joined, ok unless the call failed. */
const stepResult = (result: CallResult): PtcInvokeResult => ({
  ok: !result.isError,
  text: result.content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n"),
});

export function createToolRuntime(deps: ToolRuntimeDeps) {
  const activeTools = deps.activeTools ?? createActiveToolStore();
  return {
    /** The tools of one turn, read now; `identity` is the bot that speaks it, absent for the butler; `bound` is intake's snapshot of the questions this turn may answer. */
    async forTurn(conv: Conv, triggerSeq: number, signal?: AbortSignal, identity?: string, bound?: Promise<QuestionSnapshots>): Promise<TurnTools> {
      // The name is encoded, so it adds no `:` and every reader's "seq before the first colon" holds.
      const caller = identity === undefined || identity === "butler" ? "" : `bot:${encodeURIComponent(identity)}:`;
      const tools: ToolRegistration[] = deps.registry
        .snapshot()
        .tools()
        .map((entry) => entry.tool)
        .filter((tool) => isDeclaredControllerTool(tool.name) && (tool.callers === undefined || tool.callers.includes("model")));
      // The brain's file and shell tools of this turn start in the conversation's work directory (k-rundir-2).
      const brain = deps.brain === undefined ? [] : brainTools({ ...deps.brain, cwd: workDirOf(deps.brain.root, deps.threads.nameOf(conv)), by: `turn:${conv}#${triggerSeq}` });
      tools.push(...brain);
      const context = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
      const rootDeferred = new Set(await deps.rootDeferred());
      const asked = await (bound ?? deps.openQuestions());
      const allowed = (tool: ToolRegistration) => brain.includes(tool) || isControllerTool(tool.name, conv);
      const allowedNames = new Set(tools.filter(allowed).map((tool) => tool.name));
      // What this conversation loaded on earlier turns stays offered (k-activetools-1), while the tool exists and is allowed.
      const remembered = new Set(activeTools.loaded(conv).filter((name) => allowedNames.has(name)));
      const offered = new Set(tools.filter((tool) => tool.deferred !== true || !rootDeferred.has(tool.name) || remembered.has(tool.name)).map((tool) => tool.name));
      const offeredTools = () => tools.filter((tool) => offered.has(tool.name));
      /** Offers `names` and their companions that this conversation may call, and remembers them for its later turns. */
      const load = (names: Iterable<string>): string[] => {
        const expanded = expandCompanions(names, allowedNames);
        for (const name of expanded) offered.add(name);
        activeTools.remember(conv, expanded);
        return expanded;
      };
      const agent = async (): Promise<Agent> => ({
        thinkingLevel: "off",
        extensions: [],
        tools: offeredTools(),
        callable: tools.filter(allowed),
        deferred: tools.filter((tool) => !offered.has(tool.name) && allowed(tool)),
        sections: [],
      });
      return {
        offered: () => offeredTools().map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          ...(tool.prepareArguments === undefined ? {} : { prepareArguments: tool.prepareArguments }),
        })),
        run: (call, callNumber) => guarded(call, String(callNumber)),
        activateDeferred: (name) => {
          if (!allowedNames.has(name)) return [];
          // Loaded earlier in the same round by `tool_search`, while pi's round still lacked it: let recovery rewrite the error.
          if (offered.has(name)) return [name];
          const loaded = load([name]);
          deps.onStage?.("deferred_tool_activated", { conv, tool: name, loaded: loaded.join(",") });
          return loaded;
        },
      };

      /** One call through every gate of this turn; a batch's steps come here too, with the step's own signal. */
      async function guarded(call: ToolCall, callNumber: string, stepSignal?: AbortSignal): Promise<CallResult> {
        const offeredTool = offeredTools().find((candidate) => candidate.name === call.name);
        // An enabled batch runs through a tool of this turn whose steps come back to `guarded` (k-wave4wire-1).
        const tool = offeredTool?.name === PTC_TOOL_NAME && deps.ptc?.enabled() === true
          ? { ...offeredTool, ...batchTool(callNumber) } as ToolRegistration
          : offeredTool;
        if (tool === undefined) return errorResult(`Tool ${call.name} is not available`);
        if (!allowed(tool)) return errorResult(refusalOf(tool.name, conv));
        let args: unknown;
        try {
          const prepared = tool.prepareArguments === undefined ? call.arguments : tool.prepareArguments(call.arguments);
          args = validated(tool, call, prepared);
        } catch (error) {
          return errorResult(messageOf(error));
        }
        const output = new OutputBuffer({ ...PI_OUTPUT_LIMITS, retain: "tail" });
        const diagnostics: ToolDiagnostic[] = [];
        const api: Partial<TurnApi> = {
          asked,
          callId: `${triggerSeq}:${caller}${callNumber}`,
          conversationId: deps.threads.conversationId(conv),
          createTask: deps.createTask,
          agent,
          output: (chunk, skipped) => { output.push(chunk, skipped); },
          retainedOutput: () => {
            const retained = output.snapshot();
            return { text: retained.text, truncated: retained.droppedBytes > 0 };
          },
          diagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
        };
        let result: ToolExecutionResult;
        let thrown = false;
        try {
          // A boundary: the runtime is the harness here, and gives the fields today's tools read.
          // Brain tools, brain MCP calls (k-brainmcp-1) and `provider_test` (k-provtools-1) receive the turn's
          // abort signal so a cut turn cancels them.
          // A batch step is cut by its own signal (k-wave4wire-1), and a batch by the turn's.
          const cutWithTurn =
            brain.includes(tool) || tool.name.startsWith("mcp__") || tool.name === "provider_test" || tool.name === PTC_TOOL_NAME;
          const callContext = stepSignal === undefined ? context : withAbortSignal(stepSignal, BACKGROUND_CONTEXT);
          const returned = await tool.execute(args as object, api as ToolExecutionApi, cutWithTurn ? callContext : BACKGROUND_CONTEXT);
          if (returned.kind !== undefined) {
            return errorResult(`Tool ${tool.name} asked to park; the controller turn does not park tool calls`);
          }
          result = returned;
        } catch (error) {
          // pi-durable 1.7.0 rethrows an abort; other throws keep retained output with a `tool_error`
          // diagnostic (dist/harness/tool.js). The controller returns the abort error alone.
          if (signal?.aborted === true || stepSignal?.aborted === true) return errorResult(messageOf(error));
          thrown = true;
          result = { isError: true, diagnostics: [{ severity: "error", code: "tool_error", message: messageOf(error) }] };
        }
        output.end();
        const added = result.control?.addTools ?? [];
        for (const name of added) offered.add(name);
        if (added.length > 0) load(added);
        const retained = output.snapshot().text;
        const content: CallResult["content"] = [...(result.output ?? (retained === "" ? [] : [{ type: "text", text: retained }]))];
        // A fresh or compacted conversation starts lean again (k-activetools-1); a refused compact changes nothing.
        const firstText = content[0]?.type === "text" ? content[0].text : "";
        if (!thrown && result.isError !== true && !firstText.startsWith("refused:")) {
          if (tool.name === "reset") {
            activeTools.clear(conv);
            deps.onReset?.(conv);
          }
          if (tool.name === "compact_conversation") activeTools.clear(compactTarget(args, conv, deps.threads.existing));
        }
        const notes = [...diagnostics, ...(result.diagnostics ?? [])];
        if (notes.length > 0) content.push({
          type: "text", text: `<harness>\n${notes.map((note) => `[${note.severity}] ${note.message}`).join("\n")}\n</harness>`,
        });
        const first = content[0];
        // A thrown call settles without a receipt, as today: nothing in it was handed out.
        const receipt = !thrown && COMMAND_TOOLS.has(tool.name) && first?.type === "text" ? receiptOf(first.text) : undefined;
        return { content: spilled(tool.name, content), isError: result.isError === true, ...(receipt === undefined ? {} : { receipt }) };
      }

      /** The validated arguments; on a failure, the schema's repair validated once more, else the first error (k-toolrepair-1). */
      function validated(tool: ToolRegistration, call: ToolCall, prepared: unknown): unknown {
        // boundary: the registration's prepareArguments returns unknown; the validator checks it against the schema.
        try {
          return validateToolArguments(tool, { ...call, arguments: prepared as ToolCall["arguments"] });
        } catch (error) {
          const { args: repaired, repairs } = repairToolArguments(tool.parameters, prepared);
          if (repairs.length === 0) throw error;
          let args: unknown;
          try {
            args = validateToolArguments(tool, { ...call, arguments: repaired as ToolCall["arguments"] });
          } catch {
            throw error;
          }
          deps.onStage?.("tool_args_repaired", { tool: tool.name, repairs: repairs.join(",") });
          return args;
        }
      }

      /** A result whose text is over the limit: its head and a footer in place of its text, the whole text in the store. */
      function spilled(name: string, content: CallResult["content"]): CallResult["content"] {
        const limit = deps.overflowChars ?? OVERFLOW_CHARS;
        if (deps.overflow === undefined || READ_TOOLS.has(name)) return content;
        const full = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        if (full.length <= limit) return content;
        let saved;
        try {
          saved = deps.overflow.save(full, "txt");
        } catch {
          // A store that cannot write leaves the result whole, as without a store.
          return content;
        }
        const cut = full.slice(0, OVERFLOW_HEAD_CHARS);
        const head = cut.lastIndexOf("\n") > 0 ? cut.slice(0, cut.lastIndexOf("\n")) : cut;
        const text = `${head}\n\n[Output truncated: showing lines 1-${head.split("\n").length} of ${full.split("\n").length} (${head.length} of ${full.length} chars). Full output saved to ${saved.path} — use read with offset/limit to inspect.]`;
        deps.onStage?.("tool_output_overflow", { tool: name, chars: full.length, path: saved.relativePath });
        const index = content.findIndex((part) => part.type === "text");
        return [...content.slice(0, index), { type: "text", text }, ...content.slice(index + 1).filter((part) => part.type !== "text")];
      }

      /** The batch tool of one call: step n of call c runs as call `c.n`; a nested batch is refused (validatePtcPlan too). */
      function batchTool(callNumber: string) {
        let step = 0;
        return createPtcTool(() => ({
          envValues: () => deps.ptc?.envValues() ?? [],
          invoke: async (name, stepArgs, stepSignal) => {
            step += 1;
            if (name === PTC_TOOL_NAME) return { ok: false, text: `${PTC_TOOL_NAME} cannot be a step` };
            const call: ToolCall = { type: "toolCall", id: `${callNumber}.${step}`, name, arguments: stepArgs as ToolCall["arguments"] };
            return stepResult(await guarded(call, `${callNumber}.${step}`, stepSignal));
          },
        }));
      }
    },
  };
}
