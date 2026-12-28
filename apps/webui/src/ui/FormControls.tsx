// homeAgent's own form controls (k-webui-own): fields, inputs, native selects,
// checkboxes, text and a small accessible custom listbox backed by Solid context.
import type { JSX } from "@solidjs/web";
import { Dynamic, Portal } from "@solidjs/web";
import { createContext, createEffect, createSignal, For, onCleanup, Show, useContext } from "solid-js";
import { ChevronDown } from "./icons";

type ClassProp = string | Record<string, boolean> | (string | Record<string, boolean> | ClassProp | undefined)[];

export type FieldProps = {
  label: string;
  description?: string;
  error?: string | null;
  required?: boolean;
  class?: string;
  children?: JSX.Element;
};

export function Field(props: FieldProps): JSX.Element {
  return (
    <div class={["ui-field", props.class]} data-invalid={props.error ? "" : undefined}>
      <span class="ui-label">
        {props.label}
        <Show when={props.required}>
          <span class="ui-field-required" aria-hidden="true">
            {" "}
            *
          </span>
        </Show>
      </span>
      {props.children}
      <Show when={props.description}>
        <p class="ui-field-description">{props.description}</p>
      </Show>
      <Show when={props.error}>
        <p class="ui-field-error" role="alert">
          {props.error}
        </p>
      </Show>
    </div>
  );
}

export type InputProps = {
  value?: string;
  onValueChange?: (value: string) => void;
  onInput?: JSX.EventHandlerUnion<HTMLInputElement, InputEvent>;
  type?: string;
  inputmode?: JSX.HTMLAttributes<HTMLInputElement>["inputmode"];
  autocomplete?: string;
  spellcheck?: boolean;
  placeholder?: string;
  disabled?: boolean;
  readonly?: boolean;
  class?: string;
  "aria-label"?: string;
  ref?: HTMLInputElement | ((el: HTMLInputElement) => void);
};

export function Input(props: InputProps): JSX.Element {
  const attachAutocomplete = (element: HTMLInputElement) => {
    if (props.autocomplete === undefined) element.removeAttribute("autocomplete");
    else element.setAttribute("autocomplete", props.autocomplete);
  };
  return (
    <input
      class={["ui-input", props.class]}
      type={props.type ?? "text"}
      value={props.value}
      inputmode={props.inputmode}
      spellcheck={props.spellcheck}
      placeholder={props.placeholder}
      disabled={props.disabled}
      readonly={props.readonly}
      aria-label={props["aria-label"]}
      ref={[props.ref, attachAutocomplete]}
      onInput={(event) => {
        props.onValueChange?.(event.currentTarget.value);
        if (typeof props.onInput === "function") props.onInput(event);
      }}
    />
  );
}

export type TextareaProps = {
  value?: string;
  onValueChange?: (value: string) => void;
  onInput?: JSX.EventHandlerUnion<HTMLTextAreaElement, InputEvent>;
  rows?: number;
  placeholder?: string;
  disabled?: boolean;
  readonly?: boolean;
  class?: string;
  "aria-label"?: string;
};

export function Textarea(props: TextareaProps): JSX.Element {
  return (
    <textarea
      class={["ui-textarea", props.class]}
      value={props.value}
      rows={props.rows}
      placeholder={props.placeholder}
      disabled={props.disabled}
      readonly={props.readonly}
      aria-label={props["aria-label"]}
      onInput={(event) => {
        props.onValueChange?.(event.currentTarget.value);
        if (typeof props.onInput === "function") props.onInput(event);
      }}
    />
  );
}

/** The chosen `<option>` carries `selected`; a `value` left undefined here would show an empty field. */
export type NativeSelectProps = {
  disabled?: boolean;
  class?: string;
  "aria-label"?: string;
  onChange?: JSX.EventHandlerUnion<HTMLSelectElement, Event>;
  children?: JSX.Element;
};

export function NativeSelect(props: NativeSelectProps): JSX.Element {
  return (
    <select
      class={["ui-select", props.class]}
      disabled={props.disabled}
      aria-label={props["aria-label"]}
      onChange={props.onChange}
    >
      {props.children}
    </select>
  );
}

export type ValuePickerProps = {
  label: string;
  value: string;
  options: readonly string[];
  /** The words of an option, in the list and on the row; the option itself without it. */
  text?: (option: string) => string;
  /** The two lines the row shows for the value; without it the option's words on one line. */
  lines?: (option: string) => { name: string; route?: string };
  disabled?: boolean;
  class?: string;
  /** Called on a change; `revert` puts the old value back, when the save failed. */
  onPick: (value: string, revert: () => void) => void;
};

