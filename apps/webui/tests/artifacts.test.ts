// Purpose: the Artifacts page (k-artifacts-2): its two addresses, which viewer each type gets, an HTML file's text
// reaching only a sandboxed frame, the filters and the folder before equal titles, every state of the design's
// table, "Open room" only for a listed room, and the rail's phone entries. No model is called.
import { renderToString } from "@solidjs/web";
import { createComponent } from "solid-js";
import { describe, expect, it } from "vitest";
import { ArtifactContent } from "../src/artifacts/ArtifactContent";
import { ArtifactDetail } from "../src/artifacts/ArtifactDetail";
import { ArtifactsList } from "../src/artifacts/ArtifactsList";
import { savedLayout } from "../src/artifacts/ArtifactsPage";
import { type Artifact, fetchArtifacts } from "../src/artifacts/artifactsApi";
import { type Content, loadContent } from "../src/artifacts/content";
import type { ListLoad } from "../src/artifacts/listRead";
import {
  type Filters,
  filterArtifacts,
  foldersShown,
  NO_FILTERS,
  parseCsv,
  placeOf,
  roomConvOf,
  subOf,
  textShapeOf,
  viewerOf,
} from "../src/artifacts/model";
import { Rail } from "../src/Rail";
import { convOfHash, libraryHash, libraryOfHash } from "../src/route";

const file = (path: string, over: Partial<Extract<Artifact, { kind: "file" }>> = {}): Artifact => ({
  id: `f:${path}`,
  kind: "file",
  title: path.split("/").at(-1) ?? path,
  path: `/run/${path}`,
  bytes: 2048,
  modifiedAt: 1,
  at: 1,
  conv: "thread:a",
  space: "Balcony",
  ...over,
});
const chart: Artifact = { id: "w:7", kind: "chart", title: "Week", at: 1, conv: "self", space: null };
const noop = () => {};
const url = (path: string) => `/file?path=${path}`;

describe("addresses", () => {
  it("parses the list and one artifact", () => {
    expect(libraryOfHash("#/artifacts")).toEqual({ page: "artifacts", key: null });
    const id = "f:a b/c.md";
    expect(libraryOfHash(libraryHash("artifacts", id))).toEqual({ page: "artifacts", key: id });
    expect(libraryOfHash("#/artifacts/")).toBeNull();
    expect(libraryOfHash("#/artifacts/a/b")).toBeNull();
  });

  it("never reads a room's address as one of them", () => {
    for (const conv of ["telegram", "device", "self", "thread:artifacts"]) {
      const hash = `#/${encodeURIComponent(conv)}`;
      expect(libraryOfHash(hash)).toBeNull();
      expect(convOfHash(hash)).toBe(conv);
    }
  });
});

describe("types", () => {
  it("picks each type's viewer", () => {
    expect(viewerOf(chart)).toBe("widget");
    expect(viewerOf(file("a.PNG"))).toBe("picture");
    expect(viewerOf(file("a.mp3"))).toBe("audio");
    for (const name of ["a.md", "a.csv", "a.html", "a.zip", "a.pdf"]) expect(viewerOf(file(name))).toBe("text");
    expect(["a.md", "a.csv", "a.svg", "a.HTML", "a.txt"].map(textShapeOf)).toEqual([
      "markdown",
      "table",
      "frame",
      "frame",
      "plain",
    ]);
  });

  it("reads a widget's line, a text file, and no text for a picture", async () => {
    const asked: string[] = [];
    const answer = (status: number) => ({
      token: () => "tok",
      fetch: async (input: string) => {
        asked.push(input);
        return new Response("gone", { status });
      },
    });
    expect((await loadContent(answer(404), chart)).kind).toBe("gone");
    expect((await loadContent(answer(415), file("a.zip"))).kind).toBe("refused");
    expect((await loadContent(answer(404), file("a.md"))).kind).toBe("gone");
    expect((await loadContent(answer(500), file("a.md"))).kind).toBe("failed");
    expect((await loadContent(answer(500), file("a.png"))).kind).toBe("media");
    expect(asked[0]).toBe("/api/artifacts/widget?seq=7&token=tok");
    expect(asked[1]).toBe("/api/artifacts/text?path=%2Frun%2Fa.zip&token=tok");
    expect(asked).toHaveLength(4);
  });

  it("asks one room's list by its conv and refuses an answer of another shape", async () => {
    const asked: string[] = [];
    const deps = (body: unknown) => ({
      token: () => "tok",
      fetch: async (input: string) => {
        asked.push(input);
        return new Response(JSON.stringify(body));
      },
    });
    await fetchArtifacts(deps({ items: [chart], truncated: false }), "thread:a");
    expect(asked[0]).toBe("/api/artifacts?conv=thread%3Aa&token=tok");
    await expect(fetchArtifacts(deps({ items: [{}] }))).rejects.toThrow("unexpected answer");
  });

  it("follows a CSV's quoted fields", () => {
    expect(parseCsv('a,b\r\n"1,5","say ""hi""\nagain"\n')).toEqual([
      ["a", "b"],
      ["1,5", 'say "hi"\nagain'],
    ]);
  });
});

