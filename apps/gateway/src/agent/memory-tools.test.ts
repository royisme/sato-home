// Purpose: memory tools forward typed calls, return plain results and expose chat journal search in their contract.
import { expect, test } from "bun:test";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJournal } from "../coordinator/journal";
import { openDb } from "../db/open";
import { api, context, outputText } from "./conversation-fixture";
import { createMemoryActions } from "./memory";
import { MEMORY_SEARCH_DESCRIPTION } from "./memory-tools";
import { MockTaskController } from "./mock-tasks";
import { createTaskTools } from "./tools";

const tools = () => createTaskTools(new MockTaskController(), "session-1");
type AnyTool = {
  name: string;
  description: string;
  execute(args: Record<string, unknown>, api: ToolExecutionApi, toolContext: typeof context): Promise<ToolExecutionResult>;
};
const toolNamed = (list: readonly unknown[], name: string) =>
  (list as readonly AnyTool[]).find((tool) => tool.name === name)!;

// Purpose: the registered memory_search description is the exported constant, the one text both share (K5).
test("the registered memory_search description is MEMORY_SEARCH_DESCRIPTION", () => {
  expect(toolNamed(tools(), "memory_search").description).toBe(MEMORY_SEARCH_DESCRIPTION);
});

test("memory_search advertises chat and finds its journal lines", async () => {
  const db = await openDb(":memory:");
  const personaDir = mkdtempSync(join(tmpdir(), "memory-tools-chat-"));
  try {
    await SqliteStorage.open(db.database);
    const now = new Date("2026-12-01T14:00:00Z");
    const journal = createJournal(db.database, () => now.getTime());
    const seq = await journal.add({ kind: "owner_said", conv: "chat", payload: { text: "A telescope arrived." } });
    const memory = createMemoryActions({ label: (conv: string) => conv, personaDir, database: db.database, timeZone: "UTC", envValues: () => [], now: () => now });
    const tool = toolNamed(createTaskTools(new MockTaskController(), "session-1", { memory }), "memory_search");
    expect(tool.description).toContain("page, device, telegram, chat");
    expect(outputText(await tool.execute({ query: "telescope" }, api("call-1"), context)))
      .toBe(`chat #${seq} 2026-12-01 owner: A telescope arrived.`);
  } finally {
    await db.close();
    rmSync(personaDir, { recursive: true, force: true });
  }
});

test("the memory tools reach the host's memory and answer in plain lines", async () => {
  const calls: string[] = [];
  const withMemory = createTaskTools(new MockTaskController(), "session-1", {
    memory: {
      append: (text) => {
        calls.push(`append ${text}`);
        return text.includes("secret")
          ? { saved: false, kind: "secret", pattern: "sk- key" }
          : { saved: true, file: "2026-11-05.md" };
      },
      edit: async () => ({ saved: true, file: "OPEN.md", op: "write", chars: 12, cap: 2048, version: "0".repeat(64) }),
      search: async (query, days, limit) => {
        calls.push(`search ${query} ${days} ${limit}`);
        return query === "worktree"
          ? ["memory/2026-11-05.md:3 2026-11-05: - 09:12 use a worktree per task"]
          : [];
      },
      read: (file) => {
        calls.push(`read ${file}`);
        return file === "2026-11-05.md"
          ? { read: true, file, text: "# 2026-11-05\n\n- 09:12 one note\n", truncated: false }
          : { read: false, message: `No memory file named ${file}.` };
      },
    },
  });
  const byName = (name: string) => toolNamed(withMemory, name);

  expect(
    outputText(await byName("memory_append").execute({ text: "the owner prefers Fish Audio" }, api("c1"), context)),
  ).toBe("saved in 2026-11-05.md.");
  // A refused secret says only that it was not saved, never which pattern matched.
  expect(
    outputText(await byName("memory_append").execute({ text: "the secret is sk-abcdefgh1" }, api("c2"), context)),
  ).toBe("not saved: it looks like a secret");

  expect(
    outputText(await byName("memory_search").execute({ query: "worktree", days: 60, limit: 2 }, api("c3"), context)),
  ).toBe("memory/2026-11-05.md:3 2026-11-05: - 09:12 use a worktree per task");
  expect(
    outputText(await byName("memory_search").execute({ query: "nothing here" }, api("c4"), context)),
  ).toBe('Nothing found for "nothing here".');

  expect(outputText(await byName("memory_read").execute({ file: "2026-11-05.md" }, api("c5"), context))).toBe(
    "# 2026-11-05\n\n- 09:12 one note\n",
  );
  expect(outputText(await byName("memory_read").execute({ file: "SOUL.md" }, api("c6"), context))).toBe(
    "No memory file named SOUL.md.",
  );

  expect(calls).toEqual([
    "append the owner prefers Fish Audio",
    "append the secret is sk-abcdefgh1",
    "search worktree 60 2",
    "search nothing here undefined undefined",
    "read 2026-11-05.md",
    "read SOUL.md",
  ]);

  // Without a host memory, every memory tool still answers.
  for (const name of ["memory_append", "memory_edit", "memory_search", "memory_read"]) {
    const bare = toolNamed(tools(), name);
    const args = name === "memory_append" ? { text: "x" } : name === "memory_search" ? { query: "x" } : { file: "x.md" };
    expect(outputText(await bare.execute(args, api("call-1"), context))).toBe("Memory is not available here.");
  }
});

// Purpose: memory descriptions state mechanics, not content policy.
test("memory descriptions state mechanics, not content policy", () => {
  const append = toolNamed(tools(), "memory_append").description;
  expect(append).toContain("1000 characters");
  expect(append).toContain("memory/YYYY-MM-DD.md");
  expect(append).toContain("- HH:MM");
  expect(append).toContain("Returns the saved file name or a refusal");
  const edit = toolNamed(tools(), "memory_edit").description;
  for (const fact of ["old_text", "new_text", "{{today}}", "snapshot", "12000", "every turn's prompt", "action archive", "memory/archive/<name>.md", "include_archived"]) {
    expect(edit).toContain(fact);
  }
  const search = toolNamed(tools(), "memory_search").description;
  for (const fact of ["Chinese", "Several words", "more matched words", "365", "200-character", "<path>:<line>", "turn <day>", "task <day>", "task result <day>",
    "scope", "here", "shared", "owner", "all", "include_archived", "[archived]", "dated <YYYY-MM-DD>", "thread:<name>", "256 KB", "skill-lib/skills/<slug>/SKILL.md", "memory_read"]) {
    expect(search).toContain(fact);
  }
  for (const description of [append, edit, search]) {
    expect(description).not.toMatch(/worth keeping|Either the owner|Never a guess|when to use/i);
  }
});
