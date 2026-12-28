// The memory tool registrations: the model's typed reach into agent/memory.ts, installed by agent/tools.ts.
// k-libuse-1: the memory tools record their reads and writes, and `library_facts` reads those records.
// k-ftssearch-1: `memory_search` takes a scope and the archive switch; `memory_edit` archives a note.
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { LIBRARY_AREAS, LIBRARY_FACTS_DESCRIPTION, type LibraryRecorder } from "./library-use";
import { MEMORY_READ_CAP, type MemoryActions } from "./memory";
import { SEARCH_SCOPES } from "./memory-search";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** What `memory_search` reads and returns (K5); the registered description and its test share this one text. */
export const MEMORY_SEARCH_DESCRIPTION =
  "Search by words, including Chinese words and mixed Chinese and English, in an index the host brings up to date before each search. It holds the non-empty lines of your notes in memory/ (excluding INDEX.md; those in memory/archive/ are archived), of skill-lib/skills/<slug>/SKILL.md, skill-lib/tool-notes/*.md and workspace/notes/**/*.md, the comment lines of the files in workspace/tools/, the lines of each thread's file threads/<name>.md and of the .md files in its work folder workspace/<folder>/ (only folders of threads that exist); the lines of your conversations in the journal (the owner's words, your replies and conversation summaries; inputs the host made are excluded); the turns of the old page conversation; task objectives and results; and the scrubbed tool traces of your brain turns, turns/<conversation>/<line id>.jsonl, one line per tool call as [<tool>] <arguments> -> <result> (arguments and results cut to 1000 and 2000 characters; the trace of a thread or self belongs to it, the others are the owner's). Files over 256 KB, symlinks and names starting with a dot are not indexed. scope chooses whose text is searched: here is this conversation's own (in a thread, its lines and its files; in self, the lines of self; elsewhere the owner's), shared is notes, skills, tool notes, workspace notes and tools, owner is the lines of page, device, telegram, chat, the old turns and the tasks, all is everything. The default is here and shared, and all in self. Archived notes are left out unless include_archived is true. Several words may be given; more matched words rank higher, then BM25 score, then newer first. Conversation lines, turns and tasks cover the last days (default 30, maximum 365); file lines have no time window. Returns up to limit hits (default 8, maximum 20), with 200-character excerpts; the excerpt of a conversation line or a turn is a window around its first matched term. A file hit is <path>:<line> <day the file was last written>[ dated <YYYY-MM-DD>][ [archived]][ thread:<name>]: <text>; a path under your home reads memory/... or threads/..., any other is relative to the run directory (skill-lib/..., workspace/...); dated is the date the line itself starts with as - YYYY-MM-DD, and the dated hits of one file are listed together at that file's best place, newest date first; thread:<name> names the thread a file belongs to. A conversation hit is <conversation> #<line id> <day> <owner|you|summary>: <excerpt>; the others are turn <day>: <excerpt>, task <day>: <objective> and task result <day>: <result>. Days are the owner's local day. memory_read reads a whole note file of memory/ by its name, up to its character cap.";

