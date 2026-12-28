// The chat app's entry (k-webui-1, k-webui-3): one locale for openbot's catalogs and ours (the
// language saved in Settings, else the browser's), openbot's colour scheme (the address's `?scheme=`,
// else the one saved in Settings, else the system's), and the app in openbot's text provider. A new
// scheme applies at once; a new language is saved and the page reloads, because the locale is fixed here.
//
// Callers: `index.html`.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { App } from "./App";
import { readAppearance, readLanguage, writeAppearance, writeLanguage } from "./prefs";
import type { SettingsChoices } from "./Settings";
import { schemeChoice } from "./scheme";
import { chosenLocale } from "./text";
import { syncColorScheme, TextProvider } from "./ui";
import "./styles.css";

const storage = window.localStorage;
const language = readLanguage(storage);
const locale = chosenLocale(language, navigator.language);
document.documentElement.lang = locale;
const [appearance, setAppearance] = createSignal(readAppearance(storage));
const scheme = syncColorScheme(() => schemeChoice(window.location.search, appearance()));

const choices: SettingsChoices = {
  appearance,
  setAppearance: (next) => {
    writeAppearance(storage, next);
    setAppearance(next);
    flush();
    scheme.refresh();
  },
  language,
  setLanguage: (next) => {
    if (next === language) return;
    writeLanguage(storage, next);
    window.location.reload();
  },
};

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root");
render(
  () => (
    <TextProvider locale={locale}>
      <App locale={locale} choices={choices} />
    </TextProvider>
  ),
  root,
);