const content = (item: Artifact, shown: Content) =>
  renderToString(() =>
    createComponent(ArtifactContent, {
      item,
      content: shown,
      locale: "en",
      fileUrl: url,
      onRetry: noop,
      onRefuse: noop,
    }),
  );
const textOf = (body: string, truncated = false): Content => ({
  kind: "text",
  text: { name: "x", bytes: body.length, truncated, content: body },
});

describe("content", () => {
  it("puts an HTML or SVG file's text only into the srcdoc of a frame sandboxed to scripts", () => {
    for (const name of ["a.html", "a.svg"]) {
      const html = content(file(name), textOf("<script>zzmarker()</script>"));
      expect(html).toContain('sandbox="allow-scripts"');
      expect(html).toMatch(/srcdoc="[^"]*zzmarker/);
      expect(html.replace(/srcdoc="[^"]*"/g, "")).not.toContain("zzmarker");
    }
  });

  it("shows a table, plain text with the cut line, a picture and a player", () => {
    expect(content(file("a.csv"), textOf("k,v\na,1"))).toContain("<th");
    const cut = content(file("a.txt"), textOf("hello", true));
    expect(cut).toContain("artifacts-text");
    expect(cut).toContain("The file is longer; the rest is not shown.");
    expect(content(file("a.png"), { kind: "media", media: "picture" })).toContain("artifacts-picture");
    expect(content(file("a.wav"), { kind: "media", media: "audio" })).toContain("<audio");
  });

  it("says why when it cannot show the thing", () => {
    expect(content(file("a.md"), { kind: "loading" })).toContain("Loading...");
    const failed = content(file("a.md"), { kind: "failed", reason: "connection refused" });
    expect(failed).toContain("Could not read: connection refused");
    expect(failed).toContain("Retry");
    expect(content(file("a.zip"), { kind: "refused" })).toContain("This type is not shown here");
  });
});

const winter = file("herbs/2026-winter/RESULT.md");
const boxes = file("herbs/box-size/RESULT.md", { task: { id: "t", objective: "Count the boxes" } });
const lake = file("camping/lake.png", { conv: "telegram", space: null });
const items = [winter, boxes, lake, chart];