/** `memory` and `library` are read at call time, as `host.models` is: a test that builds the tools alone passes none. */
export function createMemoryTools(memory: () => MemoryActions | undefined, library: () => LibraryRecorder | undefined = () => undefined) {
  const memoryAppend = defineTool({
    name: "memory_append",
    description:
      "Append a note of at most 1000 characters to memory/YYYY-MM-DD.md. The host writes the local date and a - HH:MM line. Returns the saved file name or a refusal.",
    parameters: obj({ text: str({ minLength: 1 }) }),
    execute: async (args, api) => {
      const host = memory();
      if (host === undefined) return text("Memory is not available here.");
      const result = await host.append(args.text);
      if (result.saved) library()?.record(result.file, "write", library()!.byTurn(api));
      if (result.saved) return text(`saved in ${result.file}.`);
      // A secret is refused without saying which pattern: the model must not repeat it back.
      return text(result.kind === "secret" ? "not saved: it looks like a secret" : `not saved: ${result.message}`);
    },
  });

  const memoryEdit = defineTool({
    name: "memory_edit",
    description:
      "Edit SOUL.md, IDENTITY.md, USER.md, OPEN.md, MEMORY.md, or memory/<name>.md (name: 1-60 lowercase letters, digits or hyphens). With old_text, its one exact occurrence becomes new_text, or is removed if new_text is absent. Without old_text, new_text replaces the whole file, creating it if missing. With neither, a memory/ file is removed; core files cannot be removed or empty. The five core files are in every turn's prompt. File caps in characters: SOUL 3000, IDENTITY 1000, USER 3000, OPEN 2048, MEMORY 4096, memory/ files 8000; the loaded core cap is 12000. threads/<name>.md is the text of one thread, read last in that thread's turns only (cap 3000); its first lines may be model: <provider>/<model> (that thread's model), folder: <name> (its work folder, workspace/<name>/) and members: <bot>, <bot> (the bots that speak in it). bots/<name>.md is one bot, an identity of yours that speaks only in the threads whose members: line names it: optional first lines model: <provider>/<model> and thinking: <level>, then its own text (cap 3000). Returns the saved size and cap, or a refusal. {{today}} in new_text becomes the host's local day. Before the first saved edit of a local day, the host takes a persona snapshot and prunes old snapshots. memory/wakeup.md is your wake note: when it holds text, each wake that the host's timer or the host's start gives you in your own conversation, self, carries it. With action archive and neither old_text nor new_text, memory/<name>.md moves to memory/archive/<name>.md after the same daily snapshot: it leaves memory_search unless include_archived is true and stays on disk, recoverable; core, thread and bot files, symlinks and a memory/archive/ file of that name already there are refused.",
    parameters: obj({ file: str({ minLength: 1 }), old_text: opt(str()), new_text: opt(str()), action: opt(oneOf(["archive"])) }),
    execute: async (args, api) => {
      const host = memory();
      if (host === undefined) return text("Memory is not available here.");
      const result = await host.edit(args);
      if (result.saved) library()?.record(result.file, result.op === "remove" || result.op === "archive" ? "remove" : "write", library()!.byTurn(api));
      if (result.saved && result.to !== undefined) return text(`archived ${result.file} as ${result.to}`);
      if (result.saved) return text(`saved ${result.file}: ${result.chars} of ${result.cap} characters`);
      return text(result.kind === "secret" ? "not saved: it looks like a secret" : `not saved: ${result.message}`);
    },
  });

  const memorySearch = defineTool({
    name: "memory_search",
    description: MEMORY_SEARCH_DESCRIPTION,
    parameters: obj({
      query: str({ minLength: 1 }),
      days: opt(int({ minimum: 1, maximum: 365 })),
      limit: opt(int({ minimum: 1, maximum: 20 })),
      scope: opt(oneOf(SEARCH_SCOPES)),
      include_archived: opt(bool()),
    }),
    replay: "safe",
    execute: async (args, api) => {
      const host = memory();
      if (host === undefined) return text("Memory is not available here.");
      const hits = await host.search(args.query, args.days, args.limit, {
        scope: args.scope, includeArchived: args.include_archived, conversationId: api.conversationId,
      });
      if (hits.length === 0) return text(`Nothing found for "${args.query}".`);
      return text(hits.join("\n"));
    },
  });

  const memoryRead = defineTool({
    name: "memory_read",
    description: "Read one memory note by its file name, for example 2026-11-05.md.",
    parameters: obj({ file: str({ minLength: 1 }) }),
    replay: "safe",
    execute: async (args, api) => {
      const host = memory();
      if (host === undefined) return text("Memory is not available here.");
      const result = await host.read(args.file);
      if (!result.read) return text(result.message);
      library()?.record(result.file, "read", library()!.byTurn(api));
      // The cap is named, so the model knows it is not the whole file rather than a broken read.
      return text(
        result.truncated
          ? `${result.text}\n[truncated at ${MEMORY_READ_CAP} characters]`
          : result.text,
      );
    },
  });

  const libraryFacts = defineTool({
    name: "library_facts",
    description: LIBRARY_FACTS_DESCRIPTION,
    parameters: obj({
      area: opt(oneOf([...LIBRARY_AREAS, "all"])),
      path: opt(str()),
      days: opt(int({ minimum: 1, maximum: 365 })),
    }),
    replay: "safe",
    execute: async (args) => {
      const recorder = library();
      if (recorder === undefined) return text("Library facts are not available here.");
      return text(await recorder.facts(args));
    },
  });

  return [memoryAppend, memoryEdit, memorySearch, memoryRead, libraryFacts] as const satisfies readonly ToolRegistration[];
}
