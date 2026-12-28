// Settings' read-only Capabilities section (k-webui-workdesk-1): the status of the five owner-only Wave 4
// capabilities (tool batches, the desktop helper, the browser preview, the encrypted relay and Discord) from
// `GET /api/workdesk/capabilities`, read when the section opens and on the header's Refresh (`reads`). Each card shows a badge and the
// safe facts the gateway gives (a mode, a profile name, counts, whether a token is set); nothing here can switch
// a capability, because those switches are the owner's on the Mac. `CapabilitiesView` only renders.
//
// Callers: `Settings.tsx` renders `CapabilitiesPage` in its Capabilities section.
import { createEffect, createSignal, onCleanup } from "solid-js";
import type { ChatApiDeps } from "./api";
import { SessionExpired } from "./modelsApi";
import { type Locale, ourText, type TextKey } from "./text";
import { Button } from "./ui";
import { type Capabilities, fetchCapabilities } from "./workdeskApi";

export type CapabilityBadge = "enabled" | "off" | "needsToken" | "needsHelper";
export type CapabilitiesState =
  | { kind: "loading" }
  | { kind: "expired" }
  | { kind: "error"; reason: string }
  | { kind: "ready"; capabilities: Capabilities };

const BADGE_TEXT: Record<CapabilityBadge, TextKey> = {
  enabled: "caps.enabled",
  off: "caps.off",
  needsToken: "caps.needsToken",
  needsHelper: "caps.needsHelper",
};

type Card = { id: keyof Capabilities; title: TextKey; badge: CapabilityBadge; facts: string[] };

/** The badge of each capability: off unless enabled, then what it still lacks, else enabled. */
export function badgesOf(caps: Capabilities): Record<keyof Capabilities, CapabilityBadge> {
  const helper = (on: boolean, configured: boolean): CapabilityBadge =>
    !on ? "off" : configured ? "enabled" : "needsHelper";
  const token = (on: boolean, tokenSet: boolean): CapabilityBadge =>
    !on ? "off" : tokenSet ? "enabled" : "needsToken";
  return {
    ptc: caps.ptc.enabled ? "enabled" : "off",
    desktop: helper(caps.desktop.enabled, caps.desktop.configured),
    browser: helper(caps.browser.enabled, caps.browser.configured),
    relay: token(caps.relay.enabled && caps.relay.mode !== "off", caps.relay.tokenSet),
    discord: token(caps.discord.enabled, caps.discord.tokenSet),
  };
}

function cardsOf(locale: Locale, caps: Capabilities): Card[] {
  const t = (key: TextKey, values?: Record<string, string | number>) => ourText(locale, key, values);
  const yes = (value: boolean) => t(value ? "caps.yes" : "caps.no");
  const badges = badgesOf(caps);
  return [
    { id: "ptc", title: "caps.ptc", badge: badges.ptc, facts: [t("caps.fact.ptc")] },
    {
      id: "desktop",
      title: "caps.desktop",
      badge: badges.desktop,
      facts: [
        t("caps.fact.apps", { n: caps.desktop.allowedAppCount }),
        t("caps.fact.osPerms", { value: yes(caps.desktop.osPermissionsGranted) }),
      ],
    },
    {
      id: "browser",
      title: "caps.browser",
      badge: badges.browser,
      facts: [
        t("caps.fact.profile", { value: caps.browser.profileName }),
        t("caps.fact.origins", { n: caps.browser.allowedOriginCount }),
      ],
    },
    {
      id: "relay",
      title: "caps.relay",
      badge: badges.relay,
      facts: [
        t("caps.fact.mode", { value: caps.relay.mode }),
        t("caps.fact.room", { value: yes(caps.relay.roomConfigured) }),
        t("caps.fact.token", { value: yes(caps.relay.tokenSet) }),
      ],
    },
    {
      id: "discord",
      title: "caps.discord",
      badge: badges.discord,
      facts: [
        t("caps.fact.token", { value: yes(caps.discord.tokenSet) }),
        t("caps.fact.dms", { value: yes(caps.discord.allowDMs) }),
        t("caps.fact.allow", {
          users: caps.discord.allowedUserCount,
          guilds: caps.discord.allowedGuildCount,
          channels: caps.discord.allowedChannelCount,
        }),
      ],
    },
  ];
}

export function CapabilitiesView(props: {
  locale: Locale;
  state: CapabilitiesState;
  onRetry: () => void;
  onReload: () => void;
}) {
  const t = (key: TextKey, values?: Record<string, string>) => ourText(props.locale, key, values);
  const state = () => props.state;
  const cards = () => {
    const now = state();
    return now.kind === "ready" ? cardsOf(props.locale, now.capabilities) : [];
  };
  const failure = () => {
    const now = state();
    return now.kind === "error" ? now.reason : null;
  };
  return (
    <div class="caps-page">
      <p class="caps-note">{t("caps.note")}</p>
      {state().kind === "loading" ? (
        <p class="caps-status" role="status">
          {t("caps.loading")}
        </p>
      ) : null}
      {state().kind === "expired" ? (
        <div class="caps-error">
          <p class="ui-field-error" role="alert">
            {t("models.expired")}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={props.onReload}>
            {t("models.reload")}
          </Button>
        </div>
      ) : null}
      {failure() === null ? null : (
        <div class="caps-error">
          <p class="ui-field-error" role="alert">
            {t("caps.failed", { reason: failure() ?? "" })}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={props.onRetry}>
            {t("caps.retry")}
          </Button>
        </div>
      )}
      <div class="caps-grid">
        {cards().map((card) => (
          <section class="caps-card" data-capability={card.id} aria-label={t(card.title)}>
            <header class="caps-card-head">
              <h3 class="caps-card-title">{t(card.title)}</h3>
              <span class="caps-badge" data-badge={card.badge}>
                {t(BADGE_TEXT[card.badge])}
              </span>
            </header>
            <ul class="caps-facts">
              {card.facts.map((fact) => (
                <li>{fact}</li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

export function CapabilitiesPage(props: { locale: Locale; deps: ChatApiDeps; reads: number }) {
  const [state, setState] = createSignal<CapabilitiesState>({ kind: "loading" });
  let live = true;
  let generation = 0;
  onCleanup(() => {
    live = false;
  });
  const load = () => {
    generation += 1;
    const mine = generation;
    setState({ kind: "loading" });
    fetchCapabilities(props.deps)
      .then((capabilities) => {
        if (live && mine === generation) setState({ kind: "ready", capabilities });
      })
      .catch((failure: unknown) => {
        if (!live || mine !== generation) return;
        if (failure instanceof SessionExpired) setState({ kind: "expired" });
        else setState({ kind: "error", reason: failure instanceof Error ? failure.message : String(failure) });
      });
  };
  createEffect(() => props.reads, load);
  return (
    <CapabilitiesView locale={props.locale} state={state()} onRetry={load} onReload={() => window.location.reload()} />
  );
}
