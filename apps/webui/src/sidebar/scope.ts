// Own sidebar scope (k-webui-own): the pinned-agent resolution and delete-confirmation state the
// sidebar parts render from, over the frozen `SidebarProps` contract in `../ui`.
//
// Callers: `Sidebar.tsx` builds the scope with `createSidebarScope(props)` and provides it through
// `SidebarScopeContext`; `SidebarParts.tsx` reads it via `useSidebarScope()`.
import { createContext, createMemo, createSignal, useContext } from "solid-js";
import type { BotAvatarSummary } from "../avatar/types";
import type { AgentProfile, SidebarAgentState, SidebarPinnedItem } from "../ui";

/** Layout fields accepted for compatibility; the own shell does not render sections from them. */
export type SidebarLayoutCompat = {
  revision?: number;
  sections?: readonly { id: string; name?: string }[];
  order?: readonly string[];
  agentAssignments?: Readonly<Record<string, string>>;
  agentOrder?: readonly string[];
};

/** Minimal person shape accepted for compatibility; the own shell renders bots only. */
export type SidebarPersonCompat = { id: string; name?: string };

/** Minimal direct-thread shape accepted for compatibility; the own shell renders bots only. */
export type SidebarDirectThreadCompat = { memberId?: string };

/**
 * Props for the own sidebar shell. Core fields are required; the remaining fields are accepted so
 * existing callers (which pass the wider legacy sidebar layout) type-check unchanged.
 */
export type SidebarProps = {
  serverName: string;
  agents: readonly AgentProfile[];
  activeAgentId: string;
  pinnedItems: readonly SidebarPinnedItem[];
  onPin: (item: SidebarPinnedItem) => void;
  onUnpin: (item: SidebarPinnedItem) => void;
  onReorderPinned: (items: SidebarPinnedItem[]) => void;
  onSelectAgent: (id: string) => void;
  /** The saved avatar of the bot behind a profile id, for the pinned tiles. */
  avatarOf?: (id: string) => BotAvatarSummary | undefined;
  onEditAgent?: (id: string) => void;
  onDeleteAgent?: (id: string) => Promise<void>;
  createSupported?: boolean;
  deleteSupported?: boolean;
  deleteDescription?: string;
  onCreateAgent?: () => void;
  onOpenServerSettings?: () => void;
  people?: readonly SidebarPersonCompat[];
  directThreads?: readonly SidebarDirectThreadCompat[];
  activeDirectMemberId?: string | null;
  agentStates?: Readonly<Record<string, SidebarAgentState>>;
  agentMoods?: Readonly<Record<string, string>>;
  layout?: SidebarLayoutCompat;
  collapsedSectionIds?: readonly string[];
  onMutateLayout?: (action: SidebarLayoutCompat) => Promise<void>;
  onToggleSection?: (sectionId: string) => void;
  peopleOrder?: readonly string[];
  onReorderPeople?: (memberIds: string[]) => void;
  onSelectPerson?: (memberId: string) => void;
  compact?: boolean;
  onExpand?: () => void;
  marketplaceSupported?: boolean;
  onOpenSearch?: () => void;
  onOpenMarketplace?: () => void;
  layoutMutable?: boolean;
  onCreateChannel?: () => void;
};

/** One pinned item resolved to its live agent, in pin order. */
export type ResolvedPinnedEntry = { item: SidebarPinnedItem; chat: AgentProfile };

export function createSidebarScope(props: SidebarProps) {
  // Pin order is the order of `pinnedItems`; a pin whose agent is gone (or that is not an agent
  // pin) resolves to nothing, so the pinned strip never shows a stale bot.
  const resolvedPinnedItems = createMemo<ResolvedPinnedEntry[]>(() => {
    const byId = new Map(props.agents.map((agent) => [agent.id, agent]));
    const resolved: ResolvedPinnedEntry[] = [];
    for (const item of props.pinnedItems) {
      if (item.kind !== "agent") continue;
      const chat = byId.get(item.id);
      if (chat !== undefined) resolved.push({ item, chat });
    }
    return resolved;
  });

  const [pendingDelete, setPendingDelete] = createSignal<AgentProfile | null>(null);
  const [deleting, setDeleting] = createSignal(false);
  const [deleteError, setDeleteError] = createSignal<string | null>(null);

  const requestDelete = (agent: AgentProfile): void => {
    setDeleteError(null);
    setPendingDelete(() => agent);
  };

  const cancelDelete = (): void => {
    if (deleting()) return;
    setPendingDelete(null);
    setDeleteError(null);
  };

  const confirmDelete = async (): Promise<void> => {
    const agent = pendingDelete();
    if (agent === null || deleting()) return;
    if (props.onDeleteAgent === undefined) {
      setPendingDelete(null);
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      await props.onDeleteAgent(agent.id);
      setPendingDelete(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  };

  const pin = (item: SidebarPinnedItem): void => props.onPin(item);
  const unpin = (item: SidebarPinnedItem): void => props.onUnpin(item);
  const selectAgent = (id: string): void => props.onSelectAgent(id);
  const editAgent = (id: string): void => props.onEditAgent?.(id);
  const deleteSupported = (): boolean => props.deleteSupported === true;
  const deleteDescription = (): string | undefined => props.deleteDescription;

  return {
    props,
    resolvedPinnedItems,
    pendingDelete,
    requestDelete,
    cancelDelete,
    confirmDelete,
    deleting,
    deleteError,
    // Aliases matching the names earlier sidebar code used for the same transitions.
    openDelete: requestDelete,
    closeDelete: cancelDelete,
    deleteTarget: pendingDelete,
    pin,
    unpin,
    selectAgent,
    editAgent,
    deleteSupported,
    deleteDescription,
  };
}

export type SidebarScope = ReturnType<typeof createSidebarScope>;

export const SidebarScopeContext = createContext<SidebarScope | undefined>(undefined);

export function useSidebarScope(): SidebarScope {
  const scope = useContext(SidebarScopeContext);
  if (scope === undefined) throw new Error("Sidebar scope is unavailable outside Sidebar.");
  return scope;
}
