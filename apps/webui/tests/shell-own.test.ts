// Own-shell scope and guards (k-webui-own): pinned resolution in pin order, the delete
// confirmation transitions, the bot-setup submit guard, and the boundary that the own shell
// imports nothing from the superseded UI packages.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRoot } from "solid-js";
import { describe, expect, it } from "vitest";
import { canSubmitBotSetup } from "../src/settings/BotSetupPanel";
import { createSidebarScope, type SidebarProps } from "../src/sidebar/scope";
import type { AgentProfile } from "../src/ui";

const agent = (id: string, name: string): AgentProfile => ({
  id,
  name,
  title: name,
  description: "",
  notifications: true,
  provider: "",
  model: "",
  reasoningEffort: "",
  threadId: null,
  avatarSeed: id,
  avatarHue: null,
  avatarUrl: null,
  updatedAt: "",
  time: "",
  preview: "",
});

const A = agent("bot:a", "a");
const B = agent("bot:b", "b");

function scopeWith(overrides: Partial<SidebarProps>): SidebarProps {
  const ignore = (): void => undefined;
  return {
    serverName: "homeAgent",
    agents: [A, B],
    activeAgentId: "",
    pinnedItems: [],
    onPin: ignore,
    onUnpin: ignore,
    onReorderPinned: ignore,
    onSelectAgent: ignore,
    ...overrides,
  };
}

describe("createSidebarScope resolvedPinnedItems", () => {
  it("returns pinned agents in pin order and omits deleted and non-agent pins", () => {
    createRoot((dispose) => {
      const scope = createSidebarScope(
        scopeWith({
          pinnedItems: [
            { kind: "agent", id: "bot:b" },
            { kind: "channel", id: "thread:chan" },
            { kind: "agent", id: "bot:gone" },
            { kind: "agent", id: "bot:a" },
          ],
        }),
      );
      expect(scope.resolvedPinnedItems().map((entry) => entry.chat.id)).toEqual(["bot:b", "bot:a"]);
      expect(scope.resolvedPinnedItems().map((entry) => entry.item.kind)).toEqual(["agent", "agent"]);
      dispose();
    });
  });

  it("returns nothing when no pinned agent is live", () => {
    createRoot((dispose) => {
      const scope = createSidebarScope(scopeWith({ pinnedItems: [{ kind: "channel", id: "x" }] }));
      expect(scope.resolvedPinnedItems()).toEqual([]);
      dispose();
    });
  });
});

describe("createSidebarScope delete confirmation", () => {
  it("requestDelete then cancelDelete clears the pending bot", () => {
    createRoot((dispose) => {
      const scope = createSidebarScope(scopeWith({ onDeleteAgent: async () => undefined }));
      expect(scope.pendingDelete()).toBeNull();
      scope.requestDelete(A);
      expect(scope.pendingDelete()?.id).toBe("bot:a");
      scope.cancelDelete();
      expect(scope.pendingDelete()).toBeNull();
      expect(scope.deleteError()).toBeNull();
      dispose();
    });
  });

  it("confirmDelete runs the delete and clears the pending bot on success", async () => {
    await createRoot(async (dispose) => {
      const deleted: string[] = [];
      const scope = createSidebarScope(
        scopeWith({
          onDeleteAgent: async (id) => {
            deleted.push(id);
          },
        }),
      );
      scope.requestDelete(B);
      await scope.confirmDelete();
      expect(deleted).toEqual(["bot:b"]);
      expect(scope.pendingDelete()).toBeNull();
      expect(scope.deleting()).toBe(false);
      expect(scope.deleteError()).toBeNull();
      dispose();
    });
  });

  it("confirmDelete keeps the pending bot and captures the error when the delete rejects", async () => {
    await createRoot(async (dispose) => {
      const scope = createSidebarScope(
        scopeWith({
          onDeleteAgent: async () => {
            throw new Error("stale bot");
          },
        }),
      );
      scope.requestDelete(A);
      await scope.confirmDelete();
      expect(scope.pendingDelete()?.id).toBe("bot:a");
      expect(scope.deleteError()).toBe("stale bot");
      expect(scope.deleting()).toBe(false);
      dispose();
    });
  });
});

describe("canSubmitBotSetup", () => {
  it("rejects an empty name on create but accepts it on edit", () => {
    expect(canSubmitBotSetup("create", "", "purpose", false)).toBe(false);
    expect(canSubmitBotSetup("create", "  ", "purpose", false)).toBe(false);
    expect(canSubmitBotSetup("create", "a", "purpose", false)).toBe(true);
    expect(canSubmitBotSetup("edit", "", "purpose", false)).toBe(true);
  });

  it("rejects instructions over the cap and any submit while submitting", () => {
    expect(canSubmitBotSetup("create", "a", "x".repeat(3000), false)).toBe(true);
    expect(canSubmitBotSetup("create", "a", "x".repeat(3001), false)).toBe(false);
    expect(canSubmitBotSetup("edit", "a", "purpose", true)).toBe(false);
  });
});

describe("own-shell import boundary", () => {
  it("imports nothing from the superseded UI packages", () => {
    const dirs = [resolve(import.meta.dirname, "../src/sidebar"), resolve(import.meta.dirname, "../src/settings")];
    const forbidden = /from\s+["'][^"']*(openbot|@kobalte\/core|lucide-solid|@norbert[_]bodziony\/bloub)/;
    const files: string[] = [];
    for (const dir of dirs) {
      for (const name of readdirSync(dir).sort()) files.push(join(dir, name));
    }
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(forbidden);
      expect(text, file).not.toMatch(/import\s+["'][^"']*openbot-stubs/);
    }
  });
});
