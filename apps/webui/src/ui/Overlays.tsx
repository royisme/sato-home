// homeAgent's own overlays (k-webui-own): confirm dialog, context menu, tooltip and tabs.
import type { JSX, ValidComponent } from "@solidjs/web";
import { Dynamic, Portal } from "@solidjs/web";
import { createContext, createEffect, createSignal, createUniqueId, onCleanup, Show, useContext } from "solid-js";
import { Button, type ButtonSize, type ButtonVariant } from "./Button";
import { useText } from "./i18n";

type ClassProp = string | Record<string, boolean> | (string | Record<string, boolean> | ClassProp | undefined)[];
export type ConfirmDialogProps = {
  open: boolean;
  tone?: "default" | "danger";
  title: string;
  description?: string;
  confirmLabel: string;
  pendingLabel?: string;
  cancelLabel?: string;
  pending?: boolean;
  initialFocus?: "field" | "confirm" | "cancel";
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
  children?: JSX.Element;
};
export function ConfirmDialog(props: ConfirmDialogProps): JSX.Element {
  const text = useText();
  const titleId = `confirm-title-${createUniqueId()}`;
  const descriptionId = `confirm-desc-${createUniqueId()}`;
  let dialog: HTMLDialogElement | undefined;
  let body: HTMLDivElement | undefined;
  let confirmButton: HTMLButtonElement | undefined;
  let cancelButton: HTMLButtonElement | undefined;
  createEffect(
    () => props.open,
    (open) => {
      const element = dialog;
      if (!open || element === undefined) return undefined;
      queueMicrotask(() => {
        if (!element.isConnected || !props.open) return;
        if (!element.open) element.showModal();
        const field =
          props.initialFocus === "field" ? body?.querySelector<HTMLElement>("input, textarea, select") : null;
        const target = field ?? (props.initialFocus === "cancel" ? cancelButton : confirmButton);
        target?.focus({ preventScroll: true });
      });
      return () => {
        if (element.open) element.close();
      };
    },
  );
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape is handled by the native dialog cancel event.
    <dialog
      class="ui-dialog"
      ref={dialog}
      aria-labelledby={titleId}
      aria-describedby={props.description ? descriptionId : undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (!props.pending) props.onCancel();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !props.pending) props.onCancel();
      }}
    >
      <div class="ui-dialog-content">
        <div class="ui-dialog-head">
          <div class="ui-dialog-copy">
            <h2 id={titleId} class="ui-dialog-title">
              {props.title}
            </h2>
            <Show when={props.description}>
              <p id={descriptionId} class="ui-dialog-description">
                {props.description}
              </p>
            </Show>
          </div>
        </div>
        <Show when={props.children}>
          <div ref={body}>{props.children}</div>
        </Show>
        <Show when={props.error}>
          <p class="ui-field-error" role="alert">
            {props.error}
          </p>
        </Show>
        <div class="ui-dialog-actions">
          <Button
            variant="ghost"
            type="button"
            disabled={props.pending}
            ref={(el: HTMLButtonElement) => {
              cancelButton = el;
            }}
            onClick={() => {
              if (!props.pending) props.onCancel();
            }}
          >
            {props.cancelLabel ?? text.t("common.cancel")}
          </Button>
          <Button
            variant={props.tone === "danger" ? "danger" : "default"}
            type="button"
            loading={props.pending}
            loadingLabel={props.pendingLabel}
            ref={(el: HTMLButtonElement) => {
              confirmButton = el;
            }}
            onClick={() => {
              if (!props.pending) void props.onConfirm();
            }}
          >
            {props.confirmLabel}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
