// Own sidebar parts (k-webui-own): the pinned-bots strip, the per-bot context menu, and the
// delete-confirmation dialog, rendered from the scope in `./scope`.
//
// Callers: `Sidebar.tsx` wraps its bots body in `SidebarScopeContext` and renders these parts.
import { For, Show } from "solid-js";
import { BotAvatar } from "../avatar/BotAvatar";
import {
  type AgentProfile,
  ConfirmDialog,
  ContextMenu,
  Pencil,
  Pin,
  PinOff,
  type SidebarPinnedItem,
  Trash2,
  useText,
} from "../ui";
import { useSidebarScope } from "./scope";

/** The pinned-bots strip: avatar tiles in pin order, each with the bot context menu attached. */
export function SidebarPinnedGroup() {
  const scope = useSidebarScope();
  const { t } = useText();
  return (
    <Show when={scope.resolvedPinnedItems().length > 0}>
      <section class="sidebar-chat-group sidebar-pinned-group" aria-label={t("sidebar.pinned")}>
        <ul class="sidebar-pinned-list">
          <For each={scope.resolvedPinnedItems()} keyed={(entry) => entry.chat.id}>
            {(entry) => (
              <li class="sidebar-pinned-item">
                <ContextMenu.Root modal={false}>
                  <ContextMenu.Trigger
                    as="button"
                    type="button"
                    class="sidebar-pinned-tile"
                    aria-pressed={scope.props.activeAgentId === entry().chat.id ? "true" : "false"}
                    onClick={() => scope.selectAgent(entry().chat.id)}
                  >
                    <BotAvatar
                      seed={entry().chat.avatarSeed}
                      name={entry().chat.name}
                      bot={entry().chat.name}
                      config={scope.props.avatarOf?.(entry().chat.id) ?? null}
                      size={40}
                      mood="idle"
                      track="none"
                    />
                    <span class="sidebar-pinned-name" dir="auto">
                      {entry().chat.name}
                    </span>
                  </ContextMenu.Trigger>
                  <SidebarAgentContextMenu agent={entry().chat} pinned={true} />
                </ContextMenu.Root>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}

/** Right-click menu for one bot: pin/unpin, edit when available, and delete when supported. */
export function SidebarAgentContextMenu(props: { agent: AgentProfile; pinned: boolean }) {
  const scope = useSidebarScope();
  const { t } = useText();
  const ref = (): SidebarPinnedItem => ({ kind: "agent", id: props.agent.id });
  const canDelete = () => scope.deleteSupported() && scope.props.onDeleteAgent !== undefined;
  return (
    <ContextMenu.Portal>
      <ContextMenu.Content class="agent-context-menu" aria-label={props.agent.name}>
        <ContextMenu.Item onSelect={() => (props.pinned ? scope.unpin(ref()) : scope.pin(ref()))}>
          <Show when={props.pinned} fallback={<Pin aria-hidden="true" />}>
            <PinOff aria-hidden="true" />
          </Show>
          <span>{props.pinned ? t("common.unpin") : t("common.pin")}</span>
        </ContextMenu.Item>
        <Show when={scope.props.onEditAgent !== undefined}>
          <ContextMenu.Item onSelect={() => scope.editAgent(props.agent.id)}>
            <Pencil aria-hidden="true" />
            <span>{t("common.edit")}</span>
          </ContextMenu.Item>
        </Show>
        <Show when={canDelete()}>
          <ContextMenu.Item onSelect={() => scope.requestDelete(props.agent)}>
            <Trash2 aria-hidden="true" />
            <span>{t("common.delete")}</span>
          </ContextMenu.Item>
        </Show>
      </ContextMenu.Content>
    </ContextMenu.Portal>
  );
}

/** The delete-confirmation dialog for the bot the scope is holding as pending. */
export function SidebarDialogs() {
  const scope = useSidebarScope();
  const { t } = useText();
  return (
    <Show when={scope.pendingDelete()}>
      {(agent) => (
        <ConfirmDialog
          open
          tone="danger"
          title={agent().name}
          description={scope.deleteDescription()}
          confirmLabel={t("common.delete")}
          pendingLabel={t("common.delete")}
          cancelLabel={t("common.cancel")}
          pending={scope.deleting()}
          error={scope.deleteError()}
          onCancel={() => scope.cancelDelete()}
          onConfirm={() => scope.confirmDelete()}
        />
      )}
    </Show>
  );
}
