// homeAgent's own buttons (k-webui-own): native button with variant/size classes,
// loading state and an accessible icon-only wrapper. No external UI library.
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";

export type ButtonVariant = "default" | "secondary" | "outline" | "ghost" | "danger";
export type ButtonSize = "xs" | "sm" | "md" | "icon" | "icon-xs" | "icon-sm";

type ClassProp = string | Record<string, boolean> | (string | Record<string, boolean> | ClassProp | undefined)[];

export type ButtonProps = {
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
  loading?: boolean;
  loadingLabel?: string;
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  class?: ClassProp;
  title?: string;
  "aria-label"?: string;
  "aria-expanded"?: "true" | "false" | boolean;
  "aria-pressed"?: "true" | "false" | boolean;
  "data-current"?: string;
  ref?: HTMLButtonElement | ((el: HTMLButtonElement) => void);
  onClick?: JSX.EventHandlerUnion<HTMLButtonElement, MouseEvent>;
  children?: JSX.Element;
};

export type IconButtonProps = Omit<ButtonProps, "variant" | "fullWidth" | "loading" | "loadingLabel"> & {
  label: string;
  variant?: "ghost" | "outline" | "default";
};

const ariaBoolean = (value: boolean | "true" | "false" | undefined): "true" | "false" | undefined =>
  typeof value === "boolean" ? (value ? "true" : "false") : value;

export function Button(props: ButtonProps): JSX.Element {
  const variant = () => props.variant ?? "default";
  const size = () => props.size ?? "md";
  return (
    <button
      type={props.type ?? "button"}
      class={[
        "ui-button",
        `ui-button-variant-${variant()}`,
        `ui-button-size-${size()}`,
        props.fullWidth && "is-full-width",
        props.class,
      ]}
      data-variant={variant()}
      data-size={size()}
      disabled={Boolean(props.disabled || props.loading)}
      aria-busy={props.loading ? "true" : undefined}
      aria-label={props["aria-label"]}
      aria-expanded={ariaBoolean(props["aria-expanded"])}
      aria-pressed={ariaBoolean(props["aria-pressed"])}
      data-current={props["data-current"]}
      title={props.title}
      ref={props.ref}
      onClick={props.onClick}
    >
      <Show when={props.loading}>
        <span class="ui-button-spinner" aria-hidden="true" />
      </Show>
      {props.loading && props.loadingLabel ? props.loadingLabel : props.children}
    </button>
  );
}

export function IconButton(props: IconButtonProps): JSX.Element {
  return (
    <Button
      variant={props.variant ?? "ghost"}
      size={props.size ?? "icon"}
      disabled={props.disabled}
      type={props.type}
      class={["ui-icon-button", props.class]}
      title={props.label}
      aria-label={props.label}
      aria-expanded={props["aria-expanded"]}
      aria-pressed={props["aria-pressed"]}
      data-current={props["data-current"]}
      ref={props.ref}
      onClick={props.onClick}
    >
      {props.children}
    </Button>
  );
}