type ContextMenuContextValue = {
  open: () => boolean;
  position: () => { x: number; y: number };
  openAt: (x: number, y: number) => void;
  close: () => void;
};
const ContextMenuContext = createContext<ContextMenuContextValue>();
export const ContextMenu = {
  Root(props: { modal?: boolean; children?: JSX.Element }): JSX.Element {
    const [open, setOpen] = createSignal(false);
    const [position, setPosition] = createSignal({ x: 0, y: 0 });
    const context: ContextMenuContextValue = {
      open,
      position,
      openAt: (x, y) => {
        setPosition({ x, y });
        setOpen(true);
      },
      close: () => setOpen(false),
    };
    return <ContextMenuContext value={context}>{props.children}</ContextMenuContext>;
  },
  Trigger(props: {
    as?: "div" | "button";
    type?: "button" | "submit";
    class?: ClassProp;
    "aria-pressed"?: "true" | "false";
    onClick?: JSX.EventHandlerUnion<HTMLElement, MouseEvent>;
    children?: JSX.Element;
  }): JSX.Element {
    const ctx = useContext(ContextMenuContext);
    const openMenu = (event: MouseEvent) => {
      event.preventDefault();
      ctx.openAt(event.clientX, event.clientY);
    };
    return (
      <Dynamic
        component={props.as ?? "div"}
        type={props.as === "button" ? (props.type ?? "button") : undefined}
        class={props.class}
        aria-pressed={props["aria-pressed"]}
        onClick={props.onClick}
        onContextMenu={openMenu}
      >
        {props.children}
      </Dynamic>
    );
  },
  Portal(props: { children?: JSX.Element }): JSX.Element {
    return <Portal>{props.children}</Portal>;
  },
  Content(props: { class?: string; "aria-label"?: string; children?: JSX.Element }): JSX.Element {
    const ctx = useContext(ContextMenuContext);
    let menu: HTMLDivElement | undefined;
    const [size, setSize] = createSignal({ width: 0, height: 0 });
    createEffect(
      () => ctx.open(),
      (open) => {
        if (!open) return undefined;
        queueMicrotask(() => {
          if (menu !== undefined) setSize({ width: menu.offsetWidth, height: menu.offsetHeight });
        });
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          ctx.close();
        };
        const onPointerDown = (event: PointerEvent) => {
          const target = event.target;
          if (target instanceof Node && menu?.contains(target)) return;
          ctx.close();
        };
        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("pointerdown", onPointerDown, true);
        return () => {
          document.removeEventListener("keydown", onKeyDown);
          document.removeEventListener("pointerdown", onPointerDown, true);
        };
      },
    );
    const clampAt = (value: number, span: number, limit: number) => {
      if (typeof window === "undefined") return value;
      return Math.max(8, Math.min(value, Math.max(8, limit - span - 8)));
    };
    const left = () => clampAt(ctx.position().x, size().width, typeof window === "undefined" ? 0 : window.innerWidth);
    const top = () => clampAt(ctx.position().y, size().height, typeof window === "undefined" ? 0 : window.innerHeight);
    return (
      <Show when={ctx.open()}>
        <div
          ref={menu}
          role="menu"
          class={["agent-context-menu", props.class]}
          aria-label={props["aria-label"]}
          style={`left: ${left()}px; top: ${top()}px;`}
        >
          {props.children}
        </div>
      </Show>
    );
  },
  Item(props: { class?: ClassProp; disabled?: boolean; onSelect?: () => void; children?: JSX.Element }): JSX.Element {
    const ctx = useContext(ContextMenuContext);
    return (
      <button
        type="button"
        role="menuitem"
        class={["ui-context-item", props.class]}
        disabled={props.disabled}
        onClick={() => {
          if (props.disabled) return;
          props.onSelect?.();
          ctx.close();
        }}
      >
        {props.children}
      </button>
    );
  },
};
type TooltipPlacement = "top" | "bottom" | "left" | "right";
type TooltipContextValue = {
  open: () => boolean;
  setOpen: (open: boolean) => void;
  trigger: () => HTMLElement | undefined;
  setTrigger: (element: HTMLElement | undefined) => void;
  placement: () => TooltipPlacement;
  gutter: () => number;
  openDelay: () => number;
  closeDelay: () => number;
};
const TooltipContext = createContext<TooltipContextValue>();
export const Tooltip = {
  Root(props: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    placement?: TooltipPlacement;
    gutter?: number;
    openDelay?: number;
    closeDelay?: number;
    children?: JSX.Element;
  }): JSX.Element {
    const [internalOpen, setInternalOpen] = createSignal(false);
    const [trigger, setTrigger] = createSignal<HTMLElement | undefined>(undefined);
    const open = () => props.open ?? internalOpen();
    const setOpen = (next: boolean) => {
      if (props.open === undefined) setInternalOpen(next);
      props.onOpenChange?.(next);
    };
    const context: TooltipContextValue = {
      open,
      setOpen,
      trigger,
      setTrigger,
      placement: () => props.placement ?? "top",
      gutter: () => props.gutter ?? 8,
      openDelay: () => props.openDelay ?? 250,
      closeDelay: () => props.closeDelay ?? 75,
    };
    return <TooltipContext value={context}>{props.children}</TooltipContext>;
  },
  Trigger(props: {
    as?: ValidComponent;
    ref?: HTMLElement | ((el: HTMLElement) => void);
    class?: ClassProp;
    variant?: ButtonVariant;
    size?: ButtonSize;
    "aria-label"?: string;
    onClick?: JSX.EventHandlerUnion<HTMLElement, MouseEvent>;
    children?: JSX.Element;
  }): JSX.Element {
    const ctx = useContext(TooltipContext);
    let element: HTMLElement | undefined;
    let timer: number | undefined;
    const clearTimer = () => {
      if (timer !== undefined && typeof window !== "undefined") window.clearTimeout(timer);
      timer = undefined;
    };
    const schedule = (next: boolean) => {
      clearTimer();
      const delay = typeof window === "undefined" ? 0 : next ? ctx.openDelay() : ctx.closeDelay();
      if (delay <= 0) return ctx.setOpen(next);
      timer = window.setTimeout(() => ctx.setOpen(next), delay);
    };
    const show = () => schedule(true);
    const hide = () => schedule(false);
    const detach = (el: HTMLElement) => {
      el.removeEventListener("pointerenter", show);
      el.removeEventListener("pointerleave", hide);
      el.removeEventListener("focusin", show);
      el.removeEventListener("focusout", hide);
    };
    const register = (el: HTMLElement) => {
      if (element !== undefined && element !== el) detach(element);
      element = el;
      ctx.setTrigger(el);
      el.addEventListener("pointerenter", show);
      el.addEventListener("pointerleave", hide);
      el.addEventListener("focusin", show);
      el.addEventListener("focusout", hide);
    };
    onCleanup(() => {
      clearTimer();
      if (element !== undefined) detach(element);
      ctx.setTrigger(undefined);
    });
    return (
      <Dynamic
        component={props.as ?? "button"}
        ref={[props.ref, register]}
        class={[props.as === undefined ? "ui-tooltip-trigger" : undefined, props.class]}
        variant={props.variant}
        size={props.size}
        aria-label={props["aria-label"]}
        onClick={props.onClick}
      >
        {props.children}
      </Dynamic>
    );
  },
  Portal(props: { children?: JSX.Element }): JSX.Element {
    return <Portal>{props.children}</Portal>;
  },
  Content(props: { class?: string; "data-placement"?: string; children?: JSX.Element }): JSX.Element {
    const ctx = useContext(TooltipContext);
    const tooltipStyle = () => {
      const el = ctx.trigger();
      if (el === undefined || typeof window === "undefined") return undefined;
      const rect = el.getBoundingClientRect();
      const gutter = ctx.gutter();
      const placement = ctx.placement();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const position: Record<TooltipPlacement, string> = {
        top: `${centerX}px; top: ${rect.top - gutter}px; transform: translate(-50%, -100%)`,
        bottom: `${centerX}px; top: ${rect.bottom + gutter}px; transform: translate(-50%, 0)`,
        left: `${rect.left - gutter}px; top: ${centerY}px; transform: translate(-100%, -50%)`,
        right: `${rect.right + gutter}px; top: ${centerY}px; transform: translate(0, -50%)`,
      };
      return `left: ${position[placement]};`;
    };
    return (
      <Show when={ctx.open()}>
        <Portal>
          <div
            role="tooltip"
            class={["ui-tooltip", props.class]}
            data-placement={props["data-placement"] ?? ctx.placement()}
            style={tooltipStyle()}
          >
            {props.children}
          </div>
        </Portal>
      </Show>
    );
  },
};
type TabsContextValue = {
  value: () => string;
  onChange: (value: string) => void;
  orientation: () => "horizontal" | "vertical";
};
const TabsContext = createContext<TabsContextValue>();
export const Tabs = {
  Root(props: {
    value: string;
    onChange: (value: string) => void;
    orientation?: "horizontal" | "vertical";
    class?: string;
    children?: JSX.Element;
  }): JSX.Element {
    const context: TabsContextValue = {
      value: () => props.value,
      onChange: props.onChange,
      orientation: () => props.orientation ?? "horizontal",
    };
    return (
      <TabsContext value={context}>
        <div class={["ui-tabs", props.class]} data-orientation={context.orientation()}>
          {props.children}
        </div>
      </TabsContext>
    );
  },
  List(props: { class?: string; "aria-label"?: string; children?: JSX.Element }): JSX.Element {
    const ctx = useContext(TabsContext);
    return (
      <div
        role="tablist"
        aria-label={props["aria-label"]}
        aria-orientation={ctx.orientation()}
        class={["ui-tabs-list", props.class]}
      >
        {props.children}
      </div>
    );
  },
  Trigger(props: {
    class?: string;
    value: string;
    "aria-current"?: "page" | undefined;
    children?: JSX.Element;
  }): JSX.Element {
    const ctx = useContext(TabsContext);
    const active = () => ctx.value() === props.value;
    return (
      <button
        type="button"
        role="tab"
        aria-selected={active() ? "true" : "false"}
        aria-current={props["aria-current"]}
        data-selected={active() ? "" : undefined}
        class={["ui-tabs-trigger", props.class]}
        onClick={() => ctx.onChange(props.value)}
      >
        {props.children}
      </button>
    );
  },
  Content(props: { value: string; class?: string; "data-tab"?: string; children?: JSX.Element }): JSX.Element {
    const ctx = useContext(TabsContext);
    const active = () => ctx.value() === props.value;
    return (
      <Show when={active()}>
        <div
          role="tabpanel"
          class={["ui-tabs-content", props.class]}
          data-tab={props["data-tab"]}
          data-selected={active() ? "" : undefined}
        >
          {props.children}
        </div>
      </Show>
    );
  },
};
