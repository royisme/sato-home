// Purpose: the widget document (k-webui-genui-1) carries the strict CSP, both theme variable sets, the height
// report and `sendPrompt`, keeps the fragment unchanged, cannot end its bootstrap script early, and masks every
// value ever typed into a password field, an emptied or retyped one included (K12).
import { describe, expect, it } from "vitest";
import { assembleWidgetDocument, SECRET_MASK, SECRET_TRACKER_SOURCE, WIDGET_CSP } from "../src/genui/assembleDocument";

type Tracker = { observe(key: unknown, value: string): void; redact(text: string): string };
// The frame's own tracker source, run here as the frame runs it.
const made: unknown = new Function(`${SECRET_TRACKER_SOURCE}; return createSecretTracker;`)();
const isFactory = (value: unknown): value is () => Tracker => typeof value === "function";
if (!isFactory(made)) throw new Error("the tracker source defines no factory");
const createTracker = made;

describe("assembleWidgetDocument", () => {
  it("sets the strict CSP with no network source", () => {
    const doc = assembleWidgetDocument("<p>hi</p>", false);
    expect(WIDGET_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;",
    );
    expect(doc).toContain(`<meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">`);
    expect(WIDGET_CSP).not.toMatch(/https?:|connect-src|\*/);
  });

  it("starts in the theme asked and carries both variable sets", () => {
    const light = assembleWidgetDocument("<p>x</p>", false);
    const dark = assembleWidgetDocument("<p>x</p>", true);
    expect(light).toContain('<html data-theme="light">');
    expect(dark).toContain('<html data-theme="dark">');
    for (const name of [
      "--background",
      "--foreground",
      "--card",
      "--primary",
      "--muted-foreground",
      "--border",
      "--chart-5",
      "--radius",
      "--font-mono",
    ]) {
      expect(light).toContain(`${name}:`);
    }
    expect(light).toContain(':root[data-theme="dark"]');
  });

  it("reports its height and defines sendPrompt", () => {
    const doc = assembleWidgetDocument("<p>x</p>", false);
    expect(doc).toContain("ResizeObserver");
    expect(doc).toContain('type: "widget-resize"');
    expect(doc).toContain("elementCount");
    expect(doc).toContain("window.sendPrompt");
    expect(doc).toContain('type: "send-prompt"');
  });

  it("puts the fragment in unchanged, and only one script element ends in the head", () => {
    const fragment = '<div class="card"><script>window.sendPrompt("a")</script></div>';
    const doc = assembleWidgetDocument(fragment, false);
    expect(doc).toContain(`<div id="widget-root">${fragment}</div>`);
    const head = doc.slice(0, doc.indexOf("</head>"));
    expect(head.match(/<\/script/gi)).toHaveLength(1);
  });
});

describe("the password tracker", () => {
  it("masks the value typed into a field", () => {
    const tracker = createTracker();
    tracker.observe("f", "h");
    tracker.observe("f", "hunter2");
    expect(tracker.redact("my password is hunter2")).toBe(`my password is ${SECRET_MASK}`);
  });

  it("still masks a value after the field was emptied or retyped", () => {
    const tracker = createTracker();
    tracker.observe("f", "first-secret");
    tracker.observe("f", "");
    tracker.observe("f", "other");
    expect(tracker.redact("first-secret and other")).toBe(`${SECRET_MASK} and ${SECRET_MASK}`);
  });

  it("masks the longest value first and leaves clean text alone", () => {
    const tracker = createTracker();
    tracker.observe("a", "abc");
    tracker.observe("b", "abcdef");
    expect(tracker.redact("abcdef abc xyz")).toBe(`${SECRET_MASK} ${SECRET_MASK} xyz`);
    expect(createTracker().redact("nothing typed")).toBe("nothing typed");
  });
});
