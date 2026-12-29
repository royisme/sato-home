// homeAgent's context menu (k-webui-own): opened by a right click, or by a button's press or key (k-artifacts-2),
// which moves the focus to its first item and gets it back on Escape.
//
// Callers: the sidebar's rows and `Rail.tsx`'s More.
import type { JSX } from "@solidjs/web";
import { Dynamic, Portal } from "@solidjs/web";
import { createContext, createEffect, createSignal, Show, useContext } from "solid-js";

type ClassProp = string | Record<string, boolean> | (string | Record<string, boolean> | ClassProp | undefined)[];
type ContextMenuContextValue = {
  open: () => boolean;
  position: () => { x: number; y: number };
  openAt: (x: number, y: number) => void;
  /** Opens from a button, which gets the focus back on Escape. */
  openFrom: (button: HTMLElement) => void;
  opener: () => HTMLElement | undefined;
  close: () => void;
};
const ContextMenuContext = createContext<ContextMenuContextValue>();
export const ContextMenu = {
  Root(props: { modal?: boolean; children?: JSX.Element }): JSX.Element {
    const [open, setOpen] = createSignal(false);
    const [position, setPosition] = createSignal({ x: 0, y: 0 });
    let opener: HTMLElement | undefined;
    const context: ContextMenuContextValue = {
      open,
      position,
      openAt: (x, y) => {
        opener = undefined;
        setPosition({ x, y });
        setOpen(true);
      },
      openFrom: (button) => {
        opener = button;
        const box = button.getBoundingClientRect();
        setPosition({ x: box.right, y: box.bottom });
        setOpen(true);
      },
      opener: () => opener,
      close: () => setOpen(false),
    };
    return <ContextMenuContext value={context}>{props.children}</ContextMenuContext>;
  },
  Trigger(props: {
    as?: "div" | "button";
    type?: "button" | "submit";
    class?: ClassProp;
    "aria-pressed"?: "true" | "false";
    "aria-current"?: "page";
    "aria-label"?: string;
    title?: string;
    /** A press (a click, Enter or Space) opens the menu and closes it again. */
    press?: boolean;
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
        aria-current={props["aria-current"]}
        aria-label={props["aria-label"]}
        title={props.title}
        aria-haspopup={props.press === true ? "menu" : undefined}
        aria-expanded={props.press === true ? (ctx.open() ? "true" : "false") : undefined}
        onClick={
          props.press === true
            ? (event: MouseEvent & { currentTarget: HTMLElement }) => {
                if (ctx.open()) ctx.close();
                else ctx.openFrom(event.currentTarget);
              }
            : props.onClick
        }
        onContextMenu={openMenu}
      >
        {props.children}
      </Dynamic>
    );
  },
  Portal(props: { children?: JSX.Element }): JSX.Element {
    return <Portal>{props.children}</Portal>;
  },
  /** With `placed`, the caller's CSS says where the menu stands. */
  Content(props: { class?: string; "aria-label"?: string; placed?: boolean; children?: JSX.Element }): JSX.Element {
    const ctx = useContext(ContextMenuContext);
    let menu: HTMLDivElement | undefined;
    const [size, setSize] = createSignal({ width: 0, height: 0 });
    createEffect(
      () => ctx.open(),
      (open) => {
        if (!open) return undefined;
        queueMicrotask(() => {
          if (menu === undefined) return;
          setSize({ width: menu.offsetWidth, height: menu.offsetHeight });
          if (ctx.opener() !== undefined) menu.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
        });
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          ctx.close();
          ctx.opener()?.focus();
        };
        const onPointerDown = (event: PointerEvent) => {
          const target = event.target;
          // The opener closes the menu by its own press.
          if (target instanceof Node && (menu?.contains(target) || ctx.opener()?.contains(target))) return;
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
    // A menu opened from a button hangs under it, their right edges together.
    const anchor = () => ctx.position().x - (ctx.opener() === undefined ? 0 : size().width);
    const left = () => clampAt(anchor(), size().width, typeof window === "undefined" ? 0 : window.innerWidth);
    const top = () => clampAt(ctx.position().y, size().height, typeof window === "undefined" ? 0 : window.innerHeight);
    return (
      <Show when={ctx.open()}>
        <div
          ref={menu}
          role="menu"
          class={["agent-context-menu", props.class]}
          aria-label={props["aria-label"]}
          style={props.placed === true ? undefined : `left: ${left()}px; top: ${top()}px;`}
        >
          {props.children}
        </div>
      </Show>
    );
  },
  Item(props: {
    class?: ClassProp;
    disabled?: boolean;
    /** The page the menu's owner stands on. */
    current?: boolean;
    onSelect?: () => void;
    children?: JSX.Element;
  }): JSX.Element {
    const ctx = useContext(ContextMenuContext);
    return (
      <button
        type="button"
        role="menuitem"
        class={["ui-context-item", props.class]}
        aria-current={props.current === true ? "page" : undefined}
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