/** A row's value the owner may change (k-webui-settings-1): words and an arrow; the native select lies over them. */
export function ValuePicker(props: ValuePickerProps): JSX.Element {
  const [picked, setPicked] = createSignal<string | null>(null);
  createEffect(
    () => props.value,
    () => {
      setPicked(null);
    },
  );
  const options = () => (props.options.includes(props.value) ? props.options : [props.value, ...props.options]);
  const text = (option: string) => props.text?.(option) ?? option;
  const shown = () => picked() ?? props.value;
  const lines = () => props.lines?.(shown()) ?? { name: text(shown()) };
  return (
    <span class={["ui-value", props.class]} data-disabled={props.disabled ? "" : undefined}>
      <span class="ui-value-text" aria-hidden="true">
        <span class="ui-value-name">{lines().name}</span>
        <Show when={lines().route}>{(route) => <span class="ui-value-route">{route()}</span>}</Show>
      </span>
      <ChevronDown aria-hidden="true" />
      <select
        class="ui-value-select"
        aria-label={props.label}
        title={text(shown())}
        value={props.value}
        disabled={props.disabled}
        onChange={(event) => {
          const element = event.currentTarget;
          const old = props.value;
          if (element.value === old) return;
          setPicked(element.value);
          props.onPick(element.value, () => {
            setPicked(null);
            element.value = old;
          });
        }}
      >
        {options().map((option) => (
          <option value={option} selected={option === props.value}>
            {text(option)}
          </option>
        ))}
      </select>
    </span>
  );
}

/** An on/off setting (k-webui-settings-1): one control that shows its state, never a button that changes its words. */
export function Switch(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      class="ui-switch"
      aria-label={props.label}
      aria-checked={props.checked ? "true" : "false"}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    />
  );
}

export type CheckboxProps = {
  checked?: boolean;
  disabled?: boolean;
  class?: string;
  "aria-label"?: string;
  onChange?: JSX.EventHandlerUnion<HTMLInputElement, Event>;
};

export function Checkbox(props: CheckboxProps): JSX.Element {
  return (
    <input
      type="checkbox"
      class={["ui-checkbox", props.class]}
      checked={props.checked}
      disabled={props.disabled}
      aria-label={props["aria-label"]}
      onChange={props.onChange}
    />
  );
}

export function Label(props: { class?: string; for?: string; children?: JSX.Element }): JSX.Element {
  return (
    <label class={["ui-label", props.class]} for={props.for}>
      {props.children}
    </label>
  );
}

type SelectContextValue = {
  value: () => string;
  options: () => readonly string[];
  items: () => JSX.Element[];
  open: () => boolean;
  setOpen: (open: boolean) => void;
  activeIndex: () => number;
  setActiveIndex: (index: number) => void;
  disabled: () => boolean;
  select: (value: string) => void;
  triggerEl: () => HTMLElement | undefined;
  setTriggerEl: (element: HTMLElement | undefined) => void;
};

const SelectContext = createContext<SelectContextValue>();

export type SelectOptionItem<T> = { rawValue: T };

export type SelectProps<T extends string = string> = {
  options: readonly T[];
  value: T | null;
  onChange: (value: T | null) => void;
  disabled?: boolean;
  itemComponent: (props: { item: SelectOptionItem<T> }) => JSX.Element;
  class?: ClassProp;
  children?: JSX.Element;
};

export function Select<T extends string = string>(props: SelectProps<T>): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [activeIndex, setActiveIndex] = createSignal(0);
  const [triggerEl, setTriggerEl] = createSignal<HTMLElement | undefined>(undefined);
  const context: SelectContextValue = {
    value: () => props.value ?? "",
    options: () => props.options,
    items: () => props.options.map((option) => props.itemComponent({ item: { rawValue: option } })),
    open,
    setOpen,
    activeIndex,
    setActiveIndex,
    disabled: () => Boolean(props.disabled),
    select: (next) => {
      const option = props.options.find((value) => value === next);
      props.onChange(option ?? null);
    },
    triggerEl,
    setTriggerEl,
  };
  return (
    <SelectContext value={context}>
      <div class={["ui-custom-select", props.class]}>{props.children}</div>
    </SelectContext>
  );
}

export function SelectTrigger(props: { "aria-label"?: string; class?: string; children?: JSX.Element }): JSX.Element {
  const ctx = useContext(SelectContext);
  let element: HTMLButtonElement | undefined;

  const openMenu = (direction: number) => {
    if (ctx.disabled()) return;
    const options = ctx.options();
    if (options.length === 0) {
      ctx.setActiveIndex(0);
    } else if (direction < 0) {
      const selected = options.indexOf(ctx.value());
      ctx.setActiveIndex(selected > 0 ? selected - 1 : options.length - 1);
    } else {
      const selected = options.indexOf(ctx.value());
      ctx.setActiveIndex(selected >= 0 ? selected : 0);
    }
    ctx.setOpen(true);
  };

  onCleanup(() => ctx.setTriggerEl(undefined));

  return (
    <button
      type="button"
      class={["ui-custom-select-trigger", props.class]}
      aria-label={props["aria-label"]}
      aria-haspopup="listbox"
      aria-expanded={ctx.open() ? "true" : "false"}
      disabled={ctx.disabled()}
      ref={(el: HTMLButtonElement) => {
        element = el;
        ctx.setTriggerEl(el);
      }}
      onClick={() => {
        if (ctx.disabled()) return;
        if (ctx.open()) ctx.setOpen(false);
        else openMenu(1);
      }}
      onKeyDown={(event) => {
        if (ctx.disabled() || ctx.open()) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          openMenu(event.key === "ArrowUp" ? -1 : 1);
        } else if (event.key === "Escape") {
          element?.blur();
        }
      }}
    >
      {props.children}
      <span class="ui-custom-select-icon" aria-hidden="true">
        <ChevronDown aria-hidden="true" />
      </span>
    </button>
  );
}

