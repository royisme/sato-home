// The document of one inline HTML widget (k-webui-genui-1): the widget's fragment inside a page with a
// strict CSP (no network, no fetch, no outside fonts or images), the page's light and dark theme variables,
// clean base styles, a ResizeObserver that tells the parent its height, and `window.sendPrompt(text)`.
// `sendPrompt` replaces every value ever typed into a password field (also one later emptied, retyped or
// switched to text) with dots before the text leaves the frame (K12). The frame that shows it is sandboxed to
// scripts alone (`WidgetCard.tsx`), so the fragment runs in an opaque origin with no cookies or storage.
//
// Callers: `WidgetCard.tsx`. A test reads the document and runs `SECRET_TRACKER_SOURCE` on its own.

/** The CSP of every widget document: inline script and style only, pictures and fonts only from data. */
export const WIDGET_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";

/** What a tracked password value becomes in a sent prompt. */
export const SECRET_MASK = "••••••";

/**
 * The tracker `sendPrompt` uses, as plain JS source so the frame runs exactly what a test runs.
 * `observe(key, value)` follows one field: a value that does not extend the last one keeps the last one
 * as a secret, so an emptied or retyped field still counts. `redact(text)` keeps every field's current
 * value too, then masks each secret, longest first.
 */
export const SECRET_TRACKER_SOURCE = `function createSecretTracker() {
  var current = new Map();
  var secrets = new Set();
  function keep(value) { if (typeof value === "string" && value !== "") secrets.add(value); }
  return {
    observe: function (key, value) {
      var next = typeof value === "string" ? value : "";
      var last = current.has(key) ? current.get(key) : "";
      if (last !== "" && next.indexOf(last) !== 0) keep(last);
      current.set(key, next);
    },
    redact: function (text) {
      current.forEach(function (value) { keep(value); });
      var list = Array.from(secrets).sort(function (a, b) { return b.length - a.length; });
      var out = String(text);
      list.forEach(function (secret) { out = out.split(secret).join("${SECRET_MASK}"); });
      return out;
    }
  };
}`;

/** The host's bootstrap: theme sync, height reports and `sendPrompt` with password redaction. */
const BOOTSTRAP = `${SECRET_TRACKER_SOURCE}
(function () {
  var tracker = createSecretTracker();
  var ever = new WeakSet();
  function watch(node) {
    if (!node || node.tagName !== "INPUT") return;
    if (node.type === "password") ever.add(node);
    if (ever.has(node)) tracker.observe(node, node.value);
  }
  function watchAll() { document.querySelectorAll("input").forEach(watch); }
  document.addEventListener("input", function (event) { watch(event.target); }, true);
  document.addEventListener("change", function (event) { watch(event.target); }, true);
  new MutationObserver(function (records) {
    records.forEach(function (record) {
      if (record.attributeName === "type" && record.oldValue === "password") ever.add(record.target);
      watch(record.target);
    });
  }).observe(document, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ["type", "value"] });
  window.sendPrompt = function (text) {
    watchAll();
    parent.postMessage({ type: "send-prompt", text: tracker.redact(text == null ? "" : text) }, "*");
  };
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (event.source !== parent || !data || data.type !== "widget-theme") return;
    document.documentElement.setAttribute("data-theme", data.dark ? "dark" : "light");
  });
  function report() {
    var root = document.getElementById("widget-root");
    if (!root) return;
    parent.postMessage({ type: "widget-resize", height: Math.ceil(root.getBoundingClientRect().height),
      elementCount: root.getElementsByTagName("*").length }, "*");
  }
  document.addEventListener("DOMContentLoaded", function () {
    watchAll();
    var root = document.getElementById("widget-root");
    if (root && typeof ResizeObserver === "function") new ResizeObserver(report).observe(root);
    report();
  });
  window.addEventListener("load", report);
})();`;

const LIGHT = `--background:#f9f9f9;--foreground:#19191a;--card:#ffffff;--card-foreground:#19191a;--primary:#078043;
--primary-foreground:#ffffff;--secondary:#f1f1f3;--secondary-foreground:#19191a;--muted:#f1f1f3;--muted-foreground:#5f5f66;
--border:#e0e0e3;--accent:#e3f7e9;--accent-foreground:#19191a;--destructive:#c42b2b;--chart-1:#1f9d8f;
--chart-2:#3b7ddd;--chart-3:#c8772b;--chart-4:#8a7a55;--chart-5:#a05bd0;`;

const DARK = `--background:#1b1f26;--foreground:#f4f4f4;--card:#29303a;--card-foreground:#f4f4f4;--primary:#6dcbdd;
--primary-foreground:#14171c;--secondary:#222831;--secondary-foreground:#f4f4f4;--muted:#222831;--muted-foreground:#adb6c4;
--border:#343c48;--accent:#26404a;--accent-foreground:#f4f4f4;--destructive:#f58a8a;--chart-1:#1f9d8f;
--chart-2:#3b7ddd;--chart-3:#c8772b;--chart-4:#8a7a55;--chart-5:#a05bd0;`;

const BASE_CSS = `:root{${LIGHT}--radius:8px;
--font-sans:"Figtree Variable",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
--font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color-scheme:light}
:root[data-theme="dark"]{${DARK}color-scheme:dark}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent;color:var(--foreground);font:14px/1.5 var(--font-sans)}
#widget-root{padding:12px;overflow-wrap:anywhere}
button{font:inherit;color:var(--primary-foreground);background:var(--primary);border:1px solid transparent;
border-radius:var(--radius);padding:6px 12px;cursor:pointer}
button:hover{filter:brightness(1.08)}button:disabled{opacity:.5;cursor:default}
input,select,textarea{font:inherit;color:var(--foreground);background:var(--background);border:1px solid var(--border);
border-radius:var(--radius);padding:6px 8px}
input:focus,select:focus,textarea:focus,button:focus-visible{outline:2px solid var(--primary);outline-offset:1px}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid var(--border);padding:6px 8px;text-align:left}
th{color:var(--muted-foreground);font-weight:600}
code,pre{font-family:var(--font-mono);font-size:12.5px}code{background:var(--muted);border-radius:4px;padding:1px 4px}
pre{background:var(--muted);border-radius:var(--radius);padding:10px;overflow:auto}
.card{background:var(--card);color:var(--card-foreground);border:1px solid var(--border);border-radius:var(--radius);padding:12px}
.badge{display:inline-block;background:var(--secondary);color:var(--secondary-foreground);border-radius:999px;
padding:1px 8px;font-size:12px}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}`;

/** A script body that cannot end its own element early. */
const safeScript = (source: string): string => source.replace(/<\/(script)/gi, "<\\/$1");

/** The whole document of one widget, its theme first set to `dark`; the fragment goes in unchanged. */
export function assembleWidgetDocument(html: string, dark: boolean): string {
  return [
    `<!doctype html><html data-theme="${dark ? "dark" : "light"}"><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style>${BASE_CSS}</style><script>${safeScript(BOOTSTRAP)}</script></head>`,
    `<body><div id="widget-root">${html}</div></body></html>`,
  ].join("");
}