describe("list", () => {
  const folders = foldersShown(items);

  it("shows as many parent folders as tell equal titles apart", () => {
    expect(folders.get("f:herbs/2026-winter/RESULT.md")).toBe("2026-winter/");
    expect(folders.get("f:herbs/box-size/RESULT.md")).toBe("box-size/");
    expect(folders.has("f:camping/lake.png")).toBe(false);
    const deep = foldersShown([file("a/x/n.md"), file("b/x/n.md")]);
    expect([...deep.values()]).toEqual(["a/x/", "b/x/"]);
    expect(subOf(winter, "2026-winter/", "en")).toBe("Document");
    expect(subOf(boxes, "box-size/", "en")).toBe("Count the boxes");
    expect(subOf(lake, "", "en")).toBe("camping");
  });

  it("filters by name with its folder, type and room together", () => {
    const kept = (filters: Partial<Filters>) =>
      filterArtifacts(items, { ...NO_FILTERS, ...filters }, folders, "en").map((item) => item.id);
    expect(kept({ query: "box-size/res" })).toEqual(["f:herbs/box-size/RESULT.md"]);
    expect(kept({ kind: "widget" })).toEqual(["w:7"]);
    expect(kept({ room: "Telegram" })).toEqual(["f:camping/lake.png"]);
    expect(kept({ room: "Telegram", kind: "audio" })).toEqual([]);
    expect(placeOf(chart, "en")).toBe("Its own time");
    expect(placeOf({ ...chart, conv: "thread:gone" }, "en")).toBe("");
  });

  const list = (load: ListLoad, filters: Filters = NO_FILTERS) =>
    renderToString(() =>
      createComponent(ArtifactsList, {
        locale: "en",
        load,
        filters,
        layout: "list",
        now: 10,
        fileUrl: url,
        onFilters: noop,
        onLayout: noop,
        onOpen: noop,
        onRetry: noop,
      }),
    );
  const ready = (rows: Artifact[], truncated = false): ListLoad => ({
    kind: "ready",
    list: { items: rows, truncated },
  });

  it("shows loading, failed, empty, no match and the cut list", () => {
    expect(list({ kind: "loading" })).toContain("Loading...");
    expect(list({ kind: "failed", reason: "down" })).toContain("Could not read: down");
    const empty = list(ready([]));
    expect(empty).toContain("Nothing yet");
    expect(empty).not.toContain("artifacts-filters");
    const none = list(ready(items), { ...NO_FILTERS, query: "nothing" });
    expect(none).toContain("No matches");
    expect(none).toContain("Clear filters");
    expect(none).toContain("artifacts-filters");
    expect(none).toContain("0 of 4");
    expect(list(ready(items, true))).toContain("These are the newest 500.");
    expect(list(ready(items))).toContain("4 artifacts");
    expect(list(ready(items))).not.toContain("These are the newest 500.");
  });

  it("keeps the List or Grid choice", () => {
    expect(savedLayout({ getItem: () => "grid" })).toBe("grid");
    expect(savedLayout({ getItem: () => null })).toBe("list");
  });
});

describe("one artifact", () => {
  const detail = (item: Artifact | undefined, hasRoom: boolean, shown: Content = { kind: "loading" }) =>
    renderToString(() =>
      createComponent(ArtifactDetail, {
        locale: "en",
        id: item?.id ?? "f:a/RESULT.md",
        load: { kind: "ready", list: { items: item ? [item] : [], truncated: false } },
        item,
        content: shown,
        now: 10,
        hasRoom,
        fileUrl: url,
        onBack: noop,
        onOpenRoom: noop,
        onRetryList: noop,
        onRetryContent: noop,
        onRefuse: noop,
      }),
    );

  it("offers Open room only for a listed room, and Download only for a file", () => {
    expect(roomConvOf(winter, [{ conv: "thread:a" }])).toBe("thread:a");
    expect(roomConvOf(lake, [{ conv: "thread:a" }])).toBeUndefined();
    expect(roomConvOf(undefined, [{ conv: "thread:a" }])).toBeUndefined();
    expect(detail(winter, true)).toContain("Open room");
    expect(detail(winter, false)).not.toContain("Open room");
    expect(detail(winter, false)).toContain("Download");
    expect(detail(chart, true)).not.toContain("Download");
  });

  it("has its head while the content loads, and says gone with no Download", () => {
    expect(detail(boxes, false)).toContain("Count the boxes");
    const gone = detail(winter, true, { kind: "gone" });
    expect(gone).toContain("This file is gone");
    expect(gone).toContain("Back to Artifacts");
    expect(gone).not.toContain("Download");
    const unlisted = detail(undefined, false);
    expect(unlisted).toContain("RESULT.md");
    expect(unlisted).toContain("This file is gone");
  });
});

describe("rail", () => {
  it("keeps Chats, Bots, Artifacts and More on a phone", () => {
    const html = renderToString(() =>
      createComponent(Rail, {
        locale: "en",
        section: "chats",
        libraryPage: "memory",
        settingsOpen: false,
        onChats: noop,
        onBots: noop,
        onLibrary: noop,
        onSettings: noop,
        onSearch: noop,
      }),
    );
    expect(html.match(/data-phone="more"/g)?.length).toBe(5);
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toMatch(/webui-rail-more[^>]*aria-current="page"|aria-current="page"[^>]*webui-rail-more/);
    expect(html.indexOf(">Bots<")).toBeLessThan(html.indexOf(">Artifacts<"));
    expect(html.indexOf(">Artifacts<")).toBeLessThan(html.indexOf(">Routines<"));
  });
});
