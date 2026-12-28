// An HTML page becomes lines of text with absolute links, and what holds no text is dropped (k-webpage-1); with markdown on, code, lists, quotes and tables keep a Markdown shape, and page chrome goes only from a page with a main part (k-webtools-1).
import { expect, test } from "bun:test";
import { decodeEntities, pageText } from "./page-text";

test("pageText makes one line per block, absolute links, and drops script, style, noscript, svg and template", async () => {
  expect(
    await pageText(
      "<html><head><title>T &amp; co</title><style>p{}</style></head><body><nav><a href=\"/a?x=1&amp;y=2\">A</a> <a href=\"#top\">top</a> <a href=\"javascript:go()\">js</a> <a href=\"/empty\"> </a></nav><h2>Head</h2><p>Hello   <b>world</b><br>next &lt;b&gt; &#20320;&#x597D;</p><script>x()</script><noscript>enable js</noscript><svg><text>no</text></svg><template><p>t</p></template><a href=\"https://b.example/c\"><div>Card</div><h3>Title</h3></a><table><tr><th>k</th><td>v</td></tr></table><ul><li>one</li><li>two</li></ul></body></html>",
      "http://a.example/b",
    ),
  ).toBe(
    "T & co\n[A](http://a.example/a?x=1&y=2) top js\n## Head\nHello world\nnext <b> 你好\n[Card Title](https://b.example/c)\nk v\none\ntwo",
  );
});

test("decodeEntities decodes the six names and numeric references, and leaves every other form as written", () => {
  expect(decodeEntities("&amp;lt; &AMP; &#0; &#x110000; &copy;")).toBe("&lt; & &#0; &#x110000; &copy;");
});

test("pageText resolves links against the first base[href], and later base elements change nothing", async () => {
  expect(
    await pageText(
      "<html><head><base href=\"/\"><title>T</title></head><body><a href=\"essentials\">E</a> <a href=\"guide/templates\">G</a> <a href=\"https://x.example/y\">X</a><base href=\"https://late.example/\"><a href=\"z\">Z</a></body></html>",
      "https://d.example/guide/components",
    ),
  ).toBe("T\n[E](https://d.example/essentials) [G](https://d.example/guide/templates) [X](https://x.example/y)[Z](https://d.example/z)");
  expect(await pageText("<base href=\"http://[bad\"><a href=\"x\">X</a>", "https://d.example/a/b")).toBe("[X](https://d.example/a/x)");
});

test("a self-closing svg drops nothing and does not throw", async () => {
  expect(
    await pageText("<p>before</p><svg/><p>after</p><svg viewBox=\"0 0 1 1\"><svg/><text>no</text></svg><p>end</p>", "http://a.example/"),
  ).toBe("before\nafter\nend");
});

test("markdown keeps a code block as written, inline code, list markers, quotes and a pipe table; ordinary text, Chinese and urls come back unchanged", async () => {
  const html = "<h1>Doc</h1><p>Run <code>bun  test</code> now, 你好 3.14 https://x.example/a_b.ts</p>"
    + "<pre><code>if (a) {\n  return  b | c;\n}\n</code></pre>"
    + "<ul><li>one</li><li>two <a href=\"/t\">link</a></li></ul><ol><li>first</li><li>second</li></ol>"
    + "<blockquote><p>quoted</p><p>again</p></blockquote>"
    + "<table><tr><th>k</th><th>v</th></tr><tr><td>a|b</td><td><b>1</b></td></tr><tr><td>c</td></tr></table><p>end</p>";
  expect(await pageText(html, "https://d.example/", { markdown: true })).toBe([
    "# Doc",
    "Run `bun test` now, 你好 3.14 https://x.example/a_b.ts",
    "```\nif (a) {\n  return  b | c;\n}\n```",
    "- one",
    "- two [link](https://d.example/t)",
    "1. first",
    "2. second",
    "> quoted",
    "> again",
    "| k | v |",
    "| --- | --- |",
    "| a\\|b | 1 |",
    "| c | |",
    "end",
  ].join("\n"));
});

test("nav, footer and aside go only from a page with a main or article part, and includeChrome keeps them", async () => {
  const withMain = "<nav>Menu</nav><main><p>Body</p></main><aside>Ads</aside><footer>Foot</footer>";
  expect(await pageText(withMain, "https://d.example/")).toBe("Body");
  expect(await pageText(withMain, "https://d.example/", { includeChrome: true })).toBe("Menu\nBody\nAds\nFoot");
  expect(await pageText("<nav>Menu</nav><div><p>Body</p></div><footer>Foot</footer>", "https://d.example/")).toBe("Menu\nBody\nFoot");
});
