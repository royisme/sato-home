// The page's colour scheme (k-webui-1, k-webui-3): openbot's dark and light tokens. The address's
// `?scheme=light` or `?scheme=dark` wins; else the scheme saved in Settings; else the system's
// `prefers-color-scheme`. Openbot's `color-scheme.ts` applies the choice and follows the system
// when the choice is `system`.
//
// Callers: `main.tsx` passes `schemeChoice(location.search, saved)` to `syncColorScheme` as a getter,
// so a scheme saved in Settings applies at once. A test does the same with a fake `matchMedia`.
import type { AppAppearance } from "./ui";

/** `light` or `dark` when the query names one, else the saved choice (`system` by default). */
export function schemeChoice(search: string, saved: AppAppearance = "system"): AppAppearance {
  const scheme = new URLSearchParams(search).get("scheme");
  return scheme === "light" || scheme === "dark" ? scheme : saved;
}
