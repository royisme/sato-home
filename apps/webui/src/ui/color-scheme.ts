// Colour scheme synchronizer for homeAgent's own WebUI (k-webui-own):
// reads the active appearance choice (`system` | `light` | `dark`), listens to OS
// `prefers-color-scheme: light` changes, and writes `document.documentElement.dataset.colorScheme`.
//
// Callers: `main.tsx` initializes it once; `scheme.ts` triggers `refresh()` when the owner switches theme.
import type { AppAppearance } from "./contracts";

export type ResolvedScheme = "light" | "dark";

export type ColorSchemeSync = {
  refresh: () => void;
  dispose: () => void;
};

/** Synchronizes `document.documentElement.dataset.colorScheme` with `getAppearance()` and OS preference. */
export function syncColorScheme(getAppearance: () => AppAppearance): ColorSchemeSync {
  const media =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: light)")
      : null;

  const apply = () => {
    if (typeof document === "undefined") return;
    const choice = getAppearance();
    const resolved: ResolvedScheme = choice === "system" ? (media?.matches ? "light" : "dark") : choice;
    document.documentElement.dataset.colorScheme = resolved;
  };

  apply();
  media?.addEventListener("change", apply);
  return {
    refresh: apply,
    dispose: () => media?.removeEventListener("change", apply),
  };
}
