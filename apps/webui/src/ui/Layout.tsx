// homeAgent's own layout primitives (k-webui-own): item rows, settings sections,
// markers and keyboard hints. No external UI library.
import type { JSX } from "@solidjs/web";
import { createUniqueId, Show } from "solid-js";

export function ItemGroup(props: { class?: string; children?: JSX.Element }): JSX.Element {
  return <div class={["ui-item-group", props.class]}>{props.children}</div>;
}

export function Item(props: { class?: string; children?: JSX.Element }): JSX.Element {
  return <div class={["ui-item", props.class]}>{props.children}</div>;
}

export function ItemMedia(props: { class?: string; children?: JSX.Element }): JSX.Element {
  return <div class={["ui-item-media", props.class]}>{props.children}</div>;
}

export function ItemContent(props: { class?: string; children?: JSX.Element }): JSX.Element {
  return <div class={["ui-item-content", props.class]}>{props.children}</div>;
}

export function ItemTitle(props: { class?: string; children?: JSX.Element }): JSX.Element {
  return <strong class={["ui-item-title", props.class]}>{props.children}</strong>;
}

export function ItemDescription(props: { class?: string; children?: JSX.Element }): JSX.Element {
  return <span class={["ui-item-description", props.class]}>{props.children}</span>;
}

export function ItemActions(props: { class?: string; children?: JSX.Element }): JSX.Element {
  return <div class={["ui-item-actions", props.class]}>{props.children}</div>;
}

export function SettingsSection(props: {
  title: string;
  description?: string;
  class?: string;
  children?: JSX.Element;
}): JSX.Element {
  const headingId = `settings-section-${createUniqueId()}`;
  return (
    <section class={["ui-settings-section", props.class]} aria-labelledby={headingId}>
      <div class="ui-settings-section-header">
        <div class="ui-settings-section-copy">
          <h3 id={headingId} class="ui-settings-section-heading">
            {props.title}
          </h3>
          <Show when={props.description}>
            <p class="ui-settings-section-description">{props.description}</p>
          </Show>
        </div>
      </div>
      {props.children}
    </section>
  );
}

export function Marker(props: {
  class?: string;
  role?: JSX.HTMLAttributes<HTMLDivElement>["role"];
  "aria-label"?: string;
  children?: JSX.Element;
}): JSX.Element {
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: Marker's role prop carries its ARIA semantics.
    <div class={["ui-marker", props.class]} role={props.role ?? "group"} aria-label={props["aria-label"]}>
      {props.children}
    </div>
  );
}

export function MarkerContent(props: { class?: string; children?: JSX.Element }): JSX.Element {
  return <span class={["ui-marker-content", props.class]}>{props.children}</span>;
}

export function Kbd(props: { class?: string; children?: JSX.Element }): JSX.Element {
  return <kbd class={["ui-kbd", props.class]}>{props.children}</kbd>;
}