export function SelectValue<T extends string = string>(props: {
  children: (state: { selectedOption: () => T }) => JSX.Element;
}): JSX.Element;
export function SelectValue(props: {
  children: (state: { selectedOption: () => string }) => JSX.Element;
}): JSX.Element {
  const ctx = useContext(SelectContext);
  return <span class="ui-custom-select-value">{props.children({ selectedOption: ctx.value })}</span>;
}

export function SelectContent(props: { mount?: HTMLElement; class?: string; children?: JSX.Element }): JSX.Element {
  const ctx = useContext(SelectContext);
  let menu: HTMLDivElement | undefined;

  createEffect(
    () => ctx.open(),
    (open) => {
      if (!open) return undefined;
      const onKeyDown = (event: KeyboardEvent) => {
        const options = ctx.options();
        if (event.key === "Escape") {
          event.preventDefault();
          ctx.setOpen(false);
          ctx.triggerEl()?.focus({ preventScroll: true });
          return;
        }
        if (options.length === 0) return;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          ctx.setActiveIndex((ctx.activeIndex() + 1) % options.length);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          ctx.setActiveIndex((ctx.activeIndex() - 1 + options.length) % options.length);
        } else if (event.key === "Enter" || event.key === " ") {
          const option = options[ctx.activeIndex()];
          if (option !== undefined) {
            event.preventDefault();
            ctx.select(option);
            ctx.setOpen(false);
            ctx.triggerEl()?.focus({ preventScroll: true });
          }
        }
      };
      const onPointerDown = (event: PointerEvent) => {
        const target = event.target;
        if (!(target instanceof Node)) return;
        if (menu?.contains(target) || ctx.triggerEl()?.contains(target)) return;
        ctx.setOpen(false);
      };
      document.addEventListener("keydown", onKeyDown);
      document.addEventListener("pointerdown", onPointerDown, true);
      return () => {
        document.removeEventListener("keydown", onKeyDown);
        document.removeEventListener("pointerdown", onPointerDown, true);
      };
    },
  );

  const menuStyle = () => {
    const el = ctx.triggerEl();
    if (el === undefined || typeof window === "undefined") return undefined;
    const rect = el.getBoundingClientRect();
    return `left: ${rect.left}px; top: ${rect.bottom + 4}px; min-width: ${rect.width}px;`;
  };

  return (
    <Show when={ctx.open()}>
      <Portal mount={props.mount}>
        <div ref={menu} role="listbox" class={["ui-custom-select-menu", props.class]} style={menuStyle()}>
          <Show when={props.children} fallback={<For each={ctx.items()}>{(item) => item}</For>}>
            {props.children}
          </Show>
        </div>
      </Portal>
    </Show>
  );
}

export function SelectItem<T extends string = string>(props: {
  item: SelectOptionItem<T>;
  children?: JSX.Element;
}): JSX.Element {
  const ctx = useContext(SelectContext);
  const raw = () => String(props.item.rawValue);
  const selected = () => ctx.value() === raw();
  const active = () => ctx.options()[ctx.activeIndex()] === raw();
  return (
    <button
      type="button"
      role="option"
      class="ui-custom-select-item"
      aria-selected={selected() ? "true" : "false"}
      data-active={active() ? "" : undefined}
      onClick={() => {
        ctx.select(raw());
        ctx.setOpen(false);
        ctx.triggerEl()?.focus({ preventScroll: true });
      }}
    >
      {props.children}
    </button>
  );
}

export type TextProps = {
  as?: "p" | "span" | "div" | "label";
  tone?: "default" | "muted" | "danger" | "warning";
  variant?: "body" | "body-sm" | "caption" | "label-sm";
  class?: string;
  role?: "alert" | "status";
  "aria-hidden"?: "true" | "false";
  children?: JSX.Element;
};

export function Text(props: TextProps): JSX.Element {
  return (
    <Dynamic
      component={props.as ?? "p"}
      class={["ui-text", props.class]}
      data-tone={props.tone ?? "default"}
      data-variant={props.variant ?? "body"}
      role={props.role}
      aria-hidden={props["aria-hidden"]}
    >
      {props.children}
    </Dynamic>
  );
}
